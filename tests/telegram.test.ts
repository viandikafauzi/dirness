import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { mkdir } from "node:fs/promises";
import { TelegramGateway, splitTelegramMessage, type TelegramUpdate } from "../src/gateways/telegram.ts";
import { TurnService } from "../src/gateways/turn-service.ts";
import { loadConfig } from "../src/config/load.ts";
import type { Provider, ProviderEvent, StreamRequest } from "../src/providers/types.ts";
import { getBinding, getSession, loadEntries } from "../src/sessions/store.ts";
import { startServe } from "../src/serve.ts";
import { VERSION } from "../src/version.ts";
import type { ApprovalAsk } from "../src/tools/approvals.ts";
import type { StoredMessage } from "../src/types.ts";
import { bindCliSession, makeHarness, newRunner, type TestHarness } from "./harness.ts";
import { makeTempDir, writeConfig, writeFileAt } from "./helpers.ts";

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, label = "condition", timeoutMs = 3000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
    await sleep(5);
  }
}

interface SentMessage {
  chat_id: number;
  text: string;
  message_id?: number;
  reply_markup?: { inline_keyboard?: Array<Array<{ text: string; callback_data: string }>> };
}

interface EditedMessage {
  chat_id: number;
  message_id: number;
  text: string;
  reply_markup?: { inline_keyboard?: unknown[] };
}

class FakeTelegram {
  readonly token = "TEST_TOKEN_12345";
  readonly updates: TelegramUpdate[] = [];
  readonly sent: SentMessage[] = [];
  readonly edited: EditedMessage[] = [];
  readonly actions: Array<{ chat_id: number; action: string }> = [];
  readonly answered: Array<{ callback_query_id: string; text?: string }> = [];
  readonly pollCalls: Array<{ offset?: number; timeout?: number }> = [];
  private queued: TelegramUpdate[] = [];
  private server: ReturnType<typeof Bun.serve> | null = null;
  url = "";

  async start(): Promise<void> {
    this.server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: async (request) => this.handle(request),
    });
    this.url = `http://127.0.0.1:${this.server.port}`;
  }

  async stop(): Promise<void> {
    this.server?.stop(true);
    this.server = null;
  }

  push(update: TelegramUpdate): void {
    this.queued.push(update);
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const pathParts = url.pathname.split("/");
    const method = pathParts[pathParts.length - 1] ?? "";
    if (pathParts[1] !== `bot${this.token}`) return Response.json({ ok: false }, { status: 404 });
    const body = (await request.json().catch(() => ({}))) as Record<string, any>;
    if (method === "getUpdates") {
      this.pollCalls.push({ offset: body.offset, timeout: body.timeout });
      if (this.queued.length === 0) await sleep(10);
      const result = this.queued.splice(0);
      return Response.json({ ok: true, result });
    }
    if (method === "sendMessage") {
      this.sent.push(body as SentMessage);
      return Response.json({ ok: true, result: { message_id: this.sent.length } });
    }
    if (method === "editMessageText") {
      this.edited.push(body as EditedMessage);
      return Response.json({ ok: true, result: true });
    }
    if (method === "sendChatAction") {
      this.actions.push(body as { chat_id: number; action: string });
      return Response.json({ ok: true, result: true });
    }
    if (method === "answerCallbackQuery") {
      this.answered.push(body as { callback_query_id: string; text?: string });
      return Response.json({ ok: true, result: true });
    }
    return Response.json({ ok: false, description: "unknown method" }, { status: 404 });
  }
}

function messageUpdate(updateId: number, userId: number, chatId: number, text: string): TelegramUpdate {
  return {
    update_id: updateId,
    message: {
      message_id: updateId,
      from: { id: userId },
      chat: { id: chatId, type: "private" },
      text,
    },
  };
}

function callbackUpdate(updateId: number, userId: number, chatId: number, data: string): TelegramUpdate {
  return {
    update_id: updateId,
    callback_query: {
      id: `cb-${updateId}`,
      from: { id: userId },
      data,
      message: { chat: { id: chatId }, message_id: updateId + 100 },
    },
  };
}

