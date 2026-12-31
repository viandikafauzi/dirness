import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { runChat, parseChatArgs, type ChatOptions } from "../src/cli/chat.ts";
import { loadConfig } from "../src/config/load.ts";
import { runCli } from "../src/main.ts";
import { VERSION } from "../src/version.ts";
import {
  appendMessage,
  createSession,
  getBinding,
  getSession,
  loadEntries,
  resolveBinding,
  setBinding,
} from "../src/sessions/store.ts";
import type { StoredMessage, ToolResultMessage } from "../src/types.ts";
import { makeHarness, type TestHarness } from "./harness.ts";
import { writeFileAt } from "./helpers.ts";

interface ChatRun {
  code: number;
  out: string[];
  raw: string;
  err: string[];
  prompts: string[];
}

async function chat(h: TestHarness, lines: string[]): Promise<ChatRun> {
  const queue = [...lines];
  const out: string[] = [];
  const err: string[] = [];
  const prompts: string[] = [];
  const rawChunks: string[] = [];
  const options: ChatOptions = {
    db: h.db,
    config: h.config,
    paths: h.paths,
    logger: h.logger,
    provider: h.provider,
    ask: async () => "allow_once",
    modelLimits: h.modelLimits,
    readLine: async (prompt) => {
      prompts.push(prompt);
      return queue.shift() ?? null;
    },
    out: (line) => out.push(line),
    raw: (text) => rawChunks.push(text),
    err: (line) => err.push(line),
  };
  const code = await runChat(options);
  return { code, out, raw: rawChunks.join(""), err, prompts };
}

