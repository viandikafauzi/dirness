import type { Config } from "../config/types.ts";
import type { TurnResult, TurnRunner } from "../loop/run-turn.ts";
import type { TurnEventSink } from "../loop/events.ts";
import type { Logger } from "../platform/log.ts";
import type { Db } from "../platform/sqlite.ts";
import { getSession, resolveBinding } from "../sessions/store.ts";
import type { SessionSource } from "../types.ts";

export class QueueFullError extends Error {
  constructor(message = "queue full, wait a moment") {
    super(message);
    this.name = "QueueFullError";
  }
}

export interface TurnRequest {
  bindingKey: string;
  source: SessionSource;
  text: string;
  emit?: TurnEventSink;
  forceReview?: boolean;
  /** Use this existing session instead of resolving the binding (cron, web picker). */
  sessionId?: string;
  /** Approval/delivery chat key; undefined defaults to bindingKey, null means no chat. */
  chatKey?: string | null;
}

interface QueueEntry {
  request: TurnRequest;
  sessionId: string;
  resolve: (result: TurnResult) => void;
  reject: (error: unknown) => void;
}

export interface TurnServiceOptions {
  runner: TurnRunner;
  db: Db;
  config: Config;
  logger: Logger;
  maxQueue?: number;
}

/**
 * One active turn in the whole process and one FIFO queue (SPEC 6.3).
 * Bindings resolve when a message arrives, so /new affects only later messages
 * and queued messages keep the session resolved when they arrived (D29).
 */
export class TurnService {
  private readonly runner: TurnRunner;
  private readonly db: Db;
  private readonly config: Config;
  private readonly logger: Logger;
  private readonly maxQueue: number;
  private active: { controller: AbortController; bindingKey: string; sessionId: string; promise: Promise<TurnResult> } | null =
    null;
  private readonly queue: QueueEntry[] = [];

  constructor(options: TurnServiceOptions) {
    this.runner = options.runner;
    this.db = options.db;
    this.config = options.config;
    this.logger = options.logger;
    this.maxQueue = options.maxQueue ?? 10;
  }

  submit(request: TurnRequest): Promise<TurnResult> {
    let sessionId = request.sessionId;
    if (sessionId !== undefined) {
      if (getSession(this.db, sessionId) === undefined) {
        return Promise.reject(new Error(`session not found: ${sessionId}`));
      }
    } else {
      const resolved = resolveBinding(this.db, request.bindingKey, request.source, {
        model: this.config.agent.model,
        provider: this.config.agent.provider,
      });
      sessionId = resolved.session.id;
    }
    if (this.active === null) return this.start(request, sessionId);
    if (this.queue.length >= this.maxQueue) {
      return Promise.reject(new QueueFullError());
    }
    return new Promise<TurnResult>((resolve, reject) => {
      this.queue.push({ request, sessionId, resolve, reject });
    });
  }

  private start(request: TurnRequest, sessionId: string): Promise<TurnResult> {
    const controller = new AbortController();
    const chatKey =
      request.chatKey === null ? undefined : (request.chatKey ?? request.bindingKey);
    const promise = (async () => {
      try {
        return await this.runner.run({
          sessionId,
          text: request.text,
          signal: controller.signal,
          forceReview: request.forceReview === true,
          ...(request.emit === undefined ? {} : { emit: request.emit }),
          ...(chatKey === undefined ? {} : { chatKey }),
        });
      } finally {
        if (this.active !== null && this.active.controller === controller) {
          this.active = null;
          this.pump();
        }
      }
    })();
    this.active = { controller, bindingKey: request.bindingKey, sessionId, promise };
    return promise;
  }

  private pump(): void {
    if (this.active !== null) return;
    const next = this.queue.shift();
    if (next === undefined) return;
    this.start(next.request, next.sessionId).then(next.resolve, next.reject);
  }

  /** Abort the active turn only when it belongs to this chat binding (/stop). */
  stopActiveTurn(bindingKey: string): boolean {
    if (this.active === null || this.active.bindingKey !== bindingKey) return false;
    if (this.active.controller.signal.aborted) return false;
    this.active.controller.abort();
    return true;
  }

  isActive(): boolean {
    return this.active !== null;
  }

  activeSessionId(): string | undefined {
    return this.active?.sessionId;
  }

  activeBindingKey(): string | undefined {
    return this.active?.bindingKey;
  }

  isActiveSession(sessionId: string): boolean {
    return this.active?.sessionId === sessionId;
  }

  queueLength(): number {
    return this.queue.length;
  }

  /** Shutdown: abort the active turn (storing partial output) and reject queued turns. */
  async shutdown(timeoutMs = 4000): Promise<void> {
    const active = this.active;
    if (active !== null && !active.controller.signal.aborted) active.controller.abort();
    const queued = this.queue.splice(0);
    for (const entry of queued) entry.reject(new Error("shutting down"));
    if (active !== null) {
      await Promise.race([
        active.promise.catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
      ]);
    }
    this.active = null;
    this.logger.debug("turn_service_stopped");
  }
}
