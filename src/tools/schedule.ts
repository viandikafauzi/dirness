import type { Config } from "../config/types.ts";
import { formatTimestamp, nowMs } from "../platform/clock.ts";
import { newId } from "../platform/random.ts";
import type { Db } from "../platform/sqlite.ts";
import type { Tool, ToolResult } from "../types.ts";
import { stableJson } from "../util/stable-json.ts";
import { computeNextRun, parseCron } from "../cron/expr.ts";
import {
  createCronJob,
  deleteCronJob,
  isValidChatKey,
  listCronJobs,
  validateCronCreate,
  type CronKind,
} from "../cron/store.ts";

export interface ScheduleRuntime {
  db: Db;
  config: Config;
  timezone: string;
  clock?: () => number;
  newId?: (prefix?: string) => string;
  /** Called after a job is created or removed so the scheduler can re-arm. */
  onJobsChanged?: () => void;
}

function resolveChatKey(args: { chat?: string }, ctxChatKey: string | undefined, config: Config): string | null {
  if (typeof args.chat === "string" && args.chat.trim() !== "") return args.chat.trim();
  // The current chat binding, except CLI turns default to web:main when configured (SPEC 8.9).
  if (ctxChatKey !== undefined && ctxChatKey !== "" && !ctxChatKey.startsWith("cli:")) return ctxChatKey;
  return config.web.enabled ? "web:main" : null;
}

export function createScheduleTool(runtime: ScheduleRuntime): Tool {
  const clock = runtime.clock ?? nowMs;
  const makeId = runtime.newId ?? newId;

  return {
    name: "schedule",
    description:
      'Create, list, or remove scheduled jobs. A job is a 5-field cron expression (agent timezone) with kind "prompt" (runs a normal agent turn in the job\'s chat) or "shell" (runs /bin/bash -lc in the workspace) and posts its output to the chat. create asks for approval once and then runs unattended; remove needs no approval.',
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["create", "list", "remove"] },
        name: { type: "string", minLength: 1 },
        cron: { type: "string" },
        kind: { type: "string", enum: ["prompt", "shell"] },
        payload: { type: "string" },
        chat: { type: "string", description: "Chat binding to post to; defaults to the current chat." },
        id: { type: "string", description: "Job id for remove." },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async execute(rawArgs, ctx): Promise<ToolResult> {
      const args = rawArgs as {
        action: string;
        name?: string;
        cron?: string;
        kind?: CronKind;
        payload?: string;
        chat?: string;
        id?: string;
      };

      if (args.action === "list") {
        const jobs = listCronJobs(runtime.db);
        if (jobs.length === 0) return { content: "no scheduled jobs" };
        const lines = jobs.map((job) => {
          const next = job.nextRunAt === null ? "-" : formatTimestamp(job.nextRunAt, runtime.timezone);
          const last = job.lastRunAt === null ? "-" : formatTimestamp(job.lastRunAt, runtime.timezone);
          const status = job.lastStatus === null ? "-" : job.lastStatus;
          return `id=${job.id} name=${JSON.stringify(job.name)} cron=${JSON.stringify(job.cron)} kind=${job.kind} enabled=${job.enabled ? "true" : "false"} next=${next} last=${last} status=${status}`;
        });
        return { content: lines.join("\n") };
      }

      if (args.action === "remove") {
        const id = typeof args.id === "string" ? args.id.trim() : "";
        if (id === "") return { content: "schedule remove needs id", isError: true };
        if (!deleteCronJob(runtime.db, id)) return { content: `job not found: ${id}`, isError: true };
        runtime.onJobsChanged?.();
        return { content: `removed job ${id}` };
      }

      if (args.action === "create") {
        if (typeof args.name !== "string" || typeof args.cron !== "string" || typeof args.payload !== "string") {
          return { content: "schedule create needs name, cron, kind, and payload", isError: true };
        }
        if (args.kind !== "prompt" && args.kind !== "shell") {
          return { content: 'schedule create needs kind "prompt" or "shell"', isError: true };
        }
        const chatKey = resolveChatKey({ chat: args.chat }, ctx.chatKey, runtime.config);
        if (chatKey !== null && !isValidChatKey(chatKey)) {
          return { content: `schedule create: invalid chat binding "${chatKey}"`, isError: true };
        }
        const name = args.name.trim();
        const cron = args.cron.trim();
        const validation = validateCronCreate({ name, cron, kind: args.kind, payload: args.payload, chatKey });
        if (validation !== null) return { content: `schedule create: ${validation}`, isError: true };
        const parsed = parseCron(cron);
        if (!parsed.ok) return { content: `schedule create: ${parsed.error}`, isError: true };
        const next = computeNextRun(parsed.spec, clock(), runtime.timezone);
        if (next === null) {
          return { content: `schedule create: cron expression "${cron}" never matches a time`, isError: true };
        }

        const fullSpec = { action: "create", name, cron, kind: args.kind, payload: args.payload, chat: chatKey };
        const decision = await ctx.approve({
          tool: "schedule",
          args: { name, cron, kind: args.kind, payload: args.payload, chat: chatKey },
          grantPayload: stableJson(fullSpec),
        });
        if (decision === "deny") {
          return { content: "schedule: approval denied", isError: true };
        }
        const job = createCronJob(runtime.db, {
          id: makeId("job"),
          name,
          cron,
          kind: args.kind,
          payload: args.payload,
          chatKey,
          now: clock(),
          timezone: runtime.timezone,
        });
        runtime.onJobsChanged?.();
        const nextText = job.nextRunAt === null ? "-" : formatTimestamp(job.nextRunAt, runtime.timezone);
        return { content: `created job ${job.id} (${job.kind}) next run ${nextText}` };
      }

      return { content: `invalid schedule action: ${args.action}`, isError: true };
    },
  };
}