describe("cli chat", () => {
  test("parseChatArgs handles the --session and --yolo flags and rejects junk", () => {
    expect(parseChatArgs([])).toEqual({ ok: true, value: { session: "chat" } });
    expect(parseChatArgs(["--session", "work"])).toEqual({ ok: true, value: { session: "work" } });
    expect(parseChatArgs(["--session=dev"])).toEqual({ ok: true, value: { session: "dev" } });
    expect(parseChatArgs(["--yolo"])).toEqual({ ok: true, value: { session: "chat", yolo: true } });
    expect(parseChatArgs(["--session", "work", "--yolo"])).toEqual({ ok: true, value: { session: "work", yolo: true } });
    expect(parseChatArgs(["--session"]).ok).toBe(false);
    expect(parseChatArgs(["--bogus"]).ok).toBe(false);
    expect(parseChatArgs(["extra"]).ok).toBe(false);
  });

  test("bare `dirness` and `dirness --yolo` enter chat; unknown options exit 2", async () => {
    const h = await makeHarness({
      configText: [
        "[agent]",
        'provider = "p"',
        'model = "m"',
        "[providers.p]",
        'kind = "openai"',
        'base_url = "http://127.0.0.1:9/v1"',
        'api_key = ""',
      ].join("\n"),
    });
    try {
      for (const argv of [[], ["--yolo"]]) {
        const err: string[] = [];
        const lines = ["/exit"];
        const code = await runCli(argv, {
          env: { DIRNESS_HOME: h.home },
          out: () => undefined,
          err: (line) => err.push(line),
          raw: () => undefined,
          readLine: async () => lines.shift() ?? null,
        });
        expect(code).toBe(0);
        expect(err[0]).toContain("dirness chat · session cli:chat");
      }
      const bad: string[] = [];
      const code = await runCli(["--bogus"], {
        env: { DIRNESS_HOME: h.home },
        out: () => undefined,
        err: (line) => bad.push(line),
        raw: () => undefined,
      });
      expect(code).toBe(2);
      expect(bad.join("\n")).toContain("unknown option --bogus");
    } finally {
      await h.cleanup();
    }
  });

  test("/config changes model and thinking live, saves config.toml, and applies to the next turn", async () => {
    const h = await makeHarness();
    try {
      const run = await chat(h, [
        "/config model next-model",
        "/config thinking high",
        "/config context_window 1000000",
        "/config",
        "/exit",
      ]);
      expect(run.code).toBe(0);
      const text = run.out.join("\n");
      expect(text).toContain("agent.model = next-model (saved)");
      expect(text).toContain("agent.thinking = high (saved)");
      expect(text).toContain('unknown setting "context_window" (try /config)');
      expect(text).toContain("agent.model = next-model");
      expect(text).toContain("agent.thinking = high");
      expect(text).not.toContain("agent.context_window");
      expect(text).not.toContain("agent.max_output_tokens");
      const loaded = loadConfig({ home: h.home }).config;
      expect(loaded.agent.model).toBe("next-model");
      expect(loaded.agent.thinking).toBe("high");

      h.provider.enqueueText("configured");
      const second = await chat(h, ["hello", "/exit"]);
      expect(second.raw).toBe("configured\n");
      expect(h.provider.requests.at(-1)?.model).toBe("next-model");
      expect(h.provider.requests.at(-1)?.thinking).toBe("high");
    } finally {
      await h.cleanup();
    }
  });

  test("slash aliases: /model, /thinking and /reasoning change the same settings; /restart is serve-only", async () => {
    const h = await makeHarness();
    try {
      const run = await chat(h, [
        "/model",
        "/thinking",
        "/reasoning",
        "/model alias-model",
        "/thinking low",
        "/reasoning high",
        "/thinking max",
        "/restart",
        "/exit",
      ]);
      expect(run.code).toBe(0);
      const text = run.out.join("\n");
      expect(text).toContain("agent.model = your-provider/your-model");
      expect(text).toContain("agent.thinking = off");
      expect(text).toContain("agent.model = alias-model (saved)");
      expect(text).toContain("agent.thinking = low (saved)");
      expect(text).toContain("agent.thinking = high (saved)");
      expect(text).toContain("thinking must be one of: off, low, medium, high");
      expect(text).toContain("restart is only available in dirness serve");
      const loaded = loadConfig({ home: h.home }).config;
      expect(loaded.agent.model).toBe("alias-model");
      expect(loaded.agent.thinking).toBe("high");
    } finally {
      await h.cleanup();
    }
  });

  test("slash /yolo toggles approval bypass live, off by default, and /help lists it", async () => {
    const h = await makeHarness();
    try {
      expect(h.runner.yoloEnabled()).toBe(false);
      const run = await chat(h, [
        "/yolo",
        "/yolo",
        "/yolo on",
        "/yolo off",
        "/yolo maybe",
        "/help",
        "/exit",
      ]);
      expect(run.code).toBe(0);
      const text = run.out.join("\n");
      expect(text).toContain("yolo on");
      expect(text).toContain("yolo off");
      expect(text).toContain("usage: /yolo [on|off]");
      expect(text).toContain("/yolo [on|off]");
      expect(h.runner.yoloEnabled()).toBe(false);
    } finally {
      await h.cleanup();
    }
  });

  test("a plain line runs a turn, streams text, and the session title is set from the first line", async () => {
    const h = await makeHarness();
    try {
      h.provider.enqueue({ textChunks: ["hi ", "there"] });
      const run = await chat(h, ["hello there from chat", "/status", "/exit"]);
      expect(run.code).toBe(0);
      expect(run.raw).toBe("hi there\n");
      expect(run.err[0]).toContain("session cli:chat");
      expect(run.prompts[0]).toBe("dirness> ");

      const bound = getBinding(h.db, "cli:chat");
      expect(bound).toBeDefined();
      const session = getSession(h.db, bound ?? "");
      expect(session?.title).toBe("hello there from chat");
      expect(session?.source).toBe("cli");

      const status = run.out.join("\n");
      expect(status).toContain(`session: ${bound}`);
      expect(status).toContain("title: hello there from chat");
      expect(status).toContain("model: openrouter/your-provider/your-model");
      expect(status).toContain("turn: idle");
      expect(status).toContain("queue: 0");
      expect(status).toContain("skills: 0");
      expect(status).toContain("jobs: 0");
      expect(status).toContain(`version: ${VERSION}`);
      expect(h.provider.requests).toHaveLength(1);
    } finally {
      await h.cleanup();
    }
  });

  test("slash commands: /title, /new, /status, /help, unknown, /stop answer with no model call", async () => {
    const h = await makeHarness();
    try {
      h.provider.enqueueText("ok one");
      const first = await chat(h, ["first message", "/title My Work", "/status", "/title", "/exit"]);
      expect(first.code).toBe(0);
      expect(h.provider.requests).toHaveLength(1);
      const bound = getBinding(h.db, "cli:chat");
      expect(bound).toBeDefined();
      expect(getSession(h.db, bound ?? "")?.title).toBe("My Work");
      const firstOut = first.out.join("\n");
      expect(firstOut).toContain("title set: My Work");
      expect(firstOut).toContain("title: My Work");
      expect(firstOut).toContain(`session: ${bound ?? ""}`);
      expect(first.out.at(-1)).toBe("My Work");

      const second = await chat(h, ["/new", "/status", "/help", "/bogus", "/stop", "/quit"]);
      expect(second.code).toBe(0);
      expect(h.provider.requests).toHaveLength(1);
      // /new removed the binding; the old session keeps the custom title.
      expect(getBinding(h.db, "cli:chat")).toBeUndefined();
      expect(getSession(h.db, bound ?? "")?.title).toBe("My Work");
      const secondOut = second.out.join("\n");
      expect(secondOut).toContain("new session will start on the next message");
      expect(secondOut).toContain("session: (none)");
      expect(secondOut).toContain("/learn <text>");
      expect(secondOut).toContain("/title [text]");
      expect(secondOut).toContain("/model [name]");
      expect(secondOut).toContain("/thinking [level]");
      expect(secondOut).toContain("/reasoning [level]");
      expect(secondOut).toContain("/restart");
      expect(secondOut).toContain("/exit");
      expect(secondOut).toContain("/quit");
      expect(secondOut).toContain("unknown command /bogus (try /help)");
      expect(secondOut).toContain("no active turn");

      // The next message starts a fresh session with its own title.
      h.provider.enqueueText("ok two");
      const third = await chat(h, ["second chat", "/exit"]);
      expect(third.raw).toBe("ok two\n");
      const secondBound = getBinding(h.db, "cli:chat");
      expect(secondBound).toBeDefined();
      expect(secondBound).not.toBe(bound);
      expect(getSession(h.db, secondBound ?? "")?.title).toBe("second chat");
      expect(getSession(h.db, bound ?? "")).toBeDefined();
    } finally {
      await h.cleanup();
    }
  });

  test("a tool turn prints a tool line, runs the tool after approval, and /skills lists the index", async () => {
    const h = await makeHarness();
    try {
      await h.runner.skills.create({
        name: "demo-skill",
        description: "Demo skill for chat tests.",
        body: "Do the demo.",
      });
      h.provider
        .enqueueToolCalls([{ name: "bash", arguments: { command: "echo hi-from-bash" } }])
        .enqueueText("done after bash");
      const run = await chat(h, ["run bash", "/skills", "/exit"]);
      expect(run.raw).toBe("done after bash\n");
      expect(run.err.some((line) => line.includes('[tool] bash {"command":"echo hi-from-bash"}'))).toBe(true);
      expect(run.out.join("\n")).toContain("- demo-skill: Demo skill for chat tests.");
      const bound = getBinding(h.db, "cli:chat") ?? "";
      const toolResult = loadEntries(h.db, bound)
        .filter((entry) => entry.type === "message" && (entry.data as StoredMessage).role === "toolResult")
        .map((entry) => entry.data as ToolResultMessage)[0];
      expect(toolResult?.isError).toBe(false);
      expect(toolResult?.content).toContain("hi-from-bash");
      const firstRequest = h.provider.requests[0];
      expect(firstRequest?.tools.map((tool) => tool.name)).toEqual([
        "read",
        "write",
        "edit",
        "bash",
        "memory",
        "skill_manage",
        "delegate",
        "schedule",
      ]);
      expect(firstRequest?.system).toContain("- demo-skill: Demo skill for chat tests.");
    } finally {
      await h.cleanup();
    }
  });

  test("/learn starts a skill-writing turn and forces the combined review below the threshold", async () => {
    const h = await makeHarness({ configText: "[review]\nafter_tool_iterations = 10\n" });
    try {
      h.provider.enqueueText("learned").enqueueText(
        JSON.stringify({
          skills: [
            {
              action: "create",
              name: "naming",
              description: "Apply the naming conventions.",
              body: "Use kebab-case for file names.",
            },
          ],
          memory: [],
        }),
      );
      const run = await chat(h, ["/learn naming conventions", "/exit"]);
      expect(run.code).toBe(0);
      expect(run.raw).toBe("learned\n");
      expect(h.provider.requests).toHaveLength(2);
      const turnRequest = h.provider.requests[0];
      const lastUser = turnRequest?.messages.at(-1);
      if (lastUser?.role !== "user") throw new Error("expected a user message");
      expect(lastUser.text).toContain("Keyword: naming conventions");
      expect(lastUser.text).toContain("skill_manage");
      const reviewRequest = h.provider.requests[1];
      expect(reviewRequest?.tools).toHaveLength(0);
      expect(reviewRequest?.system).toContain("## Current skill index");

      const raw = await readFile(path.join(h.paths.skillsDir, "naming", "SKILL.md"), "utf8");
      expect(raw).toContain("created_by: review");
      expect(raw).toContain("Use kebab-case for file names.");
    } finally {
      await h.cleanup();
    }
  });

  test("/compact summarizes the bound session's older history now", async () => {
    const configText = ["[context]", "keep_recent_tokens = 100"].join("\n");
    const h = await makeHarness({ configText, modelLimits: { contextWindow: 6000, maxOutputTokens: 200 } });
    try {
      const { session } = resolveBinding(h.db, "cli:chat", "cli", {
        model: h.config.agent.model,
        provider: h.config.agent.provider,
      });
      appendMessage(h.db, session.id, { role: "user", text: `u1 ${"a".repeat(6000)}`, ts: 1000 });
      appendMessage(h.db, session.id, {
        role: "assistant",
        text: `a1 ${"b".repeat(6000)}`,
        toolCalls: [],
        stopReason: "end_turn",
        ts: 1001,
      });
      appendMessage(h.db, session.id, { role: "user", text: `u2 ${"c".repeat(6000)}`, ts: 1002 });

      h.provider.enqueueText("compact summary text");
      const run = await chat(h, ["/compact", "/status", "/exit"]);
      expect(run.out.join("\n")).toContain("compacted 2 entries into a summary (kept 1)");
      const rows = h.db
        .query("SELECT count(*) AS n FROM entries WHERE session_id = ? AND type = 'compaction'")
        .get(session.id) as { n: number };
      expect(rows.n).toBe(1);
      // A /compact with nothing older says so instead of calling the model.
      const second = await chat(h, ["/compact", "/exit"]);
      expect(second.out.join("\n")).toContain("nothing to compact");
    } finally {
      await h.cleanup();
    }
  });
});

