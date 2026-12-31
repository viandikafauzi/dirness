import { sha256Hex } from "../platform/hash.ts";
import { nowMs } from "../platform/clock.ts";
import { newId } from "../platform/random.ts";
import type { Db } from "../platform/sqlite.ts";
import type { ApprovalDecision } from "../types.ts";
import { stableJson } from "../util/stable-json.ts";

export interface PendingApproval {
  id: string;
  sessionId: string;
  turnId: string;
  tool: string;
  args: Record<string, unknown>;
  createdAt: number;
  expiresAt: number;
  /** "helper" for a delegate helper's approval. */
  label?: string;
  /** Originating chat binding key, for gateway routing. */
  chatKey?: string;
  /** Number of other approvals waiting behind this one. */
  queued?: number;
  /** Directory the approval applies to; an "always" decision grants the tool for this dir. */
  scope?: string;
}

export type ApprovalAsk = (request: PendingApproval, signal: AbortSignal) => Promise<ApprovalDecision>;

export interface ApprovalGateOptions {
  db: Db;
  timeoutMs: number;
  ask: ApprovalAsk;
  /** Skip every approval question (CLI --yolo). No rows or grants are written. */
  yolo?: boolean;
  clock?: () => number;
  newId?: (prefix?: string) => string;
}

export interface ApprovalRequestInput {
  sessionId: string;
  turnId: string;
  tool: string;
  args: Record<string, unknown>;
  /** Workspace directory the call runs in; "always" grants this tool for this dir. */
  scope?: string;
  /** Exact payload fallback used when no scope is given. */
  grantPayload?: string;
  label?: string;
  chatKey?: string;
}

interface WaitOutcome {
  decision: ApprovalDecision;
  status: "approved" | "denied" | "expired";
}

function grantKey(tool: string, payload: string): string {
  return `${tool}:${sha256Hex(payload).slice(0, 24)}`;
}

export class ApprovalGate {
  private readonly db: Db;
  private readonly timeoutMs: number;
  private readonly ask: ApprovalAsk;
  private yoloOn: boolean;
  private readonly clock: () => number;
  private readonly makeId: (prefix?: string) => string;
  /** Serializes delivery: one pending approval at a time. */
  private chain: Promise<void> = Promise.resolve();
  private waiting = 0;

  constructor(options: ApprovalGateOptions) {
    this.db = options.db;
    this.timeoutMs = options.timeoutMs;
    this.ask = options.ask;
    this.yoloOn = options.yolo === true;
    this.clock = options.clock ?? nowMs;
    this.makeId = options.newId ?? newId;
  }

  /** Current YOLO bypass state; toggled live by /yolo. */
  get yolo(): boolean {
    return this.yoloOn;
  }

  setYolo(enabled: boolean): void {
    this.yoloOn = enabled;
  }

  toggleYolo(): boolean {
    this.yoloOn = !this.yoloOn;
    return this.yoloOn;
  }

  private hasGrant(tool: string, payload: string): boolean {
    return this.db.query("SELECT key FROM grants WHERE tool = ? AND payload = ?").get(tool, payload) !== null;
  }

  async request(input: ApprovalRequestInput, signal: AbortSignal): Promise<ApprovalDecision> {
    if (this.yoloOn) return "allow_once";
    // "Always allow" is directory-scoped: the grant covers this tool in the
    // workspace directory, not one exact command string (D45).
    const payload = input.scope !== undefined ? input.scope : (input.grantPayload ?? stableJson(input.args));
    if (this.hasGrant(input.tool, payload)) return "always";

    this.waiting += 1;
    const previous = this.chain;
    let release!: () => void;
    this.chain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    this.waiting -= 1;
    try {
      // Re-check: an approval ahead of us in the queue may have stored a grant.
      if (this.hasGrant(input.tool, payload)) return "always";

      const id = this.makeId("ap");
      const createdAt = this.clock();
      const expiresAt = createdAt + this.timeoutMs;
      this.db
        .query(
          "INSERT INTO approvals (id, session_id, turn_id, tool, args, status, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)",
        )
        .run(
          id,
          input.sessionId,
          input.turnId,
          input.tool,
          JSON.stringify(input.args),
          "pending",
          createdAt,
          expiresAt,
        );

      const pending: PendingApproval = {
        id,
        sessionId: input.sessionId,
        turnId: input.turnId,
        tool: input.tool,
        args: input.args,
        createdAt,
        expiresAt,
      };
      if (input.label !== undefined) pending.label = input.label;
      if (input.chatKey !== undefined) pending.chatKey = input.chatKey;
      if (input.scope !== undefined) pending.scope = input.scope;
      if (this.waiting > 0) pending.queued = this.waiting;
      const outcome = await this.wait(pending, signal);
      this.db
        .query("UPDATE approvals SET status = ?, decision = ?, decided_at = ? WHERE id = ?")
        .run(outcome.status, outcome.decision, this.clock(), id);

      if (outcome.decision === "always") {
        this.db
          .query("INSERT OR IGNORE INTO grants (key, tool, payload, created_at) VALUES (?,?,?,?)")
          .run(grantKey(input.tool, payload), input.tool, payload, this.clock());
      }
      return outcome.decision;
    } finally {
      release();
    }
  }

  private wait(pending: PendingApproval, signal: AbortSignal): Promise<WaitOutcome> {
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      // A per-approval signal that also aborts on timeout, so gateways can
      // clear their prompt when the approval expires as well as on /stop.
      const approvalSignal = new AbortController();

      const finish = (outcome: WaitOutcome): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        signal.removeEventListener("abort", onParentAbort);
        resolve(outcome);
      };
      const onParentAbort = (): void => {
        approvalSignal.abort();
        finish({ decision: "deny", status: "denied" });
      };

      if (signal.aborted) {
        finish({ decision: "deny", status: "denied" });
        return;
      }
      signal.addEventListener("abort", onParentAbort, { once: true });
      timer = setTimeout(() => {
        finish({ decision: "deny", status: "expired" });
        approvalSignal.abort();
      }, this.timeoutMs);

      Promise.resolve()
        .then(() => this.ask(pending, approvalSignal.signal))
        .then((decision) => {
          finish({ decision, status: decision === "deny" ? "denied" : "approved" });
        })
        .catch(() => {
          finish({ decision: "deny", status: "denied" });
        });
    });
  }
}

/** On process start, any approval left pending is expired (treated as denied). */
export function expirePendingApprovals(db: Db, now = nowMs()): number {
  const result = db
    .query("UPDATE approvals SET status = 'expired', decision = 'deny', decided_at = ? WHERE status = 'pending'")
    .run(now);
  return result.changes;
}
