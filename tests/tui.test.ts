import { describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { parseKeys } from "../src/cli/keys.ts";
import { createTuiSession } from "../src/cli/tui.ts";
import {
  formatCacheHitRate,
  formatTokenCount,
  formatTps,
  renderTui,
  wrapText,
  type TuiView,
} from "../src/cli/tui-render.ts";
import { loadConfig } from "../src/config/load.ts";
import { makeHarness } from "./harness.ts";

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 3000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function baseView(): TuiView {
  return {
    header: {
      version: "0.1.0",
      provider: "opencode-go",
      model: "deepseek-v4.1-flash",
      contextWindow: 128000,
      contextUsed: 12408,
      contextBudget: 98304,
      thinking: "high",
      directory: "/home/dika/project",
      session: "cli:chat",
      yolo: false,
    },
    blocks: [
      { kind: "user", text: "hello" },
      { kind: "assistant", text: "hi there" },
      { kind: "tool", text: 'bash {"command":"ls"}' },
    ],
    input: "draft",
    cursor: 5,
    busy: false,
    queueLength: 0,
    status: "",
    approval: null,
    panel: "none",
    configRows: [],
    configEditing: false,
    modelRows: [],
  };
}

describe("TUI rendering and keys", () => {
  test("header shows model, context window, thinking level, directory, and session", () => {
    const lines = renderTui(baseView(), 140, 24);
    expect(lines).toHaveLength(24);
    const plain = stripAnsi(lines.join("\n"));
    expect(plain).toContain("opencode-go/deepseek-v4.1-flash");
    expect(plain).toContain("ctx 12.4k/128k");
    expect(plain).toContain("auto 98.3k");
    expect(plain).toContain("think high");
    expect(plain).toContain("/home/dika/project");
    expect(plain).toContain("cli:chat");
    expect(plain).not.toContain("you:");
    expect(plain).not.toContain("dirness:");
    expect(plain).toContain("hello");
    expect(plain).toContain("hi there");
    expect(plain).toContain("[tool] bash");
    expect(plain).toContain("draft");
    expect(lines.every((line) => stripAnsi(line).length <= 140)).toBe(true);

    const yolo = renderTui({ ...baseView(), header: { ...baseView().header, yolo: true } }, 140, 24);
    expect(stripAnsi(yolo.join("\n"))).toContain("YOLO");

    // Narrow terminals drop the version/session and keep the directory tail.
    const narrow = stripAnsi(renderTui(baseView(), 80, 24).join("\n"));
    expect(narrow).toContain("think high");
    expect(narrow).toMatch(/…[^\n]*project/);

    const medium = stripAnsi(renderTui(baseView(), 100, 24).join("\n"));
    expect(medium).toContain("auto 98.3k");
    expect(medium).toMatch(/…[^\n]*project/);
  });

  test("chat style keeps user prompts right-aligned and assistant/tool activity left-aligned without labels", () => {
    const lines = renderTui(
      {
        ...baseView(),
        blocks: [
          { kind: "user", text: "my prompt" },
          { kind: "assistant", text: "reply text" },
          { kind: "tool", text: 'bash {"command":"ls"}' },
        ],
      },
      60,
      24,
    );
    const plain = lines.map(stripAnsi);
    const all = plain.join("\n");
    expect(all).not.toContain("you:");
    expect(all).not.toContain("dirness:");
    const userLine = plain.find((line) => line.includes("my prompt"));
    expect(userLine).toBeDefined();
    expect(userLine!.endsWith("my prompt")).toBe(true);
    expect(userLine!.startsWith(" ")).toBe(true);
    expect(plain.find((line) => line.includes("reply text"))).toBe("  reply text");
    expect(plain.find((line) => line.includes("[tool] bash"))).toBe('  [tool] bash {"command":"ls"}');
    expect(plain.every((line) => line.length <= 60)).toBe(true);
  });

  test("approval and config panels render their choices and rows", () => {
    const approval = renderTui(
      {
        ...baseView(),
        approval: {
          tool: "bash",
          scope: "/home/dika/project",
          args: { command: "rm -rf build" },
          selected: "allow_once",
        },
      },
      100,
      24,
    );
    const approvalPlain = stripAnsi(approval.join("\n"));
    expect(approvalPlain).toContain("approval needed: bash");
    expect(approvalPlain).toContain("dir: /home/dika/project");
    expect(approvalPlain).toContain("command: rm -rf build");
    expect(approvalPlain).toContain("▸ 1  Allow once");
    expect(approvalPlain).toContain("2  Always allow (this dir)");
    expect(approvalPlain).toContain("3  Deny");
    expect(approvalPlain).toContain("↑/↓ select · enter confirm · 1/2/3 pick");

    const selectedAlways = stripAnsi(
      renderTui(
        {
          ...baseView(),
          approval: {
            tool: "bash",
            args: { command: "rm -rf build" },
            selected: "always",
          },
        },
        100,
        24,
      ).join("\n"),
    );
    expect(selectedAlways).toContain("▸ 2  Always allow (this dir)");
    expect(selectedAlways).not.toContain("▸ 1  Allow once");
    expect(selectedAlways).toContain(" 1  Allow once");

    const config = renderTui(
      {
        ...baseView(),
        panel: "config",
        configRows: [
          { key: "agent.model", value: "m1", selected: true, editing: false, draft: "" },
          { key: "agent.thinking", value: "off", selected: false, editing: false, draft: "" },
        ],
      },
      100,
      24,
    );
    const configPlain = stripAnsi(config.join("\n"));
    expect(configPlain).toContain("▸ agent.model = m1");
    expect(configPlain).toContain("agent.thinking = off");
  });

  test("wrapText wraps on spaces and hard-splits long words", () => {
    expect(wrapText("one two three", 7)).toEqual(["one two", "three"]);
    expect(wrapText("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"]);
    expect(wrapText("a\n\nb", 10)).toEqual(["a", "", "b"]);
  });

  test("model panel shows selection, current marker, and a scrolling window", () => {
    const models = Array.from({ length: 12 }, (_, index) => `model-${String(index + 1).padStart(2, "0")}`);
    const view = renderTui(
      {
        ...baseView(),
        panel: "model",
        modelRows: models.map((id, index) => ({ id, selected: index === 9, current: index === 1 })),
      },
      100,
      12,
    );
    const plain = stripAnsi(view.join("\n"));
    expect(plain).toContain("model 10/12");
    expect(plain).toContain("▸ model-10");
    expect(plain).not.toContain("model-01");
    expect(plain).toContain("↑/↓ select · enter choose · esc close");
  });

  test("formats token counts and tokens per second", () => {
    expect(formatTokenCount(0)).toBe("0");
    expect(formatTokenCount(999)).toBe("999");
    expect(formatTokenCount(12408)).toBe("12.4k");
    expect(formatTokenCount(128000)).toBe("128k");
    expect(formatTokenCount(101696)).toBe("102k");
    expect(formatTokenCount(1_000_000)).toBe("1M");
    expect(formatTokenCount(1_250_000)).toBe("1.25M");
    expect(formatTps(60, 1000)).toBe("60.0 tok/s");
    expect(formatTps(200, 1000)).toBe("200 tok/s");
    expect(formatTps(0, 1000)).toBeNull();
    expect(formatTps(10, 0)).toBeNull();
    expect(formatCacheHitRate(0, 100)).toBe("0.0%");
    expect(formatCacheHitRate(25, 100)).toBe("25.0%");
    expect(formatCacheHitRate(8620, 12408)).toBe("69.5%");
    expect(formatCacheHitRate(150, 100)).toBe("100.0%");
    expect(formatCacheHitRate(0, 0)).toBe("0.0%");
  });

  test("parseKeys handles chars, enter, backspace, arrows, and control keys", () => {
    expect(parseKeys("aé\r\x7f")).toEqual([
      { type: "char", char: "a" },
      { type: "char", char: "é" },
      { type: "enter" },
      { type: "backspace" },
    ]);
    expect(parseKeys("\x1b[A\x1b[B\x1b[C\x1b[D\x1b[H\x1b[F\x1b[3~")).toEqual([
      { type: "up" },
      { type: "down" },
      { type: "right" },
      { type: "left" },
      { type: "home" },
      { type: "end" },
      { type: "delete" },
    ]);
    expect(parseKeys("\x03\x04\x15")).toEqual([
      { type: "ctrl", key: "c" },
      { type: "ctrl", key: "d" },
      { type: "ctrl", key: "u" },
    ]);
  });
});

describe("TUI session", () => {
  test("runs a turn, shows streaming text, and exits on ctrl+c", async () => {
    const h = await makeHarness({ configText: '[agent]\nthinking = "medium"\n' });
    try {
      const frames: string[] = [];
      const session = await createTuiSession({
        db: h.db,
        config: h.config,
        paths: h.paths,
        logger: h.logger,
        provider: h.provider,
        modelLimits: h.modelLimits,
        session: "chat",
        write: (frame) => frames.push(frame),
        size: () => ({ cols: 200, rows: 30 }),
      });
      session.render();
      const initial = stripAnsi(frames.at(-1) ?? "");
      expect(initial).toContain("openrouter/your-provider/your-model");
      expect(initial).toContain("ctx 0/128k");
      expect(initial).toContain("auto 98.3k");
      expect(initial).toContain("think medium");
      expect(initial).toContain(h.paths.workspaceDir);
      expect(initial).toContain("cli:chat");

      h.provider.enqueueText("hello from tui", {
        usage: { inputTokens: 120, outputTokens: 60, cacheReadTokens: 30 },
        delayMs: 20,
      });
      session.handleKeys("hi tui\r");
      await session.whenIdle();
      expect(h.provider.requests).toHaveLength(1);
      const userMessage = h.provider.requests[0]?.messages.at(-1);
      expect(userMessage?.role).toBe("user");
      if (userMessage?.role === "user") expect(userMessage.text).toContain("hi tui");
      expect(h.provider.requests[0]?.thinking).toBe("medium");
      const after = stripAnsi(frames.at(-1) ?? "");
      expect(after).toContain("hi tui");
      expect(after).toContain("hello from tui");
      expect(after).not.toContain("you:");
      expect(after).not.toContain("dirness:");
      expect(after).toContain("tokens 120 in / 60 out");
      expect(after).toContain("tok/s");
      expect(after).toContain("cache hit 25.0%");
      expect(after).toMatch(/ctx [1-9]/);

      const exited = new Promise<void>((resolve) => {
        session.onExit = resolve;
      });
      session.handleKeys("\x03");
      await exited;
    } finally {
      await h.cleanup();
    }
  });

  test("approval panel accepts a and stores a directory grant", async () => {
    const h = await makeHarness();
    try {
      const frames: string[] = [];
      const session = await createTuiSession({
        db: h.db,
        config: h.config,
        paths: h.paths,
        logger: h.logger,
        provider: h.provider,
        modelLimits: h.modelLimits,
        session: "chat",
        write: (frame) => frames.push(frame),
        size: () => ({ cols: 100, rows: 30 }),
      });
      session.render();
      h.provider
        .enqueueToolCalls([{ name: "bash", arguments: { command: "echo ok > tui-approved.txt" } }])
        .enqueueText("approved done");
      session.handleKeys("run\r");
      await waitFor(() => stripAnsi(frames.at(-1) ?? "").includes("approval needed: bash"), "approval panel");
      const panel = stripAnsi(frames.at(-1) ?? "");
      expect(panel).toContain("command: echo ok > tui-approved.txt");
      expect(panel).toContain(`dir: ${realpathSync(h.paths.workspaceDir)}`);
      expect(panel).toContain("▸ 1  Allow once");
      expect(panel).toContain("2  Always allow (this dir)");
      expect(panel).toContain("3  Deny");
      session.handleKeys("a");
      await session.whenIdle();
      expect(await readFile(path.join(h.paths.workspaceDir, "tui-approved.txt"), "utf8")).toContain("ok");
      const grants = h.db.query("SELECT tool, payload FROM grants").all() as { tool: string; payload: string }[];
      expect(grants).toContainEqual({ tool: "bash", payload: realpathSync(h.paths.workspaceDir) });
      expect(stripAnsi(frames.at(-1) ?? "")).toContain("approved done");
    } finally {
      await h.cleanup();
    }
  });

  test("approval number keys resolve immediately without Enter", async () => {
    const h = await makeHarness();
    try {
      const frames: string[] = [];
      const session = await createTuiSession({
        db: h.db,
        config: h.config,
        paths: h.paths,
        logger: h.logger,
        provider: h.provider,
        modelLimits: h.modelLimits,
        session: "chat",
        write: (frame) => frames.push(frame),
        size: () => ({ cols: 100, rows: 30 }),
      });
      session.render();
      h.provider
        .enqueueToolCalls([{ name: "bash", arguments: { command: "echo once > tui-once.txt" } }])
        .enqueueText("once done");
      session.handleKeys("go\r");
      await waitFor(() => stripAnsi(frames.at(-1) ?? "").includes("approval needed: bash"), "approval panel");
      session.handleKeys("1");
      await session.whenIdle();
      expect(session.input).toBe("");
      expect(await readFile(path.join(h.paths.workspaceDir, "tui-once.txt"), "utf8")).toContain("once");
      const grants = h.db.query("SELECT tool, payload FROM grants").all();
      expect(grants).toHaveLength(0);
      expect(stripAnsi(frames.at(-1) ?? "")).toContain("once done");
    } finally {
      await h.cleanup();
    }
  });

  test("approval arrows move selection and Enter confirms always allow", async () => {
    const h = await makeHarness();
    try {
      const frames: string[] = [];
      const session = await createTuiSession({
        db: h.db,
        config: h.config,
        paths: h.paths,
        logger: h.logger,
        provider: h.provider,
        modelLimits: h.modelLimits,
        session: "chat",
        write: (frame) => frames.push(frame),
        size: () => ({ cols: 100, rows: 30 }),
      });
      session.render();
      h.provider
        .enqueueToolCalls([{ name: "bash", arguments: { command: "echo arrow > tui-arrow.txt" } }])
        .enqueueText("arrow done");
      session.handleKeys("go\r");
      await waitFor(() => stripAnsi(frames.at(-1) ?? "").includes("approval needed: bash"), "approval panel");
      expect(stripAnsi(frames.at(-1) ?? "")).toContain("▸ 1  Allow once");
      session.handleKeys("\x1b[B");
      expect(stripAnsi(frames.at(-1) ?? "")).toContain("▸ 2  Always allow (this dir)");
      session.handleKeys("\x1b[A");
      expect(stripAnsi(frames.at(-1) ?? "")).toContain("▸ 1  Allow once");
      session.handleKeys("\x1b[B");
      expect(stripAnsi(frames.at(-1) ?? "")).toContain("▸ 2  Always allow (this dir)");
      session.handleKeys("\r");
      await session.whenIdle();
      expect(await readFile(path.join(h.paths.workspaceDir, "tui-arrow.txt"), "utf8")).toContain("arrow");
      const grants = h.db.query("SELECT tool, payload FROM grants").all() as { tool: string; payload: string }[];
      expect(grants).toContainEqual({ tool: "bash", payload: realpathSync(h.paths.workspaceDir) });
      expect(stripAnsi(frames.at(-1) ?? "")).toContain("arrow done");
    } finally {
      await h.cleanup();
    }
  });

  test("TUI /yolo toggles the header badge and approval bypass", async () => {
    const h = await makeHarness();
    try {
      const frames: string[] = [];
      const session = await createTuiSession({
        db: h.db,
        config: h.config,
        paths: h.paths,
        logger: h.logger,
        provider: h.provider,
        modelLimits: h.modelLimits,
        session: "chat",
        write: (frame) => frames.push(frame),
        size: () => ({ cols: 160, rows: 30 }),
      });
      session.render();
      expect(stripAnsi(frames.at(-1) ?? "")).not.toContain("YOLO");
      expect(session.runtime.runner.yoloEnabled()).toBe(false);
      session.handleKeys("/yolo\r");
      await session.whenIdle();
      expect(session.runtime.runner.yoloEnabled()).toBe(true);
      expect(stripAnsi(frames.at(-1) ?? "")).toContain("yolo on");
      expect(stripAnsi(frames.at(-1) ?? "")).toContain("YOLO");

      h.provider
        .enqueueToolCalls([{ name: "bash", arguments: { command: "echo yolo > tui-yolo.txt" } }])
        .enqueueText("yolo ran");
      session.handleKeys("go\r");
      await session.whenIdle();
      expect(await readFile(path.join(h.paths.workspaceDir, "tui-yolo.txt"), "utf8")).toContain("yolo");
      expect(stripAnsi(frames.at(-1) ?? "")).not.toContain("approval needed");
      expect(stripAnsi(frames.at(-1) ?? "")).toContain("yolo ran");

      session.handleKeys("/yolo\r");
      await session.whenIdle();
      expect(session.runtime.runner.yoloEnabled()).toBe(false);
      const off = stripAnsi(frames.at(-1) ?? "");
      expect(off).toContain("yolo off");
      expect(off).not.toContain("YOLO");

      session.handleKeys("/help\r");
      await session.whenIdle();
      expect(stripAnsi(frames.at(-1) ?? "")).toContain("/yolo [on|off]");
    } finally {
      await h.cleanup();
    }
  });

  test("TUI /model opens the provider picker and Enter saves the chosen model and its limits", async () => {
    const h = await makeHarness();
    try {
      const frames: string[] = [];
      const limits = {
        alpha: { contextWindow: 128000, maxOutputTokens: 4096 },
        beta: { contextWindow: 1_000_000, maxOutputTokens: 384000 },
        gamma: { contextWindow: 200000, maxOutputTokens: 16000 },
      };
      let calls = 0;
      const session = await createTuiSession({
        db: h.db,
        config: h.config,
        paths: h.paths,
        logger: h.logger,
        provider: h.provider,
        modelLimits: h.modelLimits,
        session: "chat",
        write: (frame) => frames.push(frame),
        size: () => ({ cols: 120, rows: 24 }),
        listModels: async () => {
          calls += 1;
          return { ok: true, models: ["alpha", "beta", "gamma"], limits };
        },
      });
      session.render();
      session.handleKeys("/model\r");
      await session.whenIdle();
      expect(calls).toBe(1);
      const picker = stripAnsi(frames.at(-1) ?? "");
      expect(picker).toContain("model 1/3");
      expect(picker).toContain("▸ alpha");

      session.handleKeys("\x1b[B");
      expect(stripAnsi(frames.at(-1) ?? "")).toContain("▸ beta");
      session.handleKeys("\r");
      await session.whenIdle();
      expect(h.config.agent.model).toBe("beta");
      expect(loadConfig({ home: h.home }).config.agent.model).toBe("beta");
      expect(session.runtime.runner.modelLimits).toEqual(limits.beta);
      const after = stripAnsi(frames.at(-1) ?? "");
      expect(after).toContain("beta");
      expect(after).toContain("ctx 0/1M");
      expect(after).toContain("auto 416k");
      expect(after).not.toContain("model 2/3");

      session.handleKeys("/model\r");
      await session.whenIdle();
      const reopened = stripAnsi(frames.at(-1) ?? "");
      expect(reopened).toContain("model 2/3");
      expect(reopened).toContain("▸ beta (current)");
    } finally {
      await h.cleanup();
    }
  });

  test("TUI model picker shows provider errors and Esc closes it", async () => {
    const h = await makeHarness();
    try {
      const frames: string[] = [];
      const session = await createTuiSession({
        db: h.db,
        config: h.config,
        paths: h.paths,
        logger: h.logger,
        provider: h.provider,
        modelLimits: h.modelLimits,
        session: "chat",
        write: (frame) => frames.push(frame),
        size: () => ({ cols: 120, rows: 24 }),
        listModels: async () => ({ ok: false, models: [], error: "HTTP 401: authentication rejected" }),
      });
      session.render();
      session.handleKeys("/model\r");
      await session.whenIdle();
      expect(stripAnsi(frames.at(-1) ?? "")).toContain("HTTP 401: authentication rejected");
      session.handleKeys("\x1b");
      expect(stripAnsi(frames.at(-1) ?? "")).not.toContain("HTTP 401");
    } finally {
      await h.cleanup();
    }
  });

  test("TUI slash /model, /thinking and /reasoning update config, limits, and header", async () => {
    const h = await makeHarness();
    try {
      const frames: string[] = [];
      const session = await createTuiSession({
        db: h.db,
        config: h.config,
        paths: h.paths,
        logger: h.logger,
        provider: h.provider,
        modelLimits: h.modelLimits,
        session: "chat",
        write: (frame) => frames.push(frame),
        size: () => ({ cols: 160, rows: 30 }),
        listModels: async () => ({
          ok: true,
          models: ["tui-model", "other"],
          limits: {
            "tui-model": { contextWindow: 1_000_000, maxOutputTokens: 384000 },
            other: { contextWindow: 512000, maxOutputTokens: 32000 },
          },
        }),
      });
      session.render();
      session.handleKeys("/model tui-model\r");
      await session.whenIdle();
      expect(h.config.agent.model).toBe("tui-model");
      expect(session.runtime.runner.modelLimits).toEqual({ contextWindow: 1_000_000, maxOutputTokens: 384000 });
      const afterModel = stripAnsi(frames.at(-1) ?? "");
      expect(afterModel).toContain("tui-model");
      expect(afterModel).toContain("ctx 0/1M");
      expect(afterModel).toContain("auto 416k");

      session.handleKeys("/model does-not-exist\r");
      await session.whenIdle();
      expect(h.config.agent.model).toBe("tui-model");
      expect(stripAnsi(frames.at(-1) ?? "")).toContain('model "does-not-exist" is not listed by provider "openrouter"');

      session.handleKeys("/thinking low\r");
      await session.whenIdle();
      expect(h.config.agent.thinking).toBe("low");
      expect(stripAnsi(frames.at(-1) ?? "")).toContain("think low");

      session.handleKeys("/reasoning high\r");
      await session.whenIdle();
      expect(h.config.agent.thinking).toBe("high");
      expect(stripAnsi(frames.at(-1) ?? "")).toContain("think high");

      session.handleKeys("/restart\r");
      await session.whenIdle();
      expect(stripAnsi(frames.at(-1) ?? "")).toContain("restart is only available in dirness serve");
    } finally {
      await h.cleanup();
    }
  });

  test("/config opens the panel, edits the model, persists it, and applies live", async () => {
    const h = await makeHarness();
    try {
      const frames: string[] = [];
      const session = await createTuiSession({
        db: h.db,
        config: h.config,
        paths: h.paths,
        logger: h.logger,
        provider: h.provider,
        modelLimits: h.modelLimits,
        session: "chat",
        write: (frame) => frames.push(frame),
        size: () => ({ cols: 100, rows: 30 }),
      });
      session.render();
      session.handleKeys("/config\r");
      const panel = stripAnsi(frames.at(-1) ?? "");
      expect(panel).toContain("▸ agent.model = your-provider/your-model");
      expect(panel).not.toContain("agent.context_window");
      expect(panel).not.toContain("agent.max_output_tokens");
      expect(panel).toContain("agent.thinking");

      session.handleKeys("\r"); // edit model
      session.handleKeys("\x15"); // clear the prefilled value
      session.handleKeys("panel-model");
      session.handleKeys("\r"); // save
      await session.whenIdle();
      expect(h.config.agent.model).toBe("panel-model");
      expect(stripAnsi(frames.at(-1) ?? "")).toContain("panel-model");
      expect(loadConfig({ home: h.home }).config.agent.model).toBe("panel-model");

      session.handleKeys("\x1b"); // close the panel
      session.handleKeys("/config context_window 1000000\r");
      await session.whenIdle();
      const removed = stripAnsi(frames.at(-1) ?? "");
      expect(removed).toContain('unknown setting "context_window" (try /config)');
      expect(removed).toContain("ctx 0/128k");

      h.provider.enqueueText("new model reply");
      session.handleKeys("hello\r");
      await session.whenIdle();
      expect(h.provider.requests.at(-1)?.model).toBe("panel-model");
      expect(stripAnsi(frames.at(-1) ?? "")).toContain("new model reply");
    } finally {
      await h.cleanup();
    }
  });
});
