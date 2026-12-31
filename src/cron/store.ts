import { nowMs } from "../platform/clock.ts";
import { newId } from "../platform/random.ts";
import type { Db } from "../platform/sqlite.ts";
import { computeNextRun, parseCron } from "./expr.ts";

export type CronKind = "prompt" | "shell";

export interface CronJob {
  id: string;
  name: string;
  cron: string;
  kind: CronKind;
  payload: string;
  chatKey: string | null;
  enabled: boolean;
  createdAt: number;
  lastRunAt: number | null;
  nextRunAt: number | null;
  lastStatus: string | null;
  lastError: string | null;
}

interface CronRow {
  id: string;
  name: string;
  cron: string;
  kind: string;
  payload: string;
  chat_key: string | null;
  enabled: number;
  created_at: number;
  last_run_at: number | null;
  next_run_at: number | null;
  last_status: string | null;
  last_error: string | null;
}

export class CronError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CronError";
  }
}

const CHAT_KEY_RE = /^(tg:-?\d+|web:[A-Za-z0-9_.-]+|cli:[A-Za-z0-9_.-]+)$/;

export function isValidChatKey(key: string): boolean {
  return CHAT_KEY_RE.test(key);
}

function rowToJob(row: CronRow): CronJob {
  return {
    id: row.id,
    name: row.name,
    cron: row.cron,
    kind: row.kind as CronKind,
    payload: row.payload,
    chatKey: row.chat_key,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    lastRunAt: row.last_run_at,
    nextRunAt: row.next_run_at,
    lastStatus: row.last_status,
    lastError: row.last_error,
  };
}

export interface CreateCronJobInput {
  id?: string;
  name: string;
  cron: string;
  kind: CronKind;
  payload: string;
  chatKey?: string | null;
  now?: number;
  timezone?: string;
  enabled?: boolean;
}

export function validateCronCreate(input: {
  name: string;
  cron: string;
  kind: string;
  payload: string;
  chatKey?: string | null;
}): string | null {
  if (input.name.trim() === "") return "job name is empty";
  if (input.kind !== "prompt" && input.kind !== "shell") return 'job kind must be "prompt" or "shell"';
  if (input.payload.trim() === "") return "job payload is empty";
  if (input.chatKey !== null && input.chatKey !== undefined && !isValidChatKey(input.chatKey)) {
    return `invalid chat binding "${input.chatKey}"`;
  }
  const parsed = parseCron(input.cron);
  if (!parsed.ok) return parsed.error;
  return null;
}

/** Validate, compute the next run after `now`, and insert an enabled job row. */
export function createCronJob(db: Db, input: CreateCronJobInput): CronJob {
  const error = validateCronCreate(input);
  if (error !== null) throw new CronError(error);
  const parsed = parseCron(input.cron);
  if (!parsed.ok) throw new CronError(parsed.error);
  const now = input.now ?? nowMs();
  const next = computeNextRun(parsed.spec, now, input.timezone);
  if (next === null) throw new CronError(`cron expression "${input.cron}" never matches a time`);
  const job: CronJob = {
    id: input.id ?? newId("job"),
    name: input.name.trim(),
    cron: input.cron.trim(),
    kind: input.kind,
    payload: input.payload,
    chatKey: input.chatKey ?? null,
    enabled: input.enabled !== false,
    createdAt: now,
    lastRunAt: null,
    nextRunAt: next,
    lastStatus: null,
    lastError: null,
  };
  db.query(
    "INSERT INTO cron_jobs (id, name, cron, kind, payload, chat_key, enabled, created_at, last_run_at, next_run_at, last_status, last_error) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
  ).run(
    job.id,
    job.name,
    job.cron,
    job.kind,
    job.payload,
    job.chatKey,
    job.enabled ? 1 : 0,
    job.createdAt,
    job.lastRunAt,
    job.nextRunAt,
    job.lastStatus,
    job.lastError,
  );
  return job;
}

export function getCronJob(db: Db, id: string): CronJob | undefined {
  const row = db.query("SELECT * FROM cron_jobs WHERE id = ?").get(id) as CronRow | null;
  return row === null ? undefined : rowToJob(row);
}

export function listCronJobs(db: Db): CronJob[] {
  const rows = db.query("SELECT * FROM cron_jobs ORDER BY created_at ASC, id ASC").all() as CronRow[];
  return rows.map(rowToJob);
}

export function listEnabledCronJobs(db: Db): CronJob[] {
  const rows = db
    .query("SELECT * FROM cron_jobs WHERE enabled = 1 ORDER BY created_at ASC, id ASC")
    .all() as CronRow[];
  return rows.map(rowToJob);
}

export function deleteCronJob(db: Db, id: string): boolean {
  const result = db.query("DELETE FROM cron_jobs WHERE id = ?").run(id);
  return result.changes > 0;
}

export function countEnabledJobs(db: Db): number {
  const row = db.query("SELECT count(*) AS n FROM cron_jobs WHERE enabled = 1").get() as { n: number };
  return row.n;
}

export function soonestNextRunAt(db: Db): number | null {
  const row = db
    .query("SELECT min(next_run_at) AS next FROM cron_jobs WHERE enabled = 1 AND next_run_at IS NOT NULL")
    .get() as { next: number | null };
  return row.next;
}

export function setCronJobNextRun(db: Db, id: string, nextRunAt: number | null): void {
  db.query("UPDATE cron_jobs SET next_run_at = ? WHERE id = ?").run(nextRunAt, id);
}

export interface CronRunUpdate {
  lastRunAt: number;
  lastStatus: string;
  lastError: string | null;
  nextRunAt: number | null;
}

export function updateCronJobRun(db: Db, id: string, update: CronRunUpdate): void {
  db.query(
    "UPDATE cron_jobs SET last_run_at = ?, last_status = ?, last_error = ?, next_run_at = ? WHERE id = ?",
  ).run(update.lastRunAt, update.lastStatus, update.lastError, update.nextRunAt, id);
}
