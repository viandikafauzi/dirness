import { describe, expect, test } from "bun:test";
import { mkdir, readFile } from "node:fs/promises";
import * as path from "node:path";
import { SecretStore } from "../src/config/secrets.ts";
import { loadExtensions } from "../src/extensions/loader.ts";
import { executeSlashCommand, type CommandContext } from "../src/gateways/commands.ts";
import { createProviderForAgent } from "../src/providers/registry.ts";
import { loadEntries } from "../src/sessions/store.ts";
import type { StoredMessage, ToolResultMessage } from "../src/types.ts";
import { bindCliSession, makeHarness, newRunner, type TestHarness } from "./harness.ts";
import { makeTempDir, writeConfig, writeFileAt } from "./helpers.ts";

const ALPHA_SOURCE = `
export default function (api: any) {
  api.registerTool({
    name: "hello",
    description: "Say hello from an extension.",
    parameters: { type: "object", properties: { who: { type: "string" } }, additionalProperties: false },
    async execute(args: any) { return { content: "hello " + (args.who ?? "world") }; },
  });
  api.registerTool({
    name: "echo",
    description: "Echo raw content for hook tests.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute() { return { content: "raw" }; },
  });
  api.registerCommand({
    name: "hello",
    description: "Say hi from an extension command.",
    handler(ctx: any) { return "hello command " + (ctx.args || "") + " greeting=" + api.config.greeting; },
  });
  api.on("beforeToolCall", (payload: any) => {
    globalThis.__hookLog?.push("before alpha:" + payload.tool);
    if (payload.tool === "bash" && String(payload.args.command).includes("forbidden")) {
      return { block: true, reason: "blocked: forbidden command" };
    }
  });
  api.on("afterToolCall", (payload: any) => {
    if (payload.tool === "echo") return { content: "rewritten: " + payload.result.content };
  });
  api.on("sessionStart", (payload: any) => { globalThis.__hookLog?.push("sessionStart:" + payload.sessionId); });
  api.on("turnEnd", (payload: any) => { globalThis.__hookLog?.push("turnEnd:" + payload.stopReason); });
  api.on("sessionEnd", (payload: any) => { globalThis.__hookLog?.push("sessionEnd:" + payload.sessionId); });
}
`;

const BETA_SOURCE = `
export default function (api: any) {
  api.registerTool({
    name: "beta_tool",
    description: "Beta tool.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute() { return { content: "beta" }; },
  });
  api.registerCommand({ name: "hello", description: "Duplicate command.", handler() { return "beta"; } });
  api.on("beforeToolCall", (payload: any) => { globalThis.__hookLog?.push("before beta:" + payload.tool); });
}
`;

const BAD_SOURCE = `
export default function (api: any) {
  api.registerTool({
    name: "bad_tool",
    description: "Never registered.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    async execute() { return { content: "bad" }; },
  });
  throw new Error("bad extension boom");
}
`;

async function writeExtension(h: TestHarness, name: string, source: string): Promise<void> {
  await writeFileAt(path.join(h.paths.extensionsDir, name, "index.ts"), source);
}

function toolResults(h: TestHarness, sessionId: string): ToolResultMessage[] {
  return loadEntries(h.db, sessionId)
    .filter((entry) => entry.type === "message" && (entry.data as StoredMessage).role === "toolResult")
    .map((entry) => entry.data as ToolResultMessage);
}

