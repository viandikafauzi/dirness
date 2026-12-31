import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { computeNextRun, nextRunAt, parseCron } from "../src/cron/expr.ts";
import { runCronJob, type CronJobDeps } from "../src/cron/jobs.ts";
import { Scheduler, type SchedulerTimerApi } from "../src/cron/scheduler.ts";
import { countEnabledJobs, createCronJob, deleteCronJob, getCronJob, listCronJobs } from "../src/cron/store.ts";
import { getBinding, getSession, loadEntries } from "../src/sessions/store.ts";
import type { ToolResultMessage } from "../src/types.ts";
import { bindCliSession, makeHarness, newRunner } from "./harness.ts";

interface FakeTimerEntry {
  cb: () => void;
  ms: number;
  cancelled: boolean;
}

function makeFakeTimers(): { entries: FakeTimerEntry[]; api: SchedulerTimerApi } {
  const entries: FakeTimerEntry[] = [];
  return {
    entries,
    api: {
      scheduleTimer(callback, ms) {
        const entry: FakeTimerEntry = { cb: callback, ms, cancelled: false };
        entries.push(entry);
        return () => {
          entry.cancelled = true;
        };
      },
    },
  };
}

function lastActiveTimer(entries: FakeTimerEntry[]): FakeTimerEntry {
  const active = entries.filter((entry) => !entry.cancelled);
  const entry = active.at(-1);
  if (entry === undefined) throw new Error("no active timer");
  return entry;
}

describe("cron expression parser", () => {
  test("parses 5 fields, lists, ranges, and steps; rejects bad expressions", () => {
    const ok = parseCron("*/5 0-6,22 1,15 * 1-5");
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.spec.minutes).toEqual([0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55]);
      expect(ok.spec.hours).toEqual([0, 1, 2, 3, 4, 5, 6, 22]);
      expect(ok.spec.daysOfMonth).toEqual([1, 15]);
      expect(ok.spec.months).toHaveLength(12);
      expect(ok.spec.daysOfWeek).toEqual([1, 2, 3, 4, 5]);
    }
    expect(parseCron("* * * *").ok).toBe(false);
    expect(parseCron("60 * * * *").ok).toBe(false);
    expect(parseCron("* * * * * *").ok).toBe(false);
    expect(parseCron("5-2 * * * *").ok).toBe(false);
    expect(parseCron("*/0 * * * *").ok).toBe(false);
    expect(parseCron("abc * * * *").ok).toBe(false);
    const sunday = parseCron("0 0 * * 7");
    expect(sunday.ok).toBe(true);
    if (sunday.ok) expect(sunday.spec.daysOfWeek).toEqual([0]);
  });

  test("computes next runs in the configured timezone, strictly after the instant", () => {
    const zone = "Asia/Jakarta"; // UTC+7, no DST
    // 2026-01-01 00:00 UTC = 07:00 local; next 09:00 local = 02:00 UTC.
    expect(nextRunAt("0 9 * * *", Date.UTC(2026, 0, 1, 0, 0), zone)).toBe(Date.UTC(2026, 0, 1, 2, 0));
    expect(nextRunAt("0 9 * * *", Date.UTC(2026, 0, 1, 2, 0), zone)).toBe(Date.UTC(2026, 0, 2, 2, 0));
    // 07:02:30 local -> 07:05 local = 00:05 UTC.
    expect(nextRunAt("*/5 * * * *", Date.UTC(2026, 0, 1, 0, 2, 30), zone)).toBe(Date.UTC(2026, 0, 1, 0, 5));
    // 2026-01-01 is Thursday; next Monday 09:00 local = Jan 5 02:00 UTC.
    expect(nextRunAt("0 9 * * 1", Date.UTC(2026, 0, 1, 0, 0), zone)).toBe(Date.UTC(2026, 0, 5, 2, 0));
    expect(nextRunAt("0 0 30 2 *", Date.UTC(2026, 0, 1), zone)).toBeNull();
    expect(nextRunAt("not a cron", Date.UTC(2026, 0, 1), zone)).toBeNull();
  });

  test("DOM and DOW combine with OR when both are restricted", () => {
    // 15th OR Monday; after Thu Jan 1 2026 00:00 UTC, Jan 5 is Monday.
    const result = nextRunAt("0 9 15 * 1", Date.UTC(2026, 0, 1, 0, 0), "Asia/Jakarta");
    expect(result).toBe(Date.UTC(2026, 0, 5, 2, 0));
  });

  test("skips a DST gap and finds the next matching day", () => {
    const parsed = parseCron("30 2 * * *");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    // 2026-03-08 02:30 does not exist in America/New_York; next is Mar 9 02:30 EDT = 06:30 UTC.
    const after = Date.UTC(2026, 2, 7, 12, 0);
    expect(computeNextRun(parsed.spec, after, "America/New_York")).toBe(Date.UTC(2026, 2, 9, 6, 30));
  });
});

