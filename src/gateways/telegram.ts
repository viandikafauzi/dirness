import type { Config } from "../config/types.ts";
import type { TurnRunner, TurnResult } from "../loop/run-turn.ts";
import type { Logger } from "../platform/log.ts";
import type { Db } from "../platform/sqlite.ts";
import { sleep, startInterval, type CancelTimer } from "../platform/timers.ts";
import { executeSlashCommand, parseSlashInput, type CommandContext } from "./commands.ts";
import { QueueFullError, type TurnService } from "./turn-service.ts";
import type { PendingApproval } from "../tools/approvals.ts";
import type { ApprovalDecision } from "../types.ts";
import type { TurnEventSink } from "../loop/events.ts";

export interface TelegramUser {
  id: number;
}

export interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: { id: number; type: string };
  text?: string;
}

export interface TelegramCallbackQuery {
  id: string;
  from?: TelegramUser;
  data?: string;
  message?: { chat: { id: number } };
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface TelegramGatewayOptions {
  token: string;
  allowUsers: number[];
  baseUrl?: string;
  db: Db;
  config: Config;
  logger: Logger;
  service: TurnService;
  runner: TurnRunner;
  pollTimeoutSeconds?: number;
  typingIntervalMs?: number;
  pollErrorDelayMs?: number;
  fetchImpl?: typeof fetch;
}

interface PendingApprovalEntry {
  chatId: number;
  expiresAt: number;
  resolve: (decision: ApprovalDecision) => void;
}

interface TelegramResponse {
  ok?: boolean;
  result?: unknown;
  description?: string;
}

const META_OFFSET_KEY = "telegram_offset";
export const TELEGRAM_CHUNK_LIMIT = 4000;

/**
 * Split plain text into chunks of at most `limit` chars, preferring newline
 * boundaries. Joining the chunks reconstructs the input exactly.
 */
export function splitTelegramMessage(text: string, limit = TELEGRAM_CHUNK_LIMIT): string[] {
  if (text.length <= limit) return text === "" ? [] : [text];
  const chunks: string[] = [];
  let current = "";
  const flush = (): void => {
    if (current !== "") {
      chunks.push(current);
      current = "";
    }
  };
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as string;
    const piece = i < lines.length - 1 ? `${line}\n` : line;
    if (piece.length > limit) {
      flush();
      let rest = piece;
      while (rest.length > limit) {
        chunks.push(rest.slice(0, limit));
        rest = rest.slice(limit);
      }
      current = rest;
      continue;
    }
    if (current.length + piece.length > limit) flush();
    current += piece;
  }
  flush();
  return chunks;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Telegram bot gateway: long polling getUpdates only, private chats from
 * allow_users only, plain-text chunked replies, typing action every 4 s while
 * a turn runs, inline approval buttons, and the shared slash commands.
 */
export class TelegramGateway {
  private readonly token: string;
  private readonly allowUsers: Set<number>;
  private readonly baseUrl: string;
  private readonly db: Db;
  private readonly config: Config;
  private readonly logger: Logger;
  private readonly service: TurnService;
  private readonly runner: TurnRunner;
  private readonly pollTimeoutSeconds: number;
  private readonly typingIntervalMs: number;
  private readonly pollErrorDelayMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly pendingApprovals = new Map<string, PendingApprovalEntry>();
  private readonly typing = new Map<number, CancelTimer>();
  private offset = 0;
  private stopped = false;
  private pollController: AbortController | null = null;
  private pollTask: Promise<void> | null = null;

  constructor(options: TelegramGatewayOptions) {
    this.token = options.token;
    this.allowUsers = new Set(options.allowUsers);
    this.baseUrl = (options.baseUrl ?? "https://api.telegram.org").replace(/\/$/, "");
    this.db = options.db;
    this.config = options.config;
    this.logger = options.logger;
    this.service = options.service;
    this.runner = options.runner;
    this.pollTimeoutSeconds = options.pollTimeoutSeconds ?? 25;
    this.typingIntervalMs = options.typingIntervalMs ?? 4000;
    this.pollErrorDelayMs = options.pollErrorDelayMs ?? 1000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    const stored = this.db.query("SELECT value FROM meta WHERE key = ?").get(META_OFFSET_KEY) as {
      value: string;
    } | null;
    if (stored !== null) {
      const parsed = Number(stored.value);
      if (Number.isInteger(parsed) && parsed >= 0) this.offset = parsed;
    }
  }

