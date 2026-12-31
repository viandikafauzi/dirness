import type { Config } from "../config/types.ts";
import { parseCron, computeNextRun } from "./expr.ts";
import { listCronJobs, listEnabledCronJobs, soonestNextRunAt, updateCronJobRun, setCronJobNextRun, type CronJob } from "./store.ts";
import type { Db } from "../platform/sqlite.ts";
import type { Logger } from "../platform/log.ts";
import { scheduleTimer, type CancelTimer } from "../platform/timers.ts";

export interface SchedulerTimerApi {
  /** Arm a one-shot timer; returns a cancel function. */
  scheduleTimer: (callback: () => void, ms: number) => CancelTimer;
}

export type CronJobOutcome = { status: "ok" | "error"; error?: string };

export interface SchedulerOptions {
  db: Db;
  config: Config;
  logger: Logger;
  now: () => number;
  runJob: (job: CronJob) => Promise<CronJobOutcome>;
  timers?: SchedulerTimerApi;
  timezone?: string;
  /** Cap for the single timer so wall-clock jumps are noticed (default 60 s). */
  maxDelayMs?: number;
}

export const SCHEDULER_MAX_DELAY_MS = 60_000;

/**
 * One setTimeout while enabled jobs exist, armed for the soonest due time
 * capped at 60 s (SPEC 12.4). No fixed ticker.
 */
export class Scheduler {
  private readonly db: Db;
  private readonly timezone: string;
  private readonly now: () => number;
  private readonly runJob: (job: CronJob) => Promise<CronJobOutcome>;
  private readonly timers: SchedulerTimerApi;
  private readonly maxDelayMs: number;
  private readonly logger: Logger;
  private cancel: CancelTimer | null = null;
  private delay: number | null = null;
  private started = false;
  private currentTick: Promise<void> | null = null;

  constructor(options: SchedulerOptions) {
    this.db = options.db;
    this.timezone = options.timezone ?? options.config.agent.timezone;
    this.now = options.now;
    this.runJob = options.runJob;
    this.timers = options.timers ?? { scheduleTimer };
    this.maxDelayMs = options.maxDelayMs ?? SCHEDULER_MAX_DELAY_MS;
    this.logger = options.logger;
  }

  /** Arm once at boot: enabled jobs with a missed/past next run are skipped forward, never replayed. */
  start(): void {
    this.started = true;
    this.skipMissed();
    this.arm();
  }

  stop(): void {
    this.started = false;
    this.clearTimer();
  }

  /** Delay currently armed, or null when no timer is set (test/introspection helper). */
  armedDelayMs(): number | null {
    return this.delay;
  }

  /** Resolves when the most recent timer tick finished (tests). */
  async whenIdle(): Promise<void> {
    while (this.currentTick !== null) {
      const tick = this.currentTick;
      await tick;
      if (this.currentTick === tick) this.currentTick = null;
    }
  }

  private clearTimer(): void {
    if (this.cancel !== null) {
      this.cancel();
      this.cancel = null;
    }
    this.delay = null;
  }

  private skipMissed(): void {
    const now = this.now();
    for (const job of listEnabledCronJobs(this.db)) {
      if (job.nextRunAt !== null && job.nextRunAt > now) continue;
      const parsed = parseCron(job.cron);
      const next = parsed.ok ? computeNextRun(parsed.spec, now, this.timezone) : null;
      setCronJobNextRun(this.db, job.id, next);
      if (job.nextRunAt !== null) {
        this.logger.info("cron_missed_skipped", { job: job.id, next });
      }
    }
  }

  /** Recompute the soonest running job and arm one timer for min(due-now, 60 s). */
  arm(): void {
    if (!this.started) return;
    this.clearTimer();
    const soonest = soonestNextRunAt(this.db);
    if (soonest === null) return;
    const delay = Math.max(0, Math.min(soonest - this.now(), this.maxDelayMs));
    this.delay = delay;
    this.cancel = this.timers.scheduleTimer(() => {
      this.cancel = null;
      this.delay = null;
      this.currentTick = this.tick();
    }, delay);
  }

  /** Run every enabled job with next_run_at <= now, update rows, re-arm. */
  async tick(): Promise<void> {
    if (!this.started) return;
    try {
      const now = this.now();
      const due = listCronJobs(this.db).filter(
        (job) => job.enabled && job.nextRunAt !== null && job.nextRunAt <= now,
      );
      for (const job of due) {
        let outcome: CronJobOutcome;
        try {
          outcome = await this.runJob(job);
        } catch (error) {
          outcome = { status: "error", error: error instanceof Error ? error.message : String(error) };
        }
        const after = this.now();
        const parsed = parseCron(job.cron);
        const next = parsed.ok ? computeNextRun(parsed.spec, after, this.timezone) : null;
        updateCronJobRun(this.db, job.id, {
          lastRunAt: after,
          lastStatus: outcome.status,
          lastError: outcome.error ?? null,
          nextRunAt: next,
        });
        this.logger.info("cron_fired", { job: job.id, status: outcome.status });
      }
    } finally {
      if (this.started) this.arm();
    }
  }
}
