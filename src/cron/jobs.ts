import type { HomePaths } from "../config/home.ts";
import type { Config } from "../config/types.ts";
import type { TurnResult } from "../loop/run-turn.ts";
import { nowMs } from "../platform/clock.ts";
import { joinPath, writeTextFileAtomic } from "../platform/fs.ts";
import type { Logger } from "../platform/log.ts";
import { bashAllowlistEnv, runProcess } from "../platform/spawn.ts";
import type { Db } from "../platform/sqlite.ts";
import { utf8ByteLength } from "../platform/text.ts";
import { createSession, getSession, setBinding } from "../sessions/store.ts";
import { spillSummary } from "../tools/spill.ts";
import type { CronJob } from "./store.ts";

export const CRON_OUTPUT_CAP_BYTES = 512 * 1024;
const STDERR_EXCERPT_CHARS = 1000;

export interface CronJobDeps {
  db: Db;
  config: Config;
  paths: HomePaths;
  logger: Logger;
  clock?: () => number;
  /** Run a prompt job's turn in the given cron session. */
  runPromptTurn: (input: { sessionId: string; text: string; chatKey?: string }) => Promise<TurnResult>;
  /** Deliver text to a chat binding; skipped/logged when absent. */
  deliver?: (chatKey: string, text: string) => Promise<void> | void;
  /** Called after a prompt job's reply is delivered (review trigger). */
  afterDeliver?: (sessionId: string) => void;
}

export interface CronJobOutcome {
  status: "ok" | "error";
  error?: string;
}

async function deliverText(job: CronJob, text: string, deps: CronJobDeps): Promise<void> {
  if (job.chatKey === null || text === "") return;
  if (deps.deliver === undefined) {
    deps.logger.info("cron_delivery_skipped", { job: job.id, chat: job.chatKey });
    return;
  }
  try {
    await deps.deliver(job.chatKey, text);
  } catch (error) {
    deps.logger.warn("cron_delivery_failed", {
      job: job.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

async function runPromptJob(job: CronJob, deps: CronJobDeps): Promise<CronJobOutcome> {
  const sessionId = `cron_${job.id}`;
  if (getSession(deps.db, sessionId) === undefined) {
    createSession(deps.db, {
      id: sessionId,
      kind: "chat",
      source: "cron",
      model: deps.config.agent.model,
      provider: deps.config.agent.provider,
    });
  }
  setBinding(deps.db, `cron:${job.id}`, sessionId);

  let result: TurnResult;
  try {
    const input: { sessionId: string; text: string; chatKey?: string } = {
      sessionId,
      text: job.payload,
    };
    if (job.chatKey !== null) input.chatKey = job.chatKey;
    result = await deps.runPromptTurn(input);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await deliverText(job, `cron job "${job.name}" failed: ${message}`, deps);
    return { status: "error", error: message };
  }
  if (result.stopReason === "error" || result.stopReason === "aborted") {
    const message = result.error ?? `job stopped: ${result.stopReason}`;
    await deliverText(job, `cron job "${job.name}" failed: ${message}`, deps);
    return { status: "error", error: message };
  }
  await deliverText(job, result.text, deps);
  deps.afterDeliver?.(sessionId);
  return { status: "ok" };
}

async function runShellJob(job: CronJob, deps: CronJobDeps): Promise<CronJobOutcome> {
  const clock = deps.clock ?? nowMs;
  const runTs = clock();
  const timeoutSeconds = Math.min(
    deps.config.cron.shell_timeout_seconds,
    deps.config.cron.max_shell_timeout_seconds,
  );
  const result = await runProcess({
    command: "/bin/bash",
    args: ["-lc", job.payload],
    cwd: deps.paths.workspaceDir,
    env: bashAllowlistEnv(deps.paths.workspaceDir),
    timeoutMs: timeoutSeconds * 1000,
    maxOutputBytes: CRON_OUTPUT_CAP_BYTES,
  });

  const file = joinPath(deps.paths.toolOutputDir, "cron", job.id, `${runTs}.txt`);
  const diskText = result.output + (result.capped ? `\n[output capped at ${CRON_OUTPUT_CAP_BYTES} bytes]\n` : "");
  try {
    await writeTextFileAtomic(file, diskText);
  } catch (error) {
    deps.logger.warn("cron_output_write_failed", {
      job: job.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }

  const notes: string[] = [];
  let status: "ok" | "error" = "ok";
  if (result.spawnError !== undefined) {
    notes.push(`failed to start: ${result.spawnError}`);
    status = "error";
  }
  if (result.timedOut) {
    notes.push(`timed out after ${timeoutSeconds}s`);
    status = "error";
  }
  if (result.aborted) {
    notes.push("command aborted");
    status = "error";
  }
  if (!result.timedOut && !result.aborted && result.spawnError === undefined && result.exitCode !== 0) {
    notes.push(`exit code ${result.exitCode ?? result.exitSignal ?? "unknown"}`);
    status = "error";
  }
  if (result.capped) notes.push(`output capped at ${CRON_OUTPUT_CAP_BYTES} bytes`);

  let body = result.output;
  if (utf8ByteLength(body) > deps.config.context.tool_result_inline_chars) {
    body = spillSummary(body, file);
  }
  const stderrExcerpt = result.stderr.trim().slice(0, STDERR_EXCERPT_CHARS);
  const parts: string[] = [];
  if (body.trim() !== "") parts.push(body);
  if (status === "error") {
    const failure = [notes.join("; ")];
    if (stderrExcerpt !== "") failure.push(`stderr: ${stderrExcerpt}`);
    parts.push(`[${failure.filter((part) => part !== "").join("\n")}]`);
  } else if (notes.length > 0) {
    parts.push(`[${notes.join("; ")}]`);
  }
  const message = parts.join("\n");
  if (message !== "") await deliverText(job, message, deps);
  const outcome: CronJobOutcome = { status };
  if (status === "error") outcome.error = notes.join("; ") || "failed";
  return outcome;
}

/** Run one cron job: prompt jobs use `cron_<jobId>` sessions; shell jobs capture to tool-output/cron/. */
export async function runCronJob(job: CronJob, deps: CronJobDeps): Promise<CronJobOutcome> {
  if (job.kind === "prompt") return runPromptJob(job, deps);
  return runShellJob(job, deps);
}