  start(): void {
    if (this.pollTask !== null) return;
    this.stopped = false;
    this.pollController = new AbortController();
    this.pollTask = this.pollLoop();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.pollController?.abort();
    for (const cancel of this.typing.values()) cancel();
    this.typing.clear();
    for (const entry of this.pendingApprovals.values()) entry.resolve("deny");
    this.pendingApprovals.clear();
    if (this.pollTask !== null) {
      await this.pollTask.catch(() => undefined);
      this.pollTask = null;
    }
  }

  private sanitize(message: string): string {
    return message.split(this.token).join("[redacted]");
  }

  private saveOffset(next: number): void {
    this.offset = next;
    this.db
      .query("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(META_OFFSET_KEY, String(next));
  }

  private async call(method: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
    const response = await this.fetchImpl(`${this.baseUrl}/bot${this.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      ...(signal === undefined ? {} : { signal }),
    });
    let payload: TelegramResponse = {};
    try {
      payload = (await response.json()) as TelegramResponse;
    } catch {
      payload = {};
    }
    if (!response.ok || payload.ok === false) {
      const detail = typeof payload.description === "string" ? `: ${payload.description}` : "";
      throw new Error(`telegram ${method} failed (HTTP ${response.status})${detail}`);
    }
    return payload.result;
  }

  private async pollLoop(): Promise<void> {
    while (!this.stopped) {
      let updates: TelegramUpdate[] = [];
      try {
        const result = await this.call(
          "getUpdates",
          { offset: this.offset, timeout: this.pollTimeoutSeconds, allowed_updates: ["message", "callback_query"] },
          this.pollController?.signal,
        );
        if (Array.isArray(result)) updates = result as TelegramUpdate[];
      } catch (error) {
        if (this.stopped) break;
        this.logger.warn("telegram_poll_error", { error: this.sanitize(errorMessage(error)) });
        await sleep(this.pollErrorDelayMs, this.pollController?.signal);
        continue;
      }
      for (const update of updates) {
        if (this.stopped) break;
        try {
          await this.handleUpdate(update);
        } catch (error) {
          this.logger.warn("telegram_update_failed", { error: this.sanitize(errorMessage(error)) });
        }
        if (typeof update.update_id === "number") {
          this.saveOffset(Math.max(this.offset, update.update_id + 1));
        }
      }
    }
  }

  private async handleUpdate(update: TelegramUpdate): Promise<void> {
    if (update.callback_query !== undefined) {
      await this.handleCallbackQuery(update.callback_query);
      return;
    }
    const message = update.message;
    if (message === undefined) return;
    if (message.chat.type !== "private") return;
    if (message.from === undefined || !this.allowUsers.has(message.from.id)) return;
    const text = message.text;
    if (text === undefined || text.trim() === "") return;
    const chatId = message.chat.id;
    const bindingKey = `tg:${chatId}`;
    if (text.trimStart().startsWith("/")) {
      await this.handleCommand(text.trim(), chatId, bindingKey);
      return;
    }
    this.startTurn({ bindingKey, source: "telegram", text, chatId });
  }

  private async handleCommand(text: string, chatId: number, bindingKey: string): Promise<void> {
    const parsed = parseSlashInput(text);
    const baseName = parsed.name.split("@")[0] ?? "";
    const args = parsed.args;
    const line = args === "" ? baseName : `${baseName} ${args}`;

    if (baseName === "/approve" || baseName === "/deny") {
      const pending = [...this.pendingApprovals.entries()].find(([, entry]) => entry.chatId === chatId);
      if (pending === undefined) {
        await this.sendReply(chatId, "no pending approval");
        return;
      }
      const [id, entry] = pending;
      if (Date.now() > entry.expiresAt) {
        this.pendingApprovals.delete(id);
        entry.resolve("deny");
        await this.sendReply(chatId, "no pending approval");
        return;
      }
      const decision: ApprovalDecision = baseName === "/approve" ? "allow_once" : "deny";
      this.pendingApprovals.delete(id);
      entry.resolve(decision);
      await this.sendReply(chatId, decision === "allow_once" ? "approved" : "denied");
      return;
    }

    const bound = this.db.query("SELECT session_id FROM bindings WHERE key = ?").get(bindingKey) as {
      session_id: string;
    } | null;
    const ctx: CommandContext = {
      db: this.db,
      config: this.config,
      bindingKey,
      ...(bound === null ? {} : { sessionId: bound.session_id }),
      skills: this.runner.skills,
      stopActiveTurn: () => this.service.stopActiveTurn(bindingKey),
      compactNow: async (sessionId) => this.runner.compactNow(sessionId, new AbortController().signal),
      extensionCommands: this.runner.extensionCommands,
      turnActiveFor: (sessionId) => this.service.isActiveSession(sessionId),
      turnInfo: () => ({ active: this.service.isActive(), queueLength: this.service.queueLength() }),
      endSession: async (sessionId) => this.runner.emitSessionEnd(sessionId),
    };
    const result = await executeSlashCommand(line, ctx);
    if (result.output.length > 0) await this.sendReply(chatId, result.output.join("\n"));
    if (result.run !== undefined) {
      this.startTurn({
        bindingKey,
        source: "telegram",
        text: result.run.text,
        chatId,
        forceReview: result.run.learn === true,
      });
    }
  }

  private startTyping(chatId: number): void {
    if (this.typing.has(chatId)) return;
    void this.sendChatAction(chatId, "typing");
    const cancel = startInterval(() => {
      void this.sendChatAction(chatId, "typing");
    }, this.typingIntervalMs);
    this.typing.set(chatId, cancel);
  }

  private stopTyping(chatId: number): void {
    const cancel = this.typing.get(chatId);
    if (cancel !== undefined) {
      cancel();
      this.typing.delete(chatId);
    }
  }

  private async sendChatAction(chatId: number, action: string): Promise<void> {
    if (this.stopped) return;
    try {
      await this.call("sendChatAction", { chat_id: chatId, action });
    } catch (error) {
      this.logger.warn("telegram_action_failed", { error: this.sanitize(errorMessage(error)) });
    }
  }

  private async sendReply(chatId: number, text: string): Promise<void> {
    for (const chunk of splitTelegramMessage(text, TELEGRAM_CHUNK_LIMIT)) {
      await this.call("sendMessage", { chat_id: chatId, text: chunk });
    }
  }

  private startTurn(input: {
    bindingKey: string;
    source: "telegram";
    text: string;
    chatId: number;
    forceReview?: boolean;
  }): void {
    const chatId = input.chatId;
    const emit: TurnEventSink = (event) => {
      if (event.type === "turn_start") this.startTyping(chatId);
      else if (event.type === "turn_end") this.stopTyping(chatId);
    };
    const promise = this.service.submit({
      bindingKey: input.bindingKey,
      source: input.source,
      text: input.text,
      emit,
      forceReview: input.forceReview === true,
    });
    promise
      .then(async (result) => {
        this.stopTyping(chatId);
        await this.deliverResult(chatId, result);
      })
      .catch(async (error) => {
        this.stopTyping(chatId);
        const message =
          error instanceof QueueFullError ? error.message : `error: ${this.sanitize(errorMessage(error))}`;
        try {
          await this.sendReply(chatId, message);
        } catch (sendError) {
          this.logger.warn("telegram_send_failed", { error: this.sanitize(errorMessage(sendError)) });
        }
      });
  }

  private async deliverResult(chatId: number, result: TurnResult): Promise<void> {
    let text = result.text;
    if (result.error !== undefined) {
      text = text !== "" ? `${text}\n\n[error: ${result.error}]` : `[error: ${result.error}]`;
    }
    try {
      if (text.trim() !== "") await this.sendReply(chatId, text);
    } catch (error) {
      this.logger.warn("telegram_send_failed", { error: this.sanitize(errorMessage(error)) });
    }
    // Combined review runs after the reply is delivered, without blocking it.
    void this.runner
      .reviewIfDue(result.sessionId, new AbortController().signal)
      .catch((error) => this.logger.warn("review_failed", { error: this.sanitize(errorMessage(error)) }));
  }

  private async sendApprovalMessage(request: PendingApproval, chatId: number): Promise<void> {
    const lines = ["[dirness] approval needed", `tool: ${request.tool}${request.label === undefined ? "" : ` (${request.label})`}`];
    if (request.queued !== undefined && request.queued > 0) lines.push(`queued: ${request.queued}`);
    if (typeof request.args.command === "string") lines.push(`command: ${request.args.command}`);
    else lines.push(`args: ${JSON.stringify(request.args)}`);
    lines.push("Allow once, Always allow, or Deny.");
    const replyMarkup = {
      inline_keyboard: [
        [
          { text: "Allow once", callback_data: `ap:${request.id}:allow_once` },
          { text: "Always allow", callback_data: `ap:${request.id}:always` },
          { text: "Deny", callback_data: `ap:${request.id}:deny` },
        ],
      ],
    };
    await this.call("sendMessage", {
      chat_id: chatId,
      text: lines.join("\n"),
      reply_markup: replyMarkup,
    });
  }

  async handleApproval(request: PendingApproval, signal: AbortSignal): Promise<ApprovalDecision> {
    const chatId = request.chatKey !== undefined && request.chatKey.startsWith("tg:")
      ? Number(request.chatKey.slice(3))
      : Number.NaN;
    if (!Number.isInteger(chatId)) {
      this.logger.warn("telegram_approval_bad_chat", { chat: request.chatKey ?? "" });
      return "deny";
    }
    return new Promise<ApprovalDecision>((resolve) => {
      let settled = false;
      const finish = (decision: ApprovalDecision): void => {
        if (settled) return;
        settled = true;
        this.pendingApprovals.delete(request.id);
        signal.removeEventListener("abort", onAbort);
        resolve(decision);
      };
      const onAbort = (): void => finish("deny");
      if (signal.aborted) {
        resolve("deny");
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      this.pendingApprovals.set(request.id, { chatId, expiresAt: request.expiresAt, resolve: finish });
      void this.sendApprovalMessage(request, chatId).catch((error) => {
        this.logger.warn("telegram_approval_send_failed", { error: this.sanitize(errorMessage(error)) });
        finish("deny");
      });
    });
  }

  private async handleCallbackQuery(query: TelegramCallbackQuery): Promise<void> {
    if (query.from === undefined || !this.allowUsers.has(query.from.id)) return;
    const data = query.data ?? "";
    const parts = data.split(":");
    if (parts.length === 3 && parts[0] === "ap") {
      const id = parts[1] as string;
      const decision = parts[2] as ApprovalDecision;
      if (decision !== "allow_once" && decision !== "always" && decision !== "deny") {
        await this.answerCallback(query.id, "invalid decision");
        return;
      }
      const entry = this.pendingApprovals.get(id);
      if (entry === undefined) {
        await this.answerCallback(query.id, "no pending approval");
        return;
      }
      this.pendingApprovals.delete(id);
      entry.resolve(decision);
      await this.answerCallback(query.id, decision === "deny" ? "denied" : "approved");
      return;
    }
    await this.answerCallback(query.id, "unknown action");
  }

  private async answerCallback(callbackQueryId: string, text: string): Promise<void> {
    try {
      await this.call("answerCallbackQuery", { callback_query_id: callbackQueryId, text });
    } catch (error) {
      this.logger.warn("telegram_callback_failed", { error: this.sanitize(errorMessage(error)) });
    }
  }

  /** Deliver text to a `tg:<chatId>` binding (cron jobs, other gateways). */
  async deliverToChat(chatKey: string, text: string): Promise<void> {
    if (!chatKey.startsWith("tg:")) return;
    const chatId = Number(chatKey.slice(3));
    if (!Number.isInteger(chatId)) return;
    await this.sendReply(chatId, text);
  }
}