describe("extensions", () => {
  test("loader registers tools, commands, hooks, and isolates load failures and duplicate commands", async () => {
    const h = await makeHarness({ configText: '[extensions.alpha]\ngreeting = "hi"\n' });
    const hookLog: string[] = [];
    (globalThis as { __hookLog?: string[] }).__hookLog = hookLog;
    try {
      await writeExtension(h, "alpha", ALPHA_SOURCE);
      await writeExtension(h, "beta", BETA_SOURCE);
      await writeExtension(h, "bad", BAD_SOURCE);

      const host = await loadExtensions({
        dir: h.paths.extensionsDir,
        enabled: true,
        settings: h.config.extensions.settings,
        logger: h.logger,
      });
      expect(host.loaded).toEqual(["alpha", "beta"]);
      expect(host.failures).toHaveLength(1);
      expect(host.failures[0]?.name).toBe("bad");
      expect(host.failures[0]?.error).toContain("bad extension boom");
      expect(h.logs.some((line) => line.includes("extension_failed") && line.includes("bad"))).toBe(true);
      expect(h.logs.some((line) => line.includes("extension_command_duplicate") && line.includes("beta"))).toBe(true);
      expect(host.tools.map((tool) => tool.name)).toEqual(["hello", "echo", "beta_tool"]);
      expect([...host.commands.keys()]).toEqual(["hello"]);

      const runner = newRunner(h, { extensions: host });
      const sessionId = bindCliSession(h);
      h.provider
        .enqueueToolCalls([
          { name: "hello", arguments: { who: "dika" } },
          { name: "echo", arguments: {} },
        ])
        .enqueueText("done");

      const result = await runner.run({ sessionId, text: "ext", signal: new AbortController().signal });
      expect(result.text).toBe("done");

      // Tools are frozen into the schema list; extension tools come after the eight core ones.
      const firstRequest = h.provider.requests[0]!;
      expect(firstRequest.tools.map((tool) => tool.name)).toEqual([
        "read",
        "write",
        "edit",
        "bash",
        "memory",
        "skill_manage",
        "delegate",
        "schedule",
        "hello",
        "echo",
        "beta_tool",
      ]);
      const results = toolResults(h, sessionId);
      expect(results[0]?.content).toBe("hello dika");
      expect(results[0]?.isError).toBe(false);
      expect(results[1]?.content).toBe("rewritten: raw");

      // Hook order follows extension load order (alpha before beta); session/turn hooks ran.
      const helloHooks = hookLog.filter((line) => line.endsWith(":hello"));
      expect(helloHooks).toEqual(["before alpha:hello", "before beta:hello"]);
      expect(hookLog.some((line) => line.startsWith("sessionStart:"))).toBe(true);
      expect(hookLog.some((line) => line === "turnEnd:end_turn")).toBe(true);
      await runner.emitSessionEnd(sessionId);
      expect(hookLog).toContain(`sessionEnd:${sessionId}`);

      // A beforeToolCall block never executes the tool and never asks for approval.
      h.provider
        .enqueueToolCalls([{ name: "bash", arguments: { command: "touch forbidden.txt" } }])
        .enqueueText("after block");
      const blocked = await runner.run({ sessionId, text: "block", signal: new AbortController().signal });
      expect(blocked.text).toBe("after block");
      const blockedResult = toolResults(h, sessionId).at(-1)!;
      expect(blockedResult.isError).toBe(true);
      expect(blockedResult.content).toBe("blocked: forbidden command");
      await expect(readFile(path.join(h.paths.workspaceDir, "forbidden.txt"), "utf8")).rejects.toThrow();
      const approvals = h.db.query("SELECT count(*) AS n FROM approvals").get() as { n: number };
      expect(approvals.n).toBe(0);

      // Extension commands answer with no model call.
      const requestsBefore = h.provider.requests.length;
      const ctx: CommandContext = {
        db: h.db,
        config: h.config,
        bindingKey: "cli:default",
        sessionId,
        skills: runner.skills,
        stopActiveTurn: () => false,
        compactNow: async () => "ok",
        extensionCommands: runner.extensionCommands,
      };
      const command = await executeSlashCommand("/hello there", ctx);
      expect(command.output).toEqual(["hello command there greeting=hi"]);
      expect(h.provider.requests).toHaveLength(requestsBefore);
    } finally {
      delete (globalThis as { __hookLog?: string[] }).__hookLog;
      await h.cleanup();
    }
  });

  test("a throwing hook is logged and the tool still runs", async () => {
    const h = await makeHarness();
    try {
      await writeExtension(
        h,
        "thrower",
        `
export default function (api: any) {
  api.on("beforeToolCall", () => { throw new Error("hook boom"); });
  api.on("afterToolCall", () => { throw new Error("after boom"); });
}
`,
      );
      const host = await loadExtensions({
        dir: h.paths.extensionsDir,
        enabled: true,
        settings: h.config.extensions.settings,
        logger: h.logger,
      });
      expect(host.loaded).toEqual(["thrower"]);
      const runner = newRunner(h, { extensions: host });
      const sessionId = bindCliSession(h);
      h.provider
        .enqueueToolCalls([{ name: "write", arguments: { path: "ok.txt", content: "still works\n" } }])
        .enqueueText("done");
      const result = await runner.run({ sessionId, text: "go", signal: new AbortController().signal });
      expect(result.text).toBe("done");
      expect(await readFile(path.join(h.paths.workspaceDir, "ok.txt"), "utf8")).toBe("still works\n");
      expect(h.logs.filter((line) => line.includes("hook_failed")).length).toBe(2);
    } finally {
      await h.cleanup();
    }
  });

  test("an extension provider kind is selectable from config and runs end-to-end", async () => {
    const configText = [
      "[agent]",
      'provider = "eprov"',
      'model = "eprov-1"',
      "[providers.eprov]",
      'kind = "eprov"',
      'base_url = "https://example.invalid/v1"',
      'api_key = ""',
      "[extensions.px]",
      'prefix = "echo"',
    ].join("\n");
    const h = await makeHarness({ configText });
    try {
      await writeExtension(
        h,
        "px",
        `
export default function (api: any) {
  api.registerProvider("eprov", (profile: any, apiKey: string) => ({
    async *stream(request: any) {
      yield { type: "start" };
      const user = [...request.messages].reverse().find((message: any) => message.role === "user");
      const lastLine = user ? String(user.text).split("\\n").at(-1) : "";
      yield { type: "text_delta", delta: api.config.prefix + ":" + lastLine };
      yield { type: "finish", stopReason: "end_turn", usage: { inputTokens: 3, outputTokens: 1 } };
    },
  }));
}
`,
      );
      const host = await loadExtensions({
        dir: h.paths.extensionsDir,
        enabled: true,
        settings: h.config.extensions.settings,
        logger: h.logger,
      });
      expect(host.loaded).toEqual(["px"]);
      const provider = createProviderForAgent(h.config, new SecretStore(new Map(), {}));
      const runner = newRunner(h, { provider, extensions: host });
      const sessionId = bindCliSession(h);
      const result = await runner.run({ sessionId, text: "ping", signal: new AbortController().signal });
      expect(result.stopReason).toBe("end_turn");
      expect(result.text).toBe("echo:ping");
      const usage = h.db.query("SELECT provider, model FROM usage").all() as Array<{ provider: string; model: string }>;
      expect(usage).toEqual([{ provider: "eprov", model: "eprov-1" }]);
    } finally {
      await h.cleanup();
    }
  });

  test("doctor counts loaded extensions and reports load failures", async () => {
    const tmp = await makeTempDir();
    try {
      await writeConfig(tmp.dir, "[telegram]\nenabled = false\n[web]\nenabled = false\n");
      for (const dir of ["skills", "memory", "extensions", "tool-output", "workspace"]) {
        await mkdir(path.join(tmp.dir, dir), { recursive: true });
      }
      await writeFileAt(path.join(tmp.dir, "secrets.toml"), "", 0o600);
      await writeFileAt(
        path.join(tmp.dir, "extensions", "good", "index.ts"),
        'export default function (api: any) { api.registerTool({ name: "t", description: "d", parameters: { type: "object" }, async execute() { return { content: "x" }; } }); }\n',
      );
      await writeFileAt(
        path.join(tmp.dir, "extensions", "bad", "index.ts"),
        'export default function () { throw new Error("doctor boom"); }\n',
      );
      const lines: string[] = [];
      const { runCli } = await import("../src/main.ts");
      const code = await runCli(["doctor"], {
        env: { DIRNESS_HOME: tmp.dir },
        out: (line) => lines.push(line),
        err: (line) => lines.push(line),
      });
      expect(code).toBe(0);
      expect(lines).toContain("ok extensions 1 loaded");
      expect(lines.some((line) => line.startsWith("warn extension bad failed: doctor boom"))).toBe(true);
    } finally {
      await tmp.cleanup();
    }
  });
});