describe("cli sessions and grants", () => {
  test("sessions list shows id, title, entries, bytes, binding; rename and delete work", async () => {
    const h = await makeHarness();
    try {
      const out: string[] = [];
      let code = await runCli(["sessions", "list"], {
        env: { DIRNESS_HOME: h.home },
        out: (line) => out.push(line),
        err: (line) => out.push(line),
      });
      expect(code).toBe(0);
      expect(out.join("\n")).toBe("no sessions");

      const s1 = createSession(h.db, { source: "cli" });
      appendMessage(h.db, s1.id, { role: "user", text: "Plan the week", ts: 1000 });
      appendMessage(h.db, s1.id, {
        role: "assistant",
        text: "Sure thing.",
        toolCalls: [],
        stopReason: "end_turn",
        ts: 2000,
      });
      setBinding(h.db, "cli:default", s1.id);
      await writeFileAt(path.join(h.paths.toolOutputDir, s1.id, "call_1.txt"), "spilled");

      out.length = 0;
      code = await runCli(["sessions", "list"], {
        env: { DIRNESS_HOME: h.home },
        out: (line) => out.push(line),
        err: (line) => out.push(line),
      });
      expect(code).toBe(0);
      const line = out.join("\n");
      expect(line).toContain(`id=${s1.id}`);
      expect(line).toContain("source=cli");
      expect(line).toContain("entries=2");
      expect(line).toMatch(/bytes=\d+/);
      expect(line).toContain("binding=cli:default");
      expect(line).toContain('title="Plan the week"');

      out.length = 0;
      code = await runCli(["sessions", "rename", s1.id, "Weekly", "plan"], {
        env: { DIRNESS_HOME: h.home },
        out: (outLine) => out.push(outLine),
        err: (outLine) => out.push(outLine),
      });
      expect(code).toBe(0);
      expect(out.join("\n")).toContain(`renamed ${s1.id}: Weekly plan`);
      expect(getSession(h.db, s1.id)?.title).toBe("Weekly plan");

      out.length = 0;
      code = await runCli(["sessions", "delete", s1.id], {
        env: { DIRNESS_HOME: h.home },
        out: (outLine) => out.push(outLine),
        err: (outLine) => out.push(outLine),
      });
      expect(code).toBe(0);
      expect(out.join("\n")).toContain(`deleted session ${s1.id}`);
      expect(getSession(h.db, s1.id)).toBeUndefined();
      expect(getBinding(h.db, "cli:default")).toBeUndefined();
      await expect(readFile(path.join(h.paths.toolOutputDir, s1.id, "call_1.txt"), "utf8")).rejects.toThrow();

      const missingOut: string[] = [];
      code = await runCli(["sessions", "delete", "s_missing"], {
        env: { DIRNESS_HOME: h.home },
        out: (line) => missingOut.push(line),
        err: (line) => missingOut.push(line),
      });
      expect(code).toBe(1);
      expect(missingOut.join("\n")).toContain("session not found: s_missing");
    } finally {
      await h.cleanup();
    }
  });

  test("grants list and revoke (key and all)", async () => {
    const h = await makeHarness();
    try {
      h.db
        .query("INSERT INTO grants (key, tool, payload, created_at) VALUES (?,?,?,?)")
        .run("bash:aaa", "bash", "echo one", 1000);
      h.db
        .query("INSERT INTO grants (key, tool, payload, created_at) VALUES (?,?,?,?)")
        .run("bash:bbb", "bash", "echo two", 2000);
      const out: string[] = [];
      let code = await runCli(["grants", "list"], {
        env: { DIRNESS_HOME: h.home },
        out: (line) => out.push(line),
        err: (line) => out.push(line),
      });
      expect(code).toBe(0);
      expect(out.join("\n")).toContain('key=bash:aaa tool=bash payload="echo one"');
      expect(out.join("\n")).toContain('key=bash:bbb tool=bash payload="echo two"');

      out.length = 0;
      code = await runCli(["grants", "revoke", "bash:aaa"], {
        env: { DIRNESS_HOME: h.home },
        out: (line) => out.push(line),
        err: (line) => out.push(line),
      });
      expect(code).toBe(0);
      expect(out.join("\n")).toContain("revoked bash:aaa");
      const remaining = h.db.query("SELECT key FROM grants").all() as Array<{ key: string }>;
      expect(remaining.map((row) => row.key)).toEqual(["bash:bbb"]);

      const missing: string[] = [];
      code = await runCli(["grants", "revoke", "nope"], {
        env: { DIRNESS_HOME: h.home },
        out: (line) => missing.push(line),
        err: (line) => missing.push(line),
      });
      expect(code).toBe(1);
      expect(missing.join("\n")).toContain("no grant with key: nope");

      out.length = 0;
      code = await runCli(["grants", "revoke", "all"], {
        env: { DIRNESS_HOME: h.home },
        out: (line) => out.push(line),
        err: (line) => out.push(line),
      });
      expect(code).toBe(0);
      expect(out.join("\n")).toContain("revoked 1 grant(s)");
      const after = h.db.query("SELECT count(*) AS n FROM grants").get() as { n: number };
      expect(after.n).toBe(0);
    } finally {
      await h.cleanup();
    }
  });
});