function makeGateway(
  h: TestHarness,
  fake: FakeTelegram,
  options: {
    allowUsers?: number[];
    runner?: ReturnType<typeof newRunner>;
    typingIntervalMs?: number;
    configFile?: string;
    onRestartRequested?: () => void;
    listModels?: () => Promise<{
      ok: boolean;
      models: string[];
      limits?: Record<string, { contextWindow: number; maxOutputTokens: number }>;
      error?: string;
    }>;
  } = {},
): { gateway: TelegramGateway; service: TurnService } {
  const runner = options.runner ?? h.runner;
  const service = new TurnService({ runner, db: h.db, config: h.config, logger: h.logger });
  const gateway = new TelegramGateway({
    token: fake.token,
    allowUsers: options.allowUsers ?? [42],
    baseUrl: fake.url,
    db: h.db,
    config: h.config,
    logger: h.logger,
    service,
    runner,
    typingIntervalMs: options.typingIntervalMs ?? 20,
    pollErrorDelayMs: 10,
    ...(options.configFile === undefined ? {} : { configFile: options.configFile }),
    ...(options.onRestartRequested === undefined ? {} : { onRestartRequested: options.onRestartRequested }),
    ...(options.listModels === undefined ? {} : { listModels: options.listModels }),
  });
  return { gateway, service };
}

class ManualProvider implements Provider {
  readonly pending: Array<() => void> = [];
  async *stream(_request: StreamRequest, signal: AbortSignal): AsyncIterable<ProviderEvent> {
    yield { type: "start" };
    yield { type: "text_delta", delta: "part" };
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", finish);
        resolve();
      };
      this.pending.push(finish);
      if (signal.aborted) finish();
      else signal.addEventListener("abort", finish, { once: true });
    });
    if (signal.aborted) {
      yield { type: "finish", stopReason: "aborted" };
      return;
    }
    yield { type: "text_delta", delta: " done" };
    yield { type: "finish", stopReason: "end_turn" };
  }
}