describe("cron store and schedule tool", () => {
  test("createCronJob validates inputs and computes next_run_at", async () => {
    const h = await makeHarness();
    try {
      const now = Date.UTC(2026, 0, 1, 0, 0);
      const job = createCronJob(h.db, {
        name: "morning",
        cron: "0 9 * * *",
        kind: "prompt",
        payload: "say hi",
        chatKey: "tg:123",
        now,
        timezone: "Asia/Jakarta",
      });
      expect(job.nextRunAt).toBe(Date.UTC(2026, 0, 1, 2, 0));
      expect(countEnabledJobs(h.db)).toBe(1);
      expect(listCronJobs(h.db)).toHaveLength(1);
      expect(getCronJob(h.db, job.id)?.chatKey).toBe("tg:123");

      expect(() =>
        createCronJob(h.db, { name: "bad", cron: "nope", kind: "prompt", payload: "x", now }),
      ).toThrow();
      expect(() =>
        createCronJob(h.db, { name: "bad", cron: "0 0 30 2 *", kind: "prompt", payload: "x", now }),
      ).toThrow(/never matches/);
      expect(() =>
        createCronJob(h.db, {
          name: "bad",
          cron: "* * * * *",
          kind: "prompt",
          payload: "x",
          chatKey: "not a chat",
          now,
        }),
      ).toThrow(/chat binding/);
      expect(deleteCronJob(h.db, job.id)).toBe(true);
      expect(deleteCronJob(h.db, job.id)).toBe(false);
    } finally {
      await h.cleanup();
    }
  });

  test("schedule create asks approval, stores a grant on always, and exact grants skip later prompts", async () => {
    const asked: Array<Record<string, unknown>> = [];
    let decision: "deny" | "always" = "deny";
    const ask = async (request: { tool: string; args: Record<string, unknown> }) => {
      asked.push({ tool: request.tool, ...request.args });
      return decision;
    };
    const h = await makeHarness({
      configText: '[agent]\ntimezone = "Asia/Jakarta"\n',
      ask,
    });
    try {
      const fixedNow = Date.UTC(2026, 0, 1, 0, 0);
      let jobsChanged = 0;
      const runner = newRunner(h, {
        ask,
        clock: () => fixedNow,
        onJobsChanged: () => {
          jobsChanged += 1;
        },
      });
      const sessionId = bindCliSession(h);
      const signal = new AbortController().signal;
      const createArgs = { action: "create", name: "daily", cron: "0 9 * * *", kind: "prompt", payload: "say hi", chat: "tg:42" };

      // Denied: no row stored.
      h.provider
        .enqueueToolCalls([{ name: "schedule", arguments: createArgs }])
        .enqueueText("after deny");
      const denied = await runner.run({ sessionId, text: "create", signal, chatKey: "cli:default" });
      expect(denied.text).toBe("after deny");
      expect(listCronJobs(h.db)).toHaveLength(0);
      expect(asked).toHaveLength(1);
      expect(asked[0]).toMatchObject({ tool: "schedule", name: "daily", cron: "0 9 * * *", kind: "prompt", payload: "say hi", chat: "tg:42" });
      const deniedResult = loadEntries(h.db, sessionId)
        .filter((entry) => entry.type === "message" && (entry.data as { role?: string }).role === "toolResult")
        .at(-1)?.data as ToolResultMessage;
      expect(deniedResult.isError).toBe(true);
      expect(deniedResult.content).toContain("approval denied");

      // Approved with always: row stored with computed next_run_at, grant saved.
      decision = "always";
      h.provider
        .enqueueToolCalls([{ name: "schedule", arguments: createArgs }])
        .enqueueText("after create");
      const created = await runner.run({ sessionId, text: "create again", signal, chatKey: "cli:default" });
      expect(created.text).toBe("after create");
      expect(asked).toHaveLength(2);
      const jobs = listCronJobs(h.db);
      expect(jobs).toHaveLength(1);
      const job = jobs[0]!;
      expect(job.name).toBe("daily");
      expect(job.kind).toBe("prompt");
      expect(job.chatKey).toBe("tg:42");
      expect(job.createdAt).toBe(fixedNow);
      expect(job.nextRunAt).toBe(Date.UTC(2026, 0, 1, 2, 0));
      const grants = h.db.query("SELECT tool FROM grants").all() as Array<{ tool: string }>;
      expect(grants).toEqual([{ tool: "schedule" }]);
      expect(jobsChanged).toBe(1);

      // Same spec again: the grant skips the prompt, no ask.
      h.provider
        .enqueueToolCalls([{ name: "schedule", arguments: createArgs }])
        .enqueueText("after granted create");
      const granted = await runner.run({ sessionId, text: "create third", signal, chatKey: "cli:default" });
      expect(granted.text).toBe("after granted create");
      expect(asked).toHaveLength(2);
      expect(listCronJobs(h.db)).toHaveLength(2);

      // list and remove actions.
      h.provider
        .enqueueToolCalls([
          { name: "schedule", arguments: { action: "list" } },
          { name: "schedule", arguments: { action: "remove", id: job.id } },
        ])
        .enqueueText("listed and removed");
      await runner.run({ sessionId, text: "list then remove", signal, chatKey: "cli:default" });
      const results = loadEntries(h.db, sessionId)
        .filter((entry) => entry.type === "message" && (entry.data as { role?: string }).role === "toolResult")
        .map((entry) => entry.data as ToolResultMessage);
      const listResult = results.find((result) => result.content.includes('name="daily"'));
      expect(listResult?.content).toContain(`id=${job.id}`);
      expect(listResult?.content).toContain("kind=prompt");
      expect(listResult?.content).toContain("enabled=true");
      expect(getCronJob(h.db, job.id)).toBeUndefined();
      expect(listCronJobs(h.db)).toHaveLength(1);
      expect(jobsChanged).toBe(3);
      expect(results.some((result) => result.content === `removed job ${job.id}`)).toBe(true);

      // Always allow is directory-scoped: a different spec in the same dir needs no prompt.
      h.provider
        .enqueueToolCalls([
          {
            name: "schedule",
            arguments: { action: "create", name: "weekly", cron: "0 10 * * 1", kind: "shell", payload: "echo week", chat: "tg:42" },
          },
        ])
        .enqueueText("after weekly");
      const weekly = await runner.run({ sessionId, text: "create weekly", signal, chatKey: "cli:default" });
      expect(weekly.text).toBe("after weekly");
      expect(asked).toHaveLength(2);
      expect(listCronJobs(h.db)).toHaveLength(2);
    } finally {
      await h.cleanup();
    }
  });

  test("schedule default chat skips cli bindings and falls back to web:main when web is enabled", async () => {
    const h = await makeHarness({ configText: "[web]\nenabled = true\n[telegram]\nenabled = false\n" });
    try {
      const runner = newRunner(h, { ask: async () => "always" as const });
      const sessionId = bindCliSession(h);
      h.provider
        .enqueueToolCalls([{ name: "schedule", arguments: { action: "create", name: "fallback", cron: "0 9 * * *", kind: "shell", payload: "echo hi" } }])
        .enqueueText("done");
      await runner.run({ sessionId, text: "schedule", signal: new AbortController().signal, chatKey: "cli:default" });
      const job = listCronJobs(h.db)[0];
      expect(job?.chatKey).toBe("web:main");
    } finally {
      await h.cleanup();
    }
  });
});

