import { describe, expect, test } from "bun:test";
import { mkdir, readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { formatDateKey, startOfZonedDay } from "../src/platform/clock.ts";
import { contextBudgetTokens } from "../src/loop/tokens.ts";
import { TurnService } from "../src/gateways/turn-service.ts";
import { WebGateway } from "../src/gateways/web.ts";
import { startServe } from "../src/serve.ts";
import { getBinding, getSession, loadEntries } from "../src/sessions/store.ts";
import type { ApprovalAsk } from "../src/tools/approvals.ts";
import type { TurnRunner } from "../src/loop/run-turn.ts";
import type { WebGatewayOptions } from "../src/gateways/web.ts";
import { bindCliSession, makeHarness, newRunner, type TestHarness } from "./harness.ts";
import { makeTempDir, writeConfig, writeFileAt } from "./helpers.ts";

const TOKEN = "web-test-token-123";

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${TOKEN}`, ...extra };
}

function makeWeb(
  h: TestHarness,
  options: {
    runner?: TurnRunner;
    now?: () => number;
    yolo?: boolean;
  } = {},
): { gateway: WebGateway; service: TurnService; base: string } {
  const runner = options.runner ?? h.runner;
  const service = new TurnService({ runner, db: h.db, config: h.config, logger: h.logger });
  const gatewayOptions: WebGatewayOptions = {
    token: TOKEN,
    db: h.db,
    config: h.config,
    logger: h.logger,
    service,
    runner,
    paths: h.paths,
    hostname: "127.0.0.1",
    port: 0,
    yoloEnabled: () => runner.yoloEnabled(),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.yolo === true ? { yolo: true } : {}),
  };
  const gateway = new WebGateway(gatewayOptions);
  const port = gateway.start();
  return { gateway, service, base: `http://127.0.0.1:${port}` };
}

async function readNdjson(
  response: Response,
  onEvent?: (event: Record<string, any>) => Promise<void> | void,
): Promise<Array<Record<string, any>>> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const events: Array<Record<string, any>> = [];
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    buffer += decoder.decode(chunk.value, { stream: true });
    let index;
    while ((index = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim() === "") continue;
      const event = JSON.parse(line) as Record<string, any>;
      events.push(event);
      if (onEvent) await onEvent(event);
    }
  }
  return events;
}