describe("telegram gateway", () => {
  test("allowlisted message runs a turn and replies; non-allowed senders are dropped; offset is saved", async () => {
    const h = await makeHarness();
    const fake = new FakeTelegram();
    await fake.start();
    try {
      const { gateway } = makeGateway(h, fake);
      gateway.start();
      h.provider.enqueueText("hi from bot");
      fake.push(messageUpdate(1, 42, 1001, "hello bot"));
      fake.push(messageUpdate(2, 99, 1002, "let me in"));
      await waitFor(() => fake.sent.some((message) => message.text === "hi from bot"), "final reply");
      expect(fake.sent).toHaveLength(1);
      expect(fake.sent[0]?.chat_id).toBe(1001);
      expect(h.provider.requests).toHaveLength(1);
      const bound = getBinding(h.db, "tg:1001");
      expect(bound).toBeDefined();
      const session = getSession(h.db, bound ?? "");
      expect(session?.source).toBe("telegram");
      expect(session?.title).toBe("hello bot");
      expect(getBinding(h.db, "tg:1002")).toBeUndefined();

      await waitFor(() => {
        const row = h.db.query("SELECT value FROM meta WHERE key = 'telegram_offset'").get() as { value: string } | null;
        return row?.value === "3";
      }, "offset in meta");
      expect(h.logs.some((line) => line.includes(fake.token))).toBe(false);
      await gateway.stop();
    } finally {
      await gatewayStop(fake);
      await h.cleanup();
    }
  });

  test("commands: /new, /status, /skills, /learn with no model call except /learn", async () => {
    const h = await makeHarness();
    const fake = new FakeTelegram();
    await fake.start();
    try {
      await h.runner.skills.create({ name: "demo", description: "Demo skill for telegram.", body: "Do it." });
      const { gateway } = makeGateway(h, fake);
      gateway.start();

      h.provider.enqueueText("first reply");
      fake.push(messageUpdate(1, 42, 1001, "first message"));
      await waitFor(() => fake.sent.some((message) => message.text === "first reply"), "first reply");
      const firstSession = getBinding(h.db, "tg:1001");

      fake.push(messageUpdate(2, 42, 1001, "/status"));
      await waitFor(() => fake.sent.some((message) => message.text.includes("session:")), "status reply");
      const status = fake.sent.find((message) => message.text.includes("session:"))?.text ?? "";
      expect(status).toContain(`session: ${firstSession}`);
      expect(status).toContain("title: first message");
      expect(status).toContain("turn: idle");
      expect(status).toContain("queue: 0");
      expect(status).toContain("skills: 1");
      expect(status).toContain("jobs: 0");
      expect(status).toContain(`version: ${VERSION}`);

      fake.push(messageUpdate(3, 42, 1001, "/skills"));
      await waitFor(() => fake.sent.some((message) => message.text === "- demo: Demo skill for telegram."), "skills reply");

      fake.push(messageUpdate(4, 42, 1001, "/new"));
      await waitFor(
        () => fake.sent.some((message) => message.text.includes("new session will start on the next message")),
        "new reply",
      );
      expect(getBinding(h.db, "tg:1001")).toBeUndefined();

      fake.push(messageUpdate(5, 42, 1001, "/status"));
      await waitFor(() => fake.sent.some((message) => message.text.includes("session: (none)")), "status none");

      h.provider.enqueueText("learned reply");
      h.provider.enqueueText(JSON.stringify({ skills: [], memory: [] }));
      fake.push(messageUpdate(6, 42, 1001, "/learn keyword here"));
      await waitFor(() => fake.sent.some((message) => message.text === "learned reply"), "learn reply");
      await waitFor(() => h.provider.requests.length === 3, "learn + review requests");
      const learnRequest = h.provider.requests[1]!;
      const learnUser = learnRequest.messages.at(-1);
      if (learnUser?.role !== "user") throw new Error("expected user message");
      expect(learnUser.text).toContain("Keyword: keyword here");
      const reviewRequest = h.provider.requests[2]!;
      expect(reviewRequest.tools).toHaveLength(0);
      await waitFor(() => getBinding(h.db, "tg:1001") !== undefined, "learn session");

      const requestCount = h.provider.requests.length;
      fake.push(messageUpdate(7, 42, 1001, "/bogus"));
      await waitFor(() => fake.sent.some((message) => message.text.includes("unknown command /bogus")), "unknown command");
      expect(h.provider.requests).toHaveLength(requestCount);
      await gateway.stop();
    } finally {
      await gatewayStop(fake);
      await h.cleanup();
    }
  });

  test("commands: /model, /thinking, /reasoning, /config, /exit, and /restart", async () => {
    const h = await makeHarness();
    const fake = new FakeTelegram();
    await fake.start();
    try {
      const events: string[] = [];
      const { gateway } = makeGateway(h, fake, {
        configFile: h.paths.configFile,
        listModels: async () => ({
          ok: true,
          models: ["telegram-model", "other-model"],
          limits: {
            "telegram-model": { contextWindow: 500000, maxOutputTokens: 64000 },
            "other-model": { contextWindow: 1_000_000, maxOutputTokens: 384000 },
          },
        }),
        onRestartRequested: () => {
          events.push(fake.sent.some((message) => message.text === "restarting dirness service…") ? "after-reply" : "before-reply");
        },
      });
      gateway.start();

      fake.push(messageUpdate(1, 42, 1001, "/model telegram-model"));
      await waitFor(() => fake.sent.some((message) => message.text === "agent.model = telegram-model (saved)"), "model saved");
      expect(h.config.agent.model).toBe("telegram-model");
      expect(h.runner.modelLimits).toEqual({ contextWindow: 500000, maxOutputTokens: 64000 });
      expect(loadConfig({ home: h.home }).config.agent.model).toBe("telegram-model");

      fake.push(messageUpdate(2, 42, 1001, "/model"));
      await waitFor(() => fake.sent.some((message) => message.text === "select a model:"), "model picker");
      const picker = fake.sent.find((message) => message.text === "select a model:");
      expect(picker?.reply_markup?.inline_keyboard?.[0]?.[0]?.text).toBe("✓ telegram-model");
      fake.push(callbackUpdate(3, 42, 1001, "ms:1"));
      await waitFor(() => h.config.agent.model === "other-model", "model picked");
      await waitFor(() => fake.answered.some((entry) => entry.text === "model set: other-model"), "model callback answer");
      expect(h.runner.modelLimits).toEqual({ contextWindow: 1_000_000, maxOutputTokens: 384000 });
      expect(loadConfig({ home: h.home }).config.agent.model).toBe("other-model");
      expect(fake.edited.some((entry) => entry.text === "model set: other-model")).toBe(true);

      fake.push(messageUpdate(4, 42, 1001, "/thinking low"));
      await waitFor(() => fake.sent.some((message) => message.text === "agent.thinking = low (saved)"), "thinking low");
      fake.push(messageUpdate(5, 42, 1001, "/reasoning high"));
      await waitFor(() => fake.sent.some((message) => message.text === "agent.thinking = high (saved)"), "reasoning high");
      expect(h.config.agent.thinking).toBe("high");
      expect(loadConfig({ home: h.home }).config.agent.thinking).toBe("high");

      fake.push(messageUpdate(6, 42, 1001, "/config context_window 1000000"));
      await waitFor(
        () => fake.sent.some((message) => message.text === 'unknown setting "context_window" (try /config)'),
        "removed setting rejected",
      );

      fake.push(messageUpdate(7, 42, 1001, "/exit"));
      await waitFor(
        () => fake.sent.some((message) => message.text.includes("exit is only for the local chat")),
        "exit local-only reply",
      );

      fake.push(messageUpdate(8, 42, 1001, "/restart"));
      await waitFor(() => events.length === 1, "restart callback");
      expect(events).toEqual(["after-reply"]);
      expect(fake.sent.some((message) => message.text === "restarting dirness service…")).toBe(true);
      await gateway.stop();
    } finally {
      await gatewayStop(fake);
      await h.cleanup();
    }
  });

  test("/yolo toggles approval bypass from Telegram", async () => {
    const h = await makeHarness();
    const fake = new FakeTelegram();
    await fake.start();
    try {
      const { gateway } = makeGateway(h, fake);
      gateway.start();
      expect(h.runner.yoloEnabled()).toBe(false);
      fake.push(messageUpdate(1, 42, 1001, "/yolo"));
      await waitFor(() => fake.sent.some((message) => message.text === "yolo on"), "yolo on");
      expect(h.runner.yoloEnabled()).toBe(true);

      h.provider
        .enqueueToolCalls([{ name: "bash", arguments: { command: "echo tg-yolo > tg-yolo.txt" } }])
        .enqueueText("tg yolo done");
      fake.push(messageUpdate(2, 42, 1001, "run bash"));
      await waitFor(() => fake.sent.some((message) => message.text === "tg yolo done"), "yolo turn done");
      expect(await readFile(path.join(h.paths.workspaceDir, "tg-yolo.txt"), "utf8")).toContain("tg-yolo");
      expect(fake.sent.some((message) => message.text.includes("approval needed"))).toBe(false);

      fake.push(messageUpdate(3, 42, 1001, "/yolo"));
      await waitFor(() => fake.sent.some((message) => message.text === "yolo off"), "yolo off");
      expect(h.runner.yoloEnabled()).toBe(false);
      fake.push(messageUpdate(4, 42, 1001, "/help"));
      await waitFor(() => fake.sent.some((message) => message.text.includes("/yolo [on|off]")), "help yolo");
      await gateway.stop();
    } finally {
      await gatewayStop(fake);
      await h.cleanup();
    }
  });

  test("/restart without a host restart callback reports it is serve-only", async () => {
    const h = await makeHarness();
    const fake = new FakeTelegram();
    await fake.start();
    try {
      const { gateway } = makeGateway(h, fake);
      gateway.start();
      fake.push(messageUpdate(1, 42, 1001, "/restart"));
      await waitFor(
        () => fake.sent.some((message) => message.text.includes("restart is only available in dirness serve")),
        "restart unavailable reply",
      );
      await gateway.stop();
    } finally {
      await gatewayStop(fake);
      await h.cleanup();
    }
  });

  test("approval buttons: callback_query approves/denies and answers the callback; /approve resolves a pending approval", async () => {
    const h = await makeHarness();
    const fake = new FakeTelegram();
    await fake.start();
    let gateway: TelegramGateway;
    try {
      const ask: ApprovalAsk = (request, signal) => gateway.handleApproval(request, signal);
      const runner = newRunner(h, { ask });
      ({ gateway } = makeGateway(h, fake, { runner }));
      gateway.start();

      for (const [index, decision] of [
        [0, "allow_once"],
        [1, "deny"],
      ] as const) {
        const file = decision === "allow_once" ? "allowed.txt" : "denied.txt";
        const updateBase = 10 + index * 4;
        h.provider
          .enqueueToolCalls([{ name: "bash", arguments: { command: `echo ok > ${file}` } }])
          .enqueueText(decision === "allow_once" ? "approved turn" : "denied turn");
        fake.push(messageUpdate(updateBase, 42, 1001, "run command"));
        await waitFor(
          () => fake.sent.filter((message) => message.reply_markup?.inline_keyboard !== undefined).length >= index + 1,
          "approval prompt",
        );
        const prompt = fake.sent.filter((message) => message.reply_markup !== undefined).at(-1)!;
        const buttons = prompt.reply_markup?.inline_keyboard?.[0] ?? [];
        expect(buttons.map((button) => button.text)).toEqual(["Allow once", "Always allow", "Deny"]);
        expect(prompt.text).toContain("approval needed");
        expect(prompt.text).toContain(`command: echo ok > ${file}`);
        const button = buttons.find((candidate) =>
          candidate.callback_data.endsWith(`:${decision}`),
        );
        expect(button).toBeDefined();
        fake.push(callbackUpdate(updateBase + 1, 42, 1001, button!.callback_data));
        await waitFor(
          () => fake.answered.some((answer) => answer.callback_query_id === `cb-${updateBase + 1}`),
          "answerCallbackQuery",
        );
        expect(fake.answered.at(-1)?.text).toBe(decision === "deny" ? "denied" : "approved");
        // The approval message is edited to show the outcome and buttons removed.
        const expectedLabel = decision === "deny" ? "→ denied" : "→ approved (allow once)";
        await waitFor(() => fake.edited.some((edit) => edit.text.includes(expectedLabel)), "approval message edited");
        const edited = fake.edited.find((edit) => edit.text.includes(expectedLabel))!;
        expect(edited.chat_id).toBe(1001);
        expect(edited.reply_markup?.inline_keyboard).toEqual([]);
        await waitFor(
          () => fake.sent.some((message) => message.text === (decision === "allow_once" ? "approved turn" : "denied turn")),
          "turn after decision",
        );
      }
      expect(await readFile(path.join(h.paths.workspaceDir, "allowed.txt"), "utf8")).toContain("ok");
      await expect(readFile(path.join(h.paths.workspaceDir, "denied.txt"), "utf8")).rejects.toThrow();
      const decisions = h.db
        .query("SELECT status, decision FROM approvals ORDER BY rowid")
        .all() as Array<{ status: string; decision: string }>;
      expect(decisions).toEqual([
        { status: "approved", decision: "allow_once" },
        { status: "denied", decision: "deny" },
      ]);

      // /approve answers the pending approval in this chat.
      h.provider
        .enqueueToolCalls([{ name: "bash", arguments: { command: "echo slash > slash.txt" } }])
        .enqueueText("slash approved");
      fake.push(messageUpdate(30, 42, 1001, "run another"));
      await waitFor(
        () => fake.sent.filter((message) => message.reply_markup !== undefined).length >= 3,
        "third approval prompt",
      );
      fake.push(messageUpdate(31, 42, 1001, "/approve"));
      await waitFor(() => fake.sent.some((message) => message.text === "slash approved"), "slash approved turn");
      expect(await readFile(path.join(h.paths.workspaceDir, "slash.txt"), "utf8")).toContain("slash");
      await waitFor(
        () => fake.edited.filter((edit) => edit.text.includes("→ approved (allow once)")).length >= 2,
        "slash /approve edits the approval message",
      );

      // No pending approval answers cleanly.
      fake.push(messageUpdate(32, 42, 1001, "/deny"));
      await waitFor(() => fake.sent.some((message) => message.text === "no pending approval"), "no pending");
      await gateway.stop();
    } finally {
      await gatewayStop(fake);
      await h.cleanup();
    }
  });

  test("/stop aborts the active turn in this chat", async () => {
    const h = await makeHarness();
    const fake = new FakeTelegram();
    await fake.start();
    try {
      const provider = new ManualProvider();
      const runner = newRunner(h, { provider });
      const { gateway } = makeGateway(h, fake, { runner });
      gateway.start();

      fake.push(messageUpdate(1, 42, 1001, "long task"));
      await waitFor(() => provider.pending.length === 1, "active turn started");
      fake.push(messageUpdate(3, 42, 1001, "/status"));
      await waitFor(() => fake.sent.some((message) => message.text.includes("turn: active")), "active status");
      const status = fake.sent.find((message) => message.text.includes("turn: active"))?.text ?? "";
      expect(status).toContain("queue: 0");

      // /stop from a different chat does not abort this chat's turn.
      fake.push(messageUpdate(4, 42, 2002, "/stop"));
      await waitFor(() => fake.sent.some((message) => message.text === "no active turn"), "other chat stop");

      fake.push(messageUpdate(5, 42, 1001, "/stop"));
      await waitFor(() => fake.sent.some((message) => message.text === "stopped the active turn"), "stop reply");
      await waitFor(() => fake.sent.some((message) => message.text === "part"), "aborted turn delivered");
      const session = getBinding(h.db, "tg:1001");
      if (session === undefined) throw new Error("expected tg session");
      const entries = loadEntries(h.db, session);
      const last = entries.at(-1)?.data as StoredMessage;
      expect(last.role).toBe("assistant");
      expect((last as { stopReason?: string }).stopReason).toBe("aborted");
      await gateway.stop();
    } finally {
      await gatewayStop(fake);
      await h.cleanup();
    }
  }, 10000);

  test("queued messages wait FIFO and /status reports the queue length", async () => {
    const h = await makeHarness();
    const fake = new FakeTelegram();
    await fake.start();
    try {
      const provider = new ManualProvider();
      const runner = newRunner(h, { provider });
      const { gateway } = makeGateway(h, fake, { runner });
      gateway.start();

      fake.push(messageUpdate(1, 42, 1001, "first task"));
      await waitFor(() => provider.pending.length === 1, "first turn active");
      fake.push(messageUpdate(2, 42, 1001, "second task"));
      await sleep(20);
      expect(provider.pending.length).toBe(1);

      fake.push(messageUpdate(3, 42, 1001, "/status"));
      await waitFor(() => fake.sent.some((message) => message.text.includes("turn: active")), "active status");
      expect(fake.sent.find((message) => message.text.includes("turn: active"))?.text).toContain("queue: 1");

      provider.pending.shift()!();
      await waitFor(() => provider.pending.length === 1 && fake.sent.some((message) => message.text === "part done"), "first done");
      provider.pending.shift()!();
      await waitFor(
        () => fake.sent.filter((message) => message.text === "part done").length === 2,
        "second done",
      );
      const sessionId = getBinding(h.db, "tg:1001");
      expect(sessionId).toBeDefined();
      const entries = loadEntries(h.db, sessionId ?? "");
      expect(entries.filter((entry) => entry.type === "message")).toHaveLength(4);
      expect(getSession(h.db, sessionId ?? "")?.title).toBe("first task");
      await gateway.stop();
    } finally {
      await gatewayStop(fake);
      await h.cleanup();
    }
  }, 10000);

  test("typing indicator repeats while a turn is active and stops when it ends", async () => {
    const h = await makeHarness();
    const fake = new FakeTelegram();
    await fake.start();
    try {
      const provider = new ManualProvider();
      const runner = newRunner(h, { provider });
      const { gateway } = makeGateway(h, fake, { runner, typingIntervalMs: 15 });
      gateway.start();
      fake.push(messageUpdate(1, 42, 1001, "work"));
      await waitFor(() => provider.pending.length === 1, "turn started");
      await waitFor(() => fake.actions.filter((action) => action.action === "typing").length >= 3, "typing actions");
      expect(fake.actions.every((action) => action.chat_id === 1001 && action.action === "typing")).toBe(true);

      provider.pending.shift()!();
      await waitFor(() => fake.sent.some((message) => message.text === "part done"), "final reply");
      const countAfter = fake.actions.length;
      await sleep(60);
      expect(fake.actions.length).toBe(countAfter);
      await gateway.stop();
    } finally {
      await gatewayStop(fake);
      await h.cleanup();
    }
  });

  test("long replies split on newline boundaries into chunks <= 4000 chars", async () => {
    const text = Array.from({ length: 250 }, (_, i) => `line ${i} ${"x".repeat(24)}`).join("\n");
    expect(text.length).toBeGreaterThan(4000);
    const chunks = splitTelegramMessage(text, 4000);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(4000);
    expect(chunks.join("")).toBe(text);

    const h = await makeHarness();
    const fake = new FakeTelegram();
    await fake.start();
    try {
      const { gateway } = makeGateway(h, fake);
      gateway.start();
      h.provider.enqueueText(text);
      fake.push(messageUpdate(1, 42, 1001, "long answer"));
      await waitFor(() => fake.sent.length >= chunks.length, "chunked reply");
      const sent = fake.sent.map((message) => message.text);
      expect(sent.length).toBe(chunks.length);
      for (const message of sent) expect(message.length).toBeLessThanOrEqual(4000);
      expect(sent.join("")).toBe(text);
      await gateway.stop();
    } finally {
      await gatewayStop(fake);
      await h.cleanup();
    }
  });
});