describe("scheduler", () => {
  test("arms a single timer capped at 60 s; fires due jobs once and re-arms; no timer with zero jobs", async () => {
    const h = await makeHarness({ configText: '[agent]\ntimezone = "Asia/Jakarta"\n' });
    try {
      let now = Date.UTC(2026, 0, 1, 0, 2, 30);
      const timers = makeFakeTimers();

      // Zero jobs: start must not arm anything.
      const empty = new Scheduler({
        db: h.db,
        config: h.config,
        logger: h.logger,
        now: () => now,
        runJob: async () => ({ status: "ok" }),
        timers: timers.api,
      });
      empty.start();
      expect(empty.armedDelayMs()).toBeNull();
      expect(timers.entries).toHaveLength(0);
      empty.stop();

      const job = createCronJob(h.db, {
        name: "every minute",
        cron: "* * * * *",
        kind: "prompt",
        payload: "p",
        chatKey: "tg:1",
        now,
        timezone: "Asia/Jakarta",
      });
      // Next minute boundary: 00:03:00Z = 30 s away.
      expect(job.nextRunAt).toBe(Date.UTC(2026, 0, 1, 0, 3, 0));

      const ran: string[] = [];
      let outcome: { status: "ok" | "error"; error?: string } = { status: "ok" };
      const scheduler = new Scheduler({
        db: h.db,
        config: h.config,
        logger: h.logger,
        now: () => now,
        runJob: async (due) => {
          ran.push(due.id);
          return outcome;
        },
        timers: timers.api,
      });
      scheduler.start();
      expect(scheduler.armedDelayMs()).toBe(30_000);
      expect(lastActiveTimer(timers.entries).ms).toBe(30_000);

      now = Date.UTC(2026, 0, 1, 0, 3, 0);
      lastActiveTimer(timers.entries).cb();
      await scheduler.whenIdle();
      expect(ran).toEqual([job.id]);
      let row = getCronJob(h.db, job.id)!;
      expect(row.lastRunAt).toBe(now);
      expect(row.lastStatus).toBe("ok");
      expect(row.nextRunAt).toBe(Date.UTC(2026, 0, 1, 0, 4, 0));
      expect(scheduler.armedDelayMs()).toBe(60_000);
      expect(lastActiveTimer(timers.entries).ms).toBe(60_000);

      // Error outcome is recorded on the row.
      outcome = { status: "error", error: "boom" };
      now = Date.UTC(2026, 0, 1, 0, 4, 0);
      lastActiveTimer(timers.entries).cb();
      await scheduler.whenIdle();
      expect(ran).toEqual([job.id, job.id]);
      row = getCronJob(h.db, job.id)!;
      expect(row.lastStatus).toBe("error");
      expect(row.lastError).toBe("boom");
      scheduler.stop();
      expect(scheduler.armedDelayMs()).toBeNull();
    } finally {
      await h.cleanup();
    }
  });

  test("missed runs while down are skipped and next_run_at is recomputed from now", async () => {
    const h = await makeHarness({ configText: '[agent]\ntimezone = "Asia/Jakarta"\n' });
    try {
      const created = Date.UTC(2026, 0, 1, 0, 0, 30);
      const job = createCronJob(h.db, {
        name: "daily",
        cron: "0 9 * * *",
        kind: "shell",
        payload: "echo hi",
        now: created,
        timezone: "Asia/Jakarta",
      });
      expect(job.nextRunAt).toBe(Date.UTC(2026, 0, 1, 2, 0)); // 09:00 local Jan 1
      const startNow = Date.UTC(2026, 0, 2, 0, 0); // past that run
      const timers = makeFakeTimers();
      let ran = 0;
      const scheduler = new Scheduler({
        db: h.db,
        config: h.config,
        logger: h.logger,
        now: () => startNow,
        runJob: async () => {
          ran += 1;
          return { status: "ok" };
        },
        timers: timers.api,
      });
      scheduler.start();
      expect(ran).toBe(0);
      const row = getCronJob(h.db, job.id)!;
      expect(row.nextRunAt).toBe(Date.UTC(2026, 0, 2, 2, 0)); // 09:00 local Jan 2
      expect(scheduler.armedDelayMs()).toBe(60_000);
      scheduler.stop();
    } finally {
      await h.cleanup();
    }
  });
});