describe("web gateway", () => {
  test("auth is required on /api/*; static assets serve without auth", async () => {
    const h = await makeHarness();
    try {
      const { gateway, base } = makeWeb(h);
      const root = await fetch(`${base}/`);
      expect(root.status).toBe(200);
      expect(await root.text()).toContain("dirness");
      const app = await fetch(`${base}/app.js`);
      expect(app.status).toBe(200);
      expect(await app.text()).toContain("sendChat");
      const css = await fetch(`${base}/style.css`);
      expect(css.status).toBe(200);
      expect(await css.text()).toContain(".topbar");

      const noAuth = await fetch(`${base}/api/sessions`);
      expect(noAuth.status).toBe(401);
      expect(await noAuth.json()).toEqual({ error: "unauthorized" });
      const statusNoAuth = await fetch(`${base}/api/status`);
      expect(statusNoAuth.status).toBe(401);
      const wrong = await fetch(`${base}/api/sessions`, { headers: { authorization: "Bearer wrong" } });
      expect(wrong.status).toBe(401);
      const good = await fetch(`${base}/api/sessions`, { headers: authHeaders() });
      expect(good.status).toBe(200);
      expect(await good.json()).toEqual({ sessions: [] });

      const status = (await (
        await fetch(`${base}/api/status`, { headers: authHeaders() })
      ).json()) as Record<string, any>;
      expect(status.provider).toBe(h.config.agent.provider);
      expect(status.model).toBe(h.config.agent.model);
      expect(status.thinking).toBe(h.config.agent.thinking);
      expect(status.workspace).toBe(h.paths.workspaceDir);
      expect(status.contextWindow).toBe(h.modelLimits.contextWindow);
      expect(status.budgetTokens).toBe(contextBudgetTokens(h.config, h.modelLimits));
      expect(status.context).toEqual({
        usedTokens: 0,
        budgetTokens: contextBudgetTokens(h.config, h.modelLimits),
        contextWindow: h.modelLimits.contextWindow,
      });
      expect(status.sessionId).toBeNull();
      expect(status.bindingSessionId).toBeNull();
      expect(status.yolo).toBe(false);
      expect(typeof status.version).toBe("string");
      gateway.stop();
    } finally {
      await h.cleanup();
    }
  });

  test("POST /api/chat streams NDJSON events, runs tools, and stores the session", async () => {
    const h = await makeHarness();
    try {
      const { gateway, base } = makeWeb(h);
      h.provider
        .enqueueToolCalls([{ name: "write", arguments: { path: "web.txt", content: "web write\n" } }])
        .enqueueText("all done");

      const response = await fetch(`${base}/api/chat`, {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ text: "please write" }),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type") ?? "").toContain("application/x-ndjson");
      const events = await readNdjson(response);
      const types = events.map((event) => event.type);
      expect(types[0]).toBe("turn_start");
      expect(types).toContain("tool_start");
      expect(types).toContain("tool_end");
      expect(types).toContain("text_delta");
      expect(types.at(-1)).toBe("turn_end");

      const turnStart = events.find((event) => event.type === "turn_start")!;
      const sessionId = String(turnStart.sessionId);
      expect(turnStart.turnId).toBeTruthy();
      const toolStart = events.find((event) => event.type === "tool_start")!;
      expect(toolStart.tool).toBe("write");
      expect(toolStart.args).toMatchObject({ path: "web.txt" });
      const toolEnd = events.find((event) => event.type === "tool_end")!;
      expect(toolEnd.isError).toBe(false);
      expect(typeof toolEnd.durationMs).toBe("number");
      const deltas = events.filter((event) => event.type === "text_delta").map((event) => event.delta).join("");
      expect(deltas).toBe("all done");
      expect(events.at(-1)?.stopReason).toBe("end_turn");
      expect(events.at(-1)?.usage).toEqual({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 });
      const turnEnd = events.at(-1)!;
      expect(typeof turnEnd.generationMs).toBe("number");
      expect(turnEnd.context.contextWindow).toBe(h.modelLimits.contextWindow);
      expect(turnEnd.context.budgetTokens).toBe(contextBudgetTokens(h.config, h.modelLimits));
      expect(turnEnd.context.usedTokens).toBeGreaterThan(0);
      expect(await readFile(path.join(h.paths.workspaceDir, "web.txt"), "utf8")).toBe("web write\n");

      const statusAfter = (await (
        await fetch(`${base}/api/status?session=${encodeURIComponent(sessionId)}`, { headers: authHeaders() })
      ).json()) as Record<string, any>;
      expect(statusAfter.sessionId).toBe(sessionId);
      expect(statusAfter.bindingSessionId).toBe(sessionId);
      expect(statusAfter.context.budgetTokens).toBe(contextBudgetTokens(h.config, h.modelLimits));
      expect(statusAfter.context.usedTokens).toBeGreaterThan(0);

      const list = (await (await fetch(`${base}/api/sessions`, { headers: authHeaders() })).json()) as {
        sessions: Array<Record<string, any>>;
      };
      expect(list.sessions).toHaveLength(1);
      expect(list.sessions[0]).toMatchObject({
        id: sessionId,
        title: "please write",
        source: "web",
        kind: "chat",
        messageCount: 4,
      });
      expect(list.sessions[0]?.bindings).toContain("web:main");

      const detail = (await (
        await fetch(`${base}/api/sessions/${sessionId}`, { headers: authHeaders() })
      ).json()) as Record<string, any>;
      expect(detail.session.id).toBe(sessionId);
      expect(detail.compaction).toBeNull();
      expect(detail.messages.map((message: any) => message.role)).toEqual([
        "user",
        "assistant",
        "toolResult",
        "assistant",
      ]);
      expect(detail.messages[2].content).toContain("wrote web.txt");
      expect(detail.usage.length).toBe(1);
      expect(detail.usage[0].turnId).toBe(turnStart.turnId);
      expect(detail.usage[0].provider).toBe("openrouter");
      gateway.stop();
    } finally {
      await h.cleanup();
    }
  });

  test("approval_request event plus POST /api/approvals/:id unblocks allow and deny", async () => {
    const h = await makeHarness();
    let gateway: WebGateway;
    try {
      const ask: ApprovalAsk = (request, signal) => gateway.handleApproval(request, signal);
      const runner = newRunner(h, { ask });
      const setup = makeWeb(h, { runner });
      gateway = setup.gateway;
      const base = setup.base;

      for (const decision of ["allow_once", "deny"] as const) {
        const file = decision === "allow_once" ? "web-allowed.txt" : "web-denied.txt";
        h.provider
          .enqueueToolCalls([{ name: "bash", arguments: { command: `echo ok > ${file}` } }])
          .enqueueText(decision === "allow_once" ? "bash allowed" : "bash denied");
        let approvalSeen = false;
        const response = await fetch(`${base}/api/chat`, {
          method: "POST",
          headers: authHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ text: `run ${decision}` }),
        });
        const events = await readNdjson(response, async (event) => {
          if (event.type !== "approval_request") return;
          approvalSeen = true;
          expect(event.tool).toBe("bash");
          expect(event.args.command).toBe(`echo ok > ${file}`);
          expect(typeof event.scope).toBe("string");
          const decisionResponse = await fetch(`${base}/api/approvals/${encodeURIComponent(event.approvalId)}`, {
            method: "POST",
            headers: authHeaders({ "content-type": "application/json" }),
            body: JSON.stringify({ decision }),
          });
          expect(decisionResponse.status).toBe(200);
          expect(await decisionResponse.json()).toEqual({ ok: true });
        });
        expect(approvalSeen).toBe(true);
        const deltas = events.filter((event) => event.type === "text_delta").map((event) => event.delta).join("");
        expect(deltas).toBe(decision === "allow_once" ? "bash allowed" : "bash denied");
        expect(events.at(-1)?.type).toBe("turn_end");
        if (decision === "allow_once") {
          expect(await readFile(path.join(h.paths.workspaceDir, file), "utf8")).toContain("ok");
        } else {
          await expect(readFile(path.join(h.paths.workspaceDir, file), "utf8")).rejects.toThrow();
        }
      }
      const approvals = h.db
        .query("SELECT status, decision FROM approvals ORDER BY rowid")
        .all() as Array<{ status: string; decision: string }>;
      expect(approvals).toEqual([
        { status: "approved", decision: "allow_once" },
        { status: "denied", decision: "deny" },
      ]);

      const unknown = await fetch(`${base}/api/approvals/nope`, {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ decision: "allow_once" }),
      });
      expect(unknown.status).toBe(404);
      const badDecision = await fetch(`${base}/api/approvals/nope`, {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json" }),
        body: JSON.stringify({ decision: "maybe" }),
      });
      expect(badDecision.status).toBe(400);
      gateway.stop();
    } finally {
      await h.cleanup();
    }
  }, 10000);

  test("sessions endpoints: new, list, delete removes entries and tool-output", async () => {
    const h = await makeHarness();
    try {
      const { gateway, base } = makeWeb(h);
      const created = await fetch(`${base}/api/sessions/new`, {
        method: "POST",
        headers: authHeaders({ "content-type": "application/json" }),
        body: "{}",
      });
      expect(created.status).toBe(200);
      const createdBody = (await created.json()) as { sessionId: string };
      expect(getBinding(h.db, "web:main")).toBe(createdBody.sessionId);
      expect(getSession(h.db, createdBody.sessionId)?.source).toBe("web");

      const list = (await (await fetch(`${base}/api/sessions`, { headers: authHeaders() })).json()) as {
        sessions: Array<{ id: string }>;
      };
      expect(list.sessions.map((session) => session.id)).toContain(createdBody.sessionId);

      await writeFileAt(path.join(h.paths.toolOutputDir, createdBody.sessionId, "x.txt"), "spill");
      const deleted = await fetch(`${base}/api/sessions/${createdBody.sessionId}`, {
        method: "DELETE",
        headers: authHeaders(),
      });
      expect(deleted.status).toBe(200);
      expect(await deleted.json()).toEqual({ ok: true });
      expect(getSession(h.db, createdBody.sessionId)).toBeUndefined();
      expect(getBinding(h.db, "web:main")).toBeUndefined();
      await expect(
        readFile(path.join(h.paths.toolOutputDir, createdBody.sessionId, "x.txt"), "utf8"),
      ).rejects.toThrow();

      const missingDelete = await fetch(`${base}/api/sessions/s_missing`, {
        method: "DELETE",
        headers: authHeaders(),
      });
      expect(missingDelete.status).toBe(404);
      const missingGet = await fetch(`${base}/api/sessions/s_missing`, { headers: authHeaders() });
      expect(missingGet.status).toBe(404);
      gateway.stop();
    } finally {
      await h.cleanup();
    }
  });

  test("skills and memory endpoints return live data with usage and supporting files", async () => {
    const h = await makeHarness();
    try {
      const { gateway, base } = makeWeb(h);
      await h.runner.skills.create({
        name: "web-skill",
        description: "Web skill for tests.",
        body: "Follow the web steps.",
      });
      await writeFileAt(path.join(h.paths.skillsDir, "web-skill", "references", "note.md"), "note");
      h.db
        .query(
          "INSERT INTO skill_usage (name, created_at, created_by, use_count, patch_count, last_used_at) VALUES (?,?,?,?,?,?)",
        )
        .run("web-skill", 1000, "agent", 2, 1, 5000);
      await writeFileAt(path.join(h.paths.memoryDir, "MEMORY.md"), "remember this");
      await writeFileAt(path.join(h.paths.memoryDir, "USER.md"), "dika");

      const skills = (await (await fetch(`${base}/api/skills`, { headers: authHeaders() })).json()) as {
        skills: Array<Record<string, any>>;
      };
      expect(skills.skills).toHaveLength(1);
      expect(skills.skills[0]).toMatchObject({
        name: "web-skill",
        description: "Web skill for tests.",
        useCount: 2,
        patchCount: 1,
        lastUsedAt: 5000,
      });
      expect(skills.skills[0]?.path).toContain("web-skill");

      const detail = (await (
        await fetch(`${base}/api/skills/web-skill`, { headers: authHeaders() })
      ).json()) as Record<string, any>;
      expect(detail.body).toContain("Follow the web steps.");
      expect(detail.files).toEqual(["references/note.md"]);
      const missingSkill = await fetch(`${base}/api/skills/nope`, { headers: authHeaders() });
      expect(missingSkill.status).toBe(404);

      const memory = (await (await fetch(`${base}/api/memory`, { headers: authHeaders() })).json()) as {
        memory: { content: string; size: number; cap: number; file: string };
        user: { content: string; size: number; cap: number; file: string };
      };
      expect(memory.memory).toEqual({ file: "MEMORY.md", content: "remember this", size: 13, cap: 2200 });
      expect(memory.user).toEqual({ file: "USER.md", content: "dika", size: 4, cap: 1375 });
      gateway.stop();
    } finally {
      await h.cleanup();
    }
  });

  test("usage endpoint aggregates tokens by day and model for each range", async () => {
    const h = await makeHarness({ configText: '[agent]\ntimezone = "Asia/Jakarta"\n' });
    try {
      const now = Date.UTC(2026, 0, 10, 5, 0); // 2026-01-10 12:00 in Asia/Jakarta
      const { gateway, base } = makeWeb(h, { now: () => now });
      const insert = h.db.query(
        "INSERT INTO usage (session_id, turn_id, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
      );
      insert.run("s1", "t1", "p", "m1", 10, 2, 1, 0, Date.UTC(2026, 0, 10, 1, 0));
      insert.run("s1", "t1", "p", "m1", 5, 1, 0, 0, Date.UTC(2026, 0, 10, 2, 0));
      insert.run("s1", "t2", "p", "m2", 20, 4, 2, 1, Date.UTC(2026, 0, 9, 1, 0));
      insert.run("s1", "t3", "p", "m1", 7, 7, 0, 0, Date.UTC(2025, 11, 31, 1, 0));

      const get = async (range: string) =>
        (await (
          await fetch(`${base}/api/usage?range=${range}`, { headers: authHeaders() })
        ).json()) as Record<string, any>;

      const day = await get("day");
      expect(day.range).toBe("day");
      expect(day.totals).toEqual({ inputTokens: 15, outputTokens: 3, cacheReadTokens: 1, cacheWriteTokens: 0, turns: 1 });
      expect(day.byDay).toEqual([
        { day: formatDateKey(now, "Asia/Jakarta"), inputTokens: 15, outputTokens: 3, cacheReadTokens: 1, cacheWriteTokens: 0, turns: 1 },
      ]);
      expect(day.byModel).toEqual([
        { provider: "p", model: "m1", inputTokens: 15, outputTokens: 3, cacheReadTokens: 1, cacheWriteTokens: 0, turns: 1 },
      ]);

      const week = await get("week");
      expect(week.from).toBe(startOfZonedDay(now, "Asia/Jakarta", 6));
      expect(week.totals).toEqual({ inputTokens: 35, outputTokens: 7, cacheReadTokens: 3, cacheWriteTokens: 1, turns: 2 });
      expect(week.byDay.map((row: any) => row.day)).toEqual(["2026-01-09", "2026-01-10"]);

      const month = await get("month");
      expect(month.totals).toEqual({ inputTokens: 42, outputTokens: 14, cacheReadTokens: 3, cacheWriteTokens: 1, turns: 3 });
      expect(month.byModel).toEqual([
        { provider: "p", model: "m1", inputTokens: 22, outputTokens: 10, cacheReadTokens: 1, cacheWriteTokens: 0, turns: 2 },
        { provider: "p", model: "m2", inputTokens: 20, outputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: 1, turns: 1 },
      ]);

      const all = await get("all");
      expect(all.from).toBeNull();
      expect(all.totals).toEqual({ inputTokens: 42, outputTokens: 14, cacheReadTokens: 3, cacheWriteTokens: 1, turns: 3 });
      expect(all.byDayModel).toHaveLength(3);

      const bad = await fetch(`${base}/api/usage?range=year`, { headers: authHeaders() });
      expect(bad.status).toBe(400);
      gateway.stop();
    } finally {
      await h.cleanup();
    }
  });

  test("status endpoint mirrors live model, thinking, context window, and yolo", async () => {
    const h = await makeHarness();
    try {
      h.config.agent.model = "picked-model";
      h.config.agent.thinking = "high";
      h.runner.setModelLimits({ contextWindow: 1_000_000, maxOutputTokens: 384000 });
      const { gateway, base } = makeWeb(h);
      const readStatus = async (): Promise<Record<string, any>> =>
        (await (await fetch(`${base}/api/status`, { headers: authHeaders() })).json()) as Record<string, any>;
      const initial = await readStatus();
      expect(initial.model).toBe("picked-model");
      expect(initial.thinking).toBe("high");
      expect(initial.contextWindow).toBe(1_000_000);
      expect(initial.budgetTokens).toBe(contextBudgetTokens(h.config, h.runner.modelLimits));
      expect(initial.context).toEqual({
        usedTokens: 0,
        budgetTokens: contextBudgetTokens(h.config, h.runner.modelLimits),
        contextWindow: 1_000_000,
      });
      expect(initial.yolo).toBe(false);
      h.runner.setYolo(true);
      expect((await readStatus()).yolo).toBe(true);
      h.runner.toggleYolo();
      expect((await readStatus()).yolo).toBe(false);
      gateway.stop();
    } finally {
      await h.cleanup();
    }
  });

  test("static page has five views and no external URLs", async () => {
    const index = readFileSync(new URL("../web/index.html", import.meta.url), "utf8");
    const app = readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
    const css = readFileSync(new URL("../web/style.css", import.meta.url), "utf8");
    for (const source of [index, app, css]) {
      expect(source).not.toMatch(/https?:\/\//);
      expect(source).not.toMatch(/\/\/cdn/i);
    }
    for (const view of ["chat", "sessions", "skills", "memory", "usage"]) {
      expect(index).toContain(`data-view="${view}"`);
      expect(index).toContain(`id="view-${view}"`);
    }
    for (const label of ["Chat", "Sessions", "Skills", "Memory", "Usage"]) {
      expect(index).toContain(label);
    }
    for (const id of [
      "status-model",
      "status-context",
      "status-thinking",
      "status-workspace",
      "status-session",
      "status-yolo",
      "turn-status",
    ]) {
      expect(index).toContain(`id="${id}"`);
    }
    expect(app).toContain("/api/status");
    expect(app).toContain("formatTokenCount");
    expect(app).toContain("formatTps");
    expect(app).toContain("formatCacheHitRate");
    expect(app).toContain("tokens ");
    expect(app).toContain("cache hit ");
    expect(css).toContain("@media (max-width: 700px)");
    expect(css).toContain("100dvh");
  });
});