async function gatewayStop(fake: FakeTelegram): Promise<void> {
  await fake.stop();
}

describe("serve boot", () => {
  test("starts with gateways off, prints the ready line, and stops cleanly", async () => {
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
          "enabled = false",
        ].join("\n"),
      );
      await writeFileAt(path.join(tmp.dir, "secrets.toml"), "", 0o600);
      const lines: string[] = [];
      const handle = await startServe({
        env: { DIRNESS_HOME: tmp.dir },
        out: (line) => lines.push(line),
        modelLimits: { contextWindow: 128000, maxOutputTokens: 4096 },
      });
      expect(handle.readyLine).toContain(`dirness ${VERSION} ready`);
      expect(handle.readyLine).toContain("telegram=off");
      expect(handle.readyLine).toContain("web=off");
      expect(handle.readyLine).toContain("skills=0");
      expect(handle.readyLine).toContain("extensions=0");
      expect(handle.readyLine).toContain("jobs=0");
      expect(lines).toEqual([handle.readyLine]);
      await handle.stop();
    } finally {
      await tmp.cleanup();
    }
  });

  test("startServe wires Telegram /restart to onRestartRequested after replying", async () => {
    const tmp = await makeTempDir();
    const fake = new FakeTelegram();
    await fake.start();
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
          "enabled = true",
          'token = "telegram_bot"',
          "allow_users = [42]",
          "[web]",
          "enabled = false",
        ].join("\n"),
      );
      await writeFileAt(
        path.join(tmp.dir, "secrets.toml"),
        `telegram_bot = "${fake.token}"\n`,
        0o600,
      );
      let restarts = 0;
      const lines: string[] = [];
      const handle = await startServe({
        env: { DIRNESS_HOME: tmp.dir },
        out: (line) => lines.push(line),
        telegramBaseUrl: fake.url,
        modelLimits: { contextWindow: 128000, maxOutputTokens: 4096 },
        onRestartRequested: () => {
          restarts += 1;
        },
      });
      fake.push(messageUpdate(1, 42, 1001, "/restart"));
      await waitFor(() => restarts === 1, "serve restart callback");
      expect(fake.sent.some((message) => message.text === "restarting dirness service…")).toBe(true);
      await handle.stop();
    } finally {
      await gatewayStop(fake);
      await tmp.cleanup();
    }
  });

  test("serve refuses to boot when an enabled gateway secret is missing (exit 2)", async () => {
    const tmp = await makeTempDir();
    try {
      await writeConfig(tmp.dir, "[telegram]\nenabled = true\n[web]\nenabled = false\n");
      const errors: string[] = [];
      const { runCli } = await import("../src/main.ts");
      const code = await runCli(["serve"], {
        env: { DIRNESS_HOME: tmp.dir },
        out: () => undefined,
        err: (line) => errors.push(line),
      });
      expect(code).toBe(2);
      expect(errors.join("\n")).toContain('missing secret "telegram_bot"');
    } finally {
      await tmp.cleanup();
    }
  });
});