describe("cron job runners", () => {
  test("prompt job runs in cron_<jobId>, delivers text, and records ok/error via the scheduler", async () => {
    const h = await makeHarness({ configText: '[agent]\ntimezone = "Asia/Jakarta"\n' });
    try {
      const created = Date.UTC(2026, 0, 1, 0, 0, 30);
      const job = createCronJob(h.db, {
        name: "greeter",
        cron: "* * * * *",
        kind: "prompt",
        payload: "say hello",
        chatKey: "tg:123",
        now: created,
        timezone: "Asia/Jakarta",
      });
      const delivered: Array<{ chat: string; text: string }> = [];
      const deps: CronJobDeps = {
        db: h.db,
        config: h.config,
        paths: h.paths,
        logger: h.logger,
        runPromptTurn: (input) =>
          h.runner.run({
            sessionId: input.sessionId,
            text: input.text,
            signal: new AbortController().signal,
            ...(input.chatKey === undefined ? {} : { chatKey: input.chatKey }),
          }),
        deliver: (chat, text) => {
          delivered.push({ chat, text });
        },
      };
      let now = created;
      const timers = makeFakeTimers();
      const scheduler = new Scheduler({
        db: h.db,
        config: h.config,
        logger: h.logger,
        now: () => now,
        runJob: (due) => runCronJob(due, deps),
        timers: timers.api,
      });
      scheduler.start();
      now = Date.UTC(2026, 0, 1, 0, 1, 0);
      h.provider.enqueueText("hello from the job");
      lastActiveTimer(timers.entries).cb();
      await scheduler.whenIdle();

      const sessionId = `cron_${job.id}`;
      const session = getSession(h.db, sessionId);
      expect(session?.kind).toBe("chat");
      expect(session?.source).toBe("cron");
      expect(getBinding(h.db, `cron:${job.id}`)).toBe(sessionId);
      const firstRequest = h.provider.requests[0]!;
      const lastMessage = firstRequest.messages.at(-1);
      if (lastMessage?.role !== "user") throw new Error("expected user message");
      expect(lastMessage.text).toContain("say hello");
      expect(delivered).toEqual([{ chat: "tg:123", text: "hello from the job" }]);
      let row = getCronJob(h.db, job.id)!;
      expect(row.lastStatus).toBe("ok");
      expect(row.nextRunAt).toBe(Date.UTC(2026, 0, 1, 0, 2, 0));

      // Second run appends to the same session; failure records error and posts one line.
      now = Date.UTC(2026, 0, 1, 0, 2, 0);
      h.provider.enqueue({ errorMessage: "job boom" });
      lastActiveTimer(timers.entries).cb();
      await scheduler.whenIdle();
      expect(delivered).toHaveLength(2);
      expect(delivered[1]?.chat).toBe("tg:123");
      expect(delivered[1]?.text).toContain('cron job "greeter" failed');
      expect(delivered[1]?.text).toContain("job boom");
      row = getCronJob(h.db, job.id)!;
      expect(row.lastStatus).toBe("error");
      expect(row.lastError).toBe("job boom");
      const entries = loadEntries(h.db, sessionId);
      expect(entries.filter((entry) => entry.type === "message")).toHaveLength(4);
      scheduler.stop();
    } finally {
      await h.cleanup();
    }
  });

  function makeJob(h: Awaited<ReturnType<typeof makeHarness>>, payload: string) {
    return createCronJob(h.db, {
      name: "shell job",
      cron: "* * * * *",
      kind: "shell",
      payload,
      chatKey: "web:main",
      now: 1000,
      timezone: "Asia/Jakarta",
    });
  }

  test("shell job posts output, records the file, handles failure and empty output", async () => {
    const h = await makeHarness();
    try {
      const delivered: Array<{ chat: string; text: string }> = [];
      const clock = () => 5000;
      const deps: CronJobDeps = {
        db: h.db,
        config: h.config,
        paths: h.paths,
        logger: h.logger,
        clock,
        runPromptTurn: async () => {
          throw new Error("not used");
        },
        deliver: (chat, text) => {
          delivered.push({ chat, text });
        },
      };

      const echoJob = makeJob(h, "echo hello");
      expect((await runCronJob(echoJob, deps)).status).toBe("ok");
      expect(delivered.at(-1)).toEqual({ chat: "web:main", text: "hello\n" });
      const recordFile = path.join(h.paths.toolOutputDir, "cron", echoJob.id, "5000.txt");
      expect(readFileSync(recordFile, "utf8")).toContain("hello");

      // Non-zero exit posts exit code and stderr excerpt.
      const failJob = makeJob(h, "echo oops >&2; exit 3");
      const failed = await runCronJob(failJob, deps);
      expect(failed.status).toBe("error");
      expect(failed.error).toContain("exit code 3");
      const failText = delivered.at(-1)?.text ?? "";
      expect(failText).toContain("oops");
      expect(failText).toContain("exit code 3");
      expect(failText).toContain("stderr:");

      // Empty output posts nothing.
      const countBefore = delivered.length;
      const emptyJob = makeJob(h, "true");
      expect((await runCronJob(emptyJob, deps)).status).toBe("ok");
      expect(delivered).toHaveLength(countBefore);

      // Environment is allowlisted: secrets never reach the job.
      const previous = process.env.DIRNESS_SECRET_CRON_TEST;
      process.env.DIRNESS_SECRET_CRON_TEST = "cron-secret-value";
      try {
        const envJob = makeJob(h, 'printf "%s" "${DIRNESS_SECRET_CRON_TEST:-unset}"');
        await runCronJob(envJob, deps);
        expect(delivered.at(-1)?.text).toBe("unset");
      } finally {
        if (previous === undefined) delete process.env.DIRNESS_SECRET_CRON_TEST;
        else process.env.DIRNESS_SECRET_CRON_TEST = previous;
      }

      // Large output is capped at 512 KiB, saved to tool-output/cron/, and posted head/tail.
      const bigJob = makeJob(h, "head -c 600000 /dev/zero | tr '\\0' 'a'");
      const big = await runCronJob(bigJob, deps);
      expect(big.status).toBe("ok");
      const bigFile = path.join(h.paths.toolOutputDir, "cron", bigJob.id, "5000.txt");
      expect(existsSync(bigFile)).toBe(true);
      expect(readFileSync(bigFile, "utf8").length).toBeGreaterThan(512 * 1024 - 10);
      const bigText = delivered.at(-1)?.text ?? "";
      expect(bigText).toContain("output too large to inline");
      expect(bigText).toContain(bigFile);
    } finally {
      await h.cleanup();
    }
  }, 15000);
});