describe("serve with web gateway", () => {
  test("starts the web server, reports port and web=on, serves auth-gated API, stops cleanly", async () => {
    const tmp = await makeTempDir();
    try {
      await writeConfig(
        tmp.dir,
        [
          "[agent]",
          'provider = "p"',
          'model = "m"',
          "[providers.p]",
          'kind = "openai"',
          'base_url = "http://127.0.0.1:9/v1"',
          'api_key = ""',
          "[telegram]",
          "enabled = false",
          "[web]",
          "enabled = true",
          'bind = "127.0.0.1"',
          "port = 8787",
          'token = "web"',
        ].join("\n"),
      );
      await writeFileAt(path.join(tmp.dir, "secrets.toml"), 'web = "servetoken-123"\n', 0o600);
      const lines: string[] = [];
      const handle = await startServe({
        env: { DIRNESS_HOME: tmp.dir },
        out: (line) => lines.push(line),
        webPort: 0,
        modelLimits: { contextWindow: 128000, maxOutputTokens: 4096 },
      });
      expect(handle.port).toBeGreaterThan(0);
      expect(handle.readyLine).toContain("web=on");
      expect(handle.readyLine).toContain(`port=${handle.port}`);
      expect(handle.readyLine).toContain("telegram=off");
      expect(lines).toEqual([handle.readyLine]);
      const base = `http://127.0.0.1:${handle.port}`;
      const page = await fetch(`${base}/`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("dirness");
      const unauthorized = await fetch(`${base}/api/sessions`);
      expect(unauthorized.status).toBe(401);
      const authorized = await fetch(`${base}/api/sessions`, {
        headers: { authorization: "Bearer servetoken-123" },
      });
      expect(authorized.status).toBe(200);
      expect(await authorized.json()).toEqual({ sessions: [] });
      await handle.stop();
      await expect(fetch(`${base}/`)).rejects.toThrow();
    } finally {
      await tmp.cleanup();
    }
  });
});
