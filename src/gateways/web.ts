import type { HomePaths } from "../config/home.ts";
import type { Config } from "../config/types.ts";
import type { TurnEvent, TurnEventSink } from "../loop/events.ts";
import type { TurnRunner } from "../loop/run-turn.ts";
import { formatDateKey, startOfZonedDay } from "../platform/clock.ts";
import { joinPath, removePath, walkFiles } from "../platform/fs.ts";
import { startHttpServer, STATIC_ASSETS, type HttpServer } from "../platform/http.ts";
import type { Logger } from "../platform/log.ts";
import type { Db } from "../platform/sqlite.ts";
import { deleteSession, getActiveBranch, getBinding, getSession, listSessions, deleteBinding, createSession, setBinding } from "../sessions/store.ts";
import { VERSION } from "../version.ts";
import type { ApprovalDecision, SessionEntry, StoredMessage } from "../types.ts";
import type { PendingApproval } from "../tools/approvals.ts";
import { QueueFullError, type TurnService } from "./turn-service.ts";

export interface WebGatewayOptions {
  token: string;
  db: Db;
  config: Config;
  logger: Logger;
  service: TurnService;
  runner: TurnRunner;
  paths: HomePaths;
  hostname?: string;
  port?: number;
  now?: () => number;
  /** Whether --yolo is active for this serve process (shown in /api/status). */
  yolo?: boolean;
  /** Live YOLO lookup (takes precedence over the static yolo flag). */
  yoloEnabled?: () => boolean;
}

interface StreamRecord {
  write: (event: TurnEvent | Record<string, unknown>) => void;
  finish: () => void;
  currentTurnId?: string;
  sessionId?: string;
  closed: boolean;
}

type UsageRange = "day" | "week" | "month" | "all";
const USAGE_RANGES: readonly UsageRange[] = ["day", "week", "month", "all"];

interface UsageBucket {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  turns: Set<string>;
}

interface UsageRow {
  turn_id: string;
  provider: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
}

function emptyBucket(): UsageBucket {
  return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, turns: new Set() };
}

function addToBucket(bucket: UsageBucket, row: UsageRow): void {
  bucket.inputTokens += row.input_tokens;
  bucket.outputTokens += row.output_tokens;
  bucket.cacheReadTokens += row.cache_read_tokens;
  bucket.cacheWriteTokens += row.cache_write_tokens;
  bucket.turns.add(row.turn_id);
}

function bucketOut(bucket: UsageBucket): {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  turns: number;
} {
  return {
    inputTokens: bucket.inputTokens,
    outputTokens: bucket.outputTokens,
    cacheReadTokens: bucket.cacheReadTokens,
    cacheWriteTokens: bucket.cacheWriteTokens,
    turns: bucket.turns.size,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

async function readJson(request: Request): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false }> {
  try {
    const parsed: unknown = await request.json();
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return { ok: false };
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false };
  }
}

/**
 * Web gateway: loopback HTTP server with static five-view app and bearer-auth
 * JSON API + NDJSON turn stream (SPEC 5.2).
 */
export class WebGateway {
  private readonly token: string;
  private readonly db: Db;
  private readonly config: Config;
  private readonly logger: Logger;
  private readonly service: TurnService;
  private readonly runner: TurnRunner;
  private readonly paths: HomePaths;
  private readonly hostname: string;
  private readonly requestedPort: number;
  private readonly now: () => number;
  private readonly yoloEnabled: () => boolean;
  private server: HttpServer | null = null;
  private readonly activeStreams = new Set<StreamRecord>();
  private readonly pendingApprovals = new Map<string, { resolve: (decision: ApprovalDecision) => void }>();
  port = 0;

  constructor(options: WebGatewayOptions) {
    this.token = options.token;
    this.db = options.db;
    this.config = options.config;
    this.logger = options.logger;
    this.service = options.service;
    this.runner = options.runner;
    this.paths = options.paths;
    this.hostname = options.hostname ?? options.config.web.bind;
    this.requestedPort = options.port ?? options.config.web.port;
    this.now = options.now ?? (() => Date.now());
    this.yoloEnabled = options.yoloEnabled ?? (() => options.yolo === true);
  }

  start(): number {
    if (this.server !== null) return this.port;
    this.server = startHttpServer({
      hostname: this.hostname,
      port: this.requestedPort,
      fetch: (request) => this.handle(request),
    });
    this.port = this.server.port;
    this.logger.info("web_listening", { host: this.hostname, port: this.port });
    return this.port;
  }

  stop(): void {
    for (const record of [...this.activeStreams]) record.finish();
    for (const pending of this.pendingApprovals.values()) pending.resolve("deny");
    this.pendingApprovals.clear();
    this.server?.stop();
    this.server = null;
  }

  private authorized(request: Request): boolean {
    const header = request.headers.get("authorization") ?? "";
    return this.token !== "" && header === `Bearer ${this.token}`;
  }

  private async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    if (method === "GET" && Object.prototype.hasOwnProperty.call(STATIC_ASSETS, path)) {
      const asset = STATIC_ASSETS[path]!;
      return new Response(asset.content, { headers: { "content-type": asset.contentType } });
    }
    if (!path.startsWith("/api/")) return new Response("not found", { status: 404 });
    if (!this.authorized(request)) return jsonResponse({ error: "unauthorized" }, 401);

    try {
      if (method === "POST" && path === "/api/chat") return await this.handleChat(request);
      const approvalMatch = /^\/api\/approvals\/([^/]+)$/.exec(path);
      if (method === "POST" && approvalMatch !== null) {
        return await this.handleApprovalDecision(request, decodeURIComponent(approvalMatch[1] as string));
      }
      if (method === "POST" && path === "/api/sessions/new") return this.handleNewSession();
      if (method === "GET" && path === "/api/status") return this.handleStatus(url.searchParams.get("session") ?? undefined);
      if (method === "GET" && path === "/api/sessions") return this.handleSessionsList();
      const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(path);
      if (sessionMatch !== null) {
        const id = decodeURIComponent(sessionMatch[1] as string);
        if (method === "GET") return this.handleSessionDetail(id);
        if (method === "DELETE") return await this.handleDeleteSession(id);
      }
      if (method === "GET" && path === "/api/skills") return this.handleSkillsList();
      const skillMatch = /^\/api\/skills\/([^/]+)$/.exec(path);
      if (method === "GET" && skillMatch !== null) {
        return await this.handleSkillDetail(decodeURIComponent(skillMatch[1] as string));
      }
      if (method === "GET" && path === "/api/memory") return this.handleMemory();
      if (method === "GET" && path === "/api/usage") {
        return this.handleUsage(url.searchParams.get("range") ?? "day");
      }
      return jsonResponse({ error: "not found" }, 404);
    } catch (error) {
      this.logger.warn("web_request_failed", { path, error: errorMessage(error) });
      return jsonResponse({ error: errorMessage(error) }, 500);
    }
  }

  // ------------------------------------------------------------------ chat

  private async handleChat(request: Request): Promise<Response> {
    const parsed = await readJson(request);
    if (!parsed.ok) return jsonResponse({ error: "body must be a JSON object" }, 400);
    const body = parsed.value;
    if (typeof body.text !== "string" || body.text.trim() === "") {
      return jsonResponse({ error: "text is required" }, 400);
    }
    let sessionId: string | undefined;
    if (body.sessionId !== undefined) {
      if (typeof body.sessionId !== "string" || body.sessionId === "") {
        return jsonResponse({ error: "sessionId must be a string" }, 400);
      }
      if (getSession(this.db, body.sessionId) === undefined) {
        return jsonResponse({ error: "session not found" }, 404);
      }
      sessionId = body.sessionId;
    }
    const text = body.text;
    const gateway = this;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        let localClosed = false;
        const record: StreamRecord = {
          closed: false,
          ...(sessionId === undefined ? {} : { sessionId }),
          write: (event) => {
            if (localClosed) return;
            try {
              controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
            } catch {
              localClosed = true;
            }
          },
          finish: () => {
            if (localClosed) return;
            localClosed = true;
            record.closed = true;
            gateway.activeStreams.delete(record);
            try {
              controller.close();
            } catch {
              // already closed
            }
          },
        };
        gateway.activeStreams.add(record);
        const emit: TurnEventSink = (event) => {
          if (event.type === "turn_start") {
            record.currentTurnId = event.turnId;
            record.sessionId = event.sessionId;
          }
          record.write(event);
          if (event.type === "turn_end") record.finish();
        };
        let promise: Promise<unknown>;
        try {
          promise = gateway.service.submit({
            bindingKey: "web:main",
            source: "web",
            text,
            chatKey: "web:main",
            emit,
            ...(sessionId === undefined ? {} : { sessionId }),
          });
        } catch (error) {
          record.write({ type: "error", message: errorMessage(error) });
          record.finish();
          return;
        }
        promise.then(
          () => record.finish(),
          (error) => {
            const message = error instanceof QueueFullError ? error.message : errorMessage(error);
            record.write({ type: "error", message });
            record.finish();
          },
        );
      },
      cancel() {
        gateway.service.stopActiveTurn("web:main");
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-cache" },
    });
  }

  private async handleApprovalDecision(request: Request, id: string): Promise<Response> {
    const parsed = await readJson(request);
    if (!parsed.ok) return jsonResponse({ error: "body must be a JSON object" }, 400);
    const decision = parsed.value.decision;
    if (decision !== "allow_once" && decision !== "always" && decision !== "deny") {
      return jsonResponse({ error: "decision must be allow_once, always, or deny" }, 400);
    }
    const pending = this.pendingApprovals.get(id);
    if (pending === undefined) return jsonResponse({ error: "approval not found" }, 404);
    this.pendingApprovals.delete(id);
    pending.resolve(decision);
    return jsonResponse({ ok: true });
  }

  /** GatewayRouter approval handler: emits approval_request on the active web stream. */
  handleApproval(request: PendingApproval, signal: AbortSignal): Promise<ApprovalDecision> {
    return new Promise<ApprovalDecision>((resolve) => {
      const record = [...this.activeStreams].find(
        (candidate) => !candidate.closed && candidate.currentTurnId === request.turnId,
      );
      if (record === undefined) {
        this.logger.warn("web_approval_no_stream", { tool: request.tool, session: request.sessionId });
        resolve("deny");
        return;
      }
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
        finish("deny");
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      this.pendingApprovals.set(request.id, { resolve: finish });
      record.write({
        type: "approval_request",
        approvalId: request.id,
        tool: request.tool,
        args: request.args,
        ...(request.label === undefined ? {} : { label: request.label }),
        ...(request.queued === undefined ? {} : { queued: request.queued }),
        ...(request.scope === undefined ? {} : { scope: request.scope }),
      });
    });
  }

  /** Cron/job delivery fallback: web has no push channel when no chat stream is open. */
  deliverToChat(chatKey: string, text: string): void {
    void text;
    this.logger.warn("web_deliver_no_stream", { chat: chatKey });
  }

  // -------------------------------------------------------------- sessions

  /** TUI-header-equivalent data: model, thinking, workspace, session, context budget, yolo. */
  private handleStatus(sessionParam: string | undefined): Response {
    const bindingSessionId = getBinding(this.db, "web:main");
    const requested = sessionParam !== undefined && sessionParam.trim() !== "" ? sessionParam.trim() : undefined;
    const sessionId = requested ?? bindingSessionId;
    const context = (sessionId === undefined ? null : this.runner.contextUsage(sessionId)) ?? this.runner.baseContextUsage();
    return jsonResponse({
      version: VERSION,
      provider: this.config.agent.provider,
      model: this.config.agent.model,
      thinking: this.config.agent.thinking,
      workspace: this.paths.workspaceDir,
      contextWindow: context.contextWindow,
      budgetTokens: context.budgetTokens,
      context,
      sessionId: sessionId ?? null,
      bindingSessionId: bindingSessionId ?? null,
      yolo: this.yoloEnabled(),
    });
  }

  private serializeSession(row: {
    id: string;
    title: string | null;
    kind: string;
    source: string;
    createdAt: number;
  }): Record<string, unknown> {
    const full = getSession(this.db, row.id);
    return {
      id: row.id,
      title: row.title,
      kind: row.kind,
      source: row.source,
      parentSessionId: full?.parentSessionId ?? null,
      createdAt: row.createdAt,
      model: full?.model ?? null,
      provider: full?.provider ?? null,
    };
  }

  private handleSessionsList(): Response {
    const rows = listSessions(this.db);
    const messageCounts = new Map<string, number>();
    const countRows = this.db
      .query("SELECT session_id, count(*) AS n FROM entries WHERE type = 'message' GROUP BY session_id")
      .all() as Array<{ session_id: string; n: number }>;
    for (const row of countRows) messageCounts.set(row.session_id, row.n);
    return jsonResponse({
      sessions: rows.map((row) => ({
        id: row.id,
        title: row.title,
        kind: row.kind,
        source: row.source,
        parentSessionId: getSession(this.db, row.id)?.parentSessionId ?? null,
        messageCount: messageCounts.get(row.id) ?? 0,
        entryCount: row.entryCount,
        bytes: row.bytes,
        lastActivity: row.lastActivity,
        createdAt: row.createdAt,
        bindings: row.bindings,
      })),
    });
  }

  private handleSessionDetail(id: string): Response {
    const session = getSession(this.db, id);
    if (session === undefined) return jsonResponse({ error: "session not found" }, 404);
    const branch = getActiveBranch(this.db, id);
    const messages = branch.entries.map((entry: SessionEntry) => ({
      entryId: entry.id,
      seq: entry.seq,
      ...(entry.data as StoredMessage),
    }));
    const usageRows = this.db
      .query(
        "SELECT turn_id, provider, model, SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens, " +
          "SUM(cache_read_tokens) AS cache_read_tokens, SUM(cache_write_tokens) AS cache_write_tokens, MIN(created_at) AS started_at " +
          "FROM usage WHERE session_id = ? GROUP BY turn_id, provider, model ORDER BY started_at ASC, turn_id ASC",
      )
      .all(id) as Array<UsageRow & { started_at: number }>;
    return jsonResponse({
      session: this.serializeSession({
        id: session.id,
        title: session.title,
        kind: session.kind,
        source: session.source,
        createdAt: session.createdAt,
      }),
      compaction: branch.compaction === null ? null : branch.compaction.data,
      messages,
      usage: usageRows.map((row) => ({
        turnId: row.turn_id,
        provider: row.provider,
        model: row.model,
        inputTokens: row.input_tokens,
        outputTokens: row.output_tokens,
        cacheReadTokens: row.cache_read_tokens,
        cacheWriteTokens: row.cache_write_tokens,
        startedAt: row.started_at,
      })),
    });
  }

  private handleNewSession(): Response {
    deleteBinding(this.db, "web:main");
    const session = createSession(this.db, {
      source: "web",
      model: this.config.agent.model,
      provider: this.config.agent.provider,
    });
    setBinding(this.db, "web:main", session.id);
    return jsonResponse({ sessionId: session.id, id: session.id });
  }

  private async handleDeleteSession(id: string): Promise<Response> {
    if (!deleteSession(this.db, id)) return jsonResponse({ error: "session not found" }, 404);
    try {
      await removePath(joinPath(this.paths.toolOutputDir, id));
    } catch {
      // best effort: the row is already gone
    }
    return jsonResponse({ ok: true });
  }

  // ---------------------------------------------------------------- skills

  private handleSkillsList(): Response {
    const usageRows = this.db
      .query("SELECT name, use_count, patch_count, last_used_at FROM skill_usage")
      .all() as Array<{ name: string; use_count: number; patch_count: number; last_used_at: number | null }>;
    const usage = new Map(usageRows.map((row) => [row.name, row]));
    return jsonResponse({
      skills: this.runner.skills.list().map((skill) => {
        const row = usage.get(skill.name);
        return {
          name: skill.name,
          description: skill.description,
          path: skill.path,
          createdBy: skill.createdBy,
          pinned: skill.pinned,
          useCount: row?.use_count ?? 0,
          patchCount: row?.patch_count ?? 0,
          lastUsedAt: row?.last_used_at ?? null,
        };
      }),
    });
  }

  private async handleSkillDetail(name: string): Promise<Response> {
    const doc = await this.runner.skills.read(name);
    if (doc === undefined) return jsonResponse({ error: "skill not found" }, 404);
    const files = (await walkFiles(doc.meta.dir)).filter((file) => file !== "SKILL.md");
    return jsonResponse({
      name: doc.meta.name,
      description: doc.meta.description,
      body: doc.body,
      files,
    });
  }

  // ---------------------------------------------------------------- memory

  private handleMemory(): Response {
    const snapshot = this.runner.memory.snapshot();
    return jsonResponse({
      memory: {
        file: "MEMORY.md",
        content: snapshot.memory,
        size: snapshot.memory.length,
        cap: this.config.memory.max_chars_memory,
      },
      user: {
        file: "USER.md",
        content: snapshot.user,
        size: snapshot.user.length,
        cap: this.config.memory.max_chars_user,
      },
    });
  }

  // ----------------------------------------------------------------- usage

  private handleUsage(range: string): Response {
    if (!(USAGE_RANGES as readonly string[]).includes(range)) {
      return jsonResponse({ error: "range must be day, week, month, or all" }, 400);
    }
    const selected = range as UsageRange;
    const timezone = this.config.agent.timezone;
    const now = this.now();
    let from: number | null = null;
    if (selected === "day") from = startOfZonedDay(now, timezone, 0);
    else if (selected === "week") from = startOfZonedDay(now, timezone, 6);
    else if (selected === "month") from = startOfZonedDay(now, timezone, 29);
    const rows = this.db
      .query(
        "SELECT turn_id, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, created_at " +
          "FROM usage WHERE created_at >= ? ORDER BY created_at ASC, id ASC",
      )
      .all(from ?? 0) as Array<UsageRow & { created_at: number }>;

    const totals = emptyBucket();
    const byDay = new Map<string, UsageBucket>();
    const byModel = new Map<string, { provider: string; model: string; bucket: UsageBucket }>();
    const byDayModel = new Map<string, { day: string; provider: string; model: string; bucket: UsageBucket }>();
    for (const row of rows) {
      addToBucket(totals, row);
      const day = formatDateKey(row.created_at, timezone);
      let dayBucket = byDay.get(day);
      if (dayBucket === undefined) {
        dayBucket = emptyBucket();
        byDay.set(day, dayBucket);
      }
      addToBucket(dayBucket, row);
      const modelKey = `${row.provider}\u0000${row.model}`;
      let modelEntry = byModel.get(modelKey);
      if (modelEntry === undefined) {
        modelEntry = { provider: row.provider, model: row.model, bucket: emptyBucket() };
        byModel.set(modelKey, modelEntry);
      }
      addToBucket(modelEntry.bucket, row);
      const dayModelKey = `${day}\u0000${modelKey}`;
      let dayModelEntry = byDayModel.get(dayModelKey);
      if (dayModelEntry === undefined) {
        dayModelEntry = { day, provider: row.provider, model: row.model, bucket: emptyBucket() };
        byDayModel.set(dayModelKey, dayModelEntry);
      }
      addToBucket(dayModelEntry.bucket, row);
    }

    return jsonResponse({
      range: selected,
      from,
      totals: bucketOut(totals),
      byDay: [...byDay.entries()]
        .sort((a, b) => (a[0] < b[0] ? -1 : 1))
        .map(([day, bucket]) => ({ day, ...bucketOut(bucket) })),
      byModel: [...byModel.values()]
        .sort((a, b) =>
          a.provider === b.provider ? (a.model < b.model ? -1 : 1) : a.provider < b.provider ? -1 : 1,
        )
        .map((entry) => ({ provider: entry.provider, model: entry.model, ...bucketOut(entry.bucket) })),
      byDayModel: [...byDayModel.values()]
        .sort((a, b) => (a.day === b.day ? (a.model < b.model ? -1 : 1) : a.day < b.day ? -1 : 1))
        .map((entry) => ({ day: entry.day, provider: entry.provider, model: entry.model, ...bucketOut(entry.bucket) })),
    });
  }
}
