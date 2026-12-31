import type { Config } from "../config/types.ts";
import { nowMs } from "../platform/clock.ts";
import type { Logger } from "../platform/log.ts";
import type { Db } from "../platform/sqlite.ts";
import type { ModelLimits } from "../providers/model-limits.ts";
import type { Provider, StreamRequest } from "../providers/types.ts";
import { appendCompaction, getActiveBranch } from "../sessions/store.ts";
import type {
  CompactionData,
  Session,
  SessionEntry,
  SessionSource,
  StoredMessage,
  StreamUsage,
  ToolResultMessage,
  ToolSchema,
} from "../types.ts";
import { buildRequest, renderTranscriptText, toProviderMessages } from "./request.ts";
import { streamAssistant } from "./stream.ts";
import {
  contextBudgetTokens,
  estimateMessageTokens,
  estimateRequestTokens,
  estimateTextTokens,
  keepRecentBudgetTokens,
} from "./tokens.ts";

export const SUMMARIZE_SYSTEM_PROMPT =
  "You summarize a conversation for another model that will continue it. " +
  "Keep goals, decisions, files touched, open tasks, and errors. " +
  "Add no facts that are not in the conversation. Reply with the summary text only.";

export const TRIM_PREFIX = "[old tool output trimmed: ";

/** The spilled-file path named by a spill summary, or null when it did not spill. */
export function spilledPathFrom(content: string): string | null {
  const match = /full output: (.+?)\]/.exec(content);
  if (match === null) return null;
  const value = (match[1] ?? "").trim();
  return value === "" ? null : value;
}

export function trimmedToolResultContent(message: ToolResultMessage): string {
  return `${TRIM_PREFIX}${spilledPathFrom(message.content) ?? "not spilled"}]`;
}

/**
 * Request-view copy of entries: every toolResult except the newest `keepNewest`
 * gets its content replaced by a short marker naming the spill path. Stored
 * rows are never changed.
 */
export function trimOldToolResults(entries: SessionEntry[], keepNewest = 2): SessionEntry[] {
  const toolResultIndexes: number[] = [];
  entries.forEach((entry, index) => {
    if (entry.type === "message" && (entry.data as StoredMessage).role === "toolResult") {
      toolResultIndexes.push(index);
    }
  });
  const keep = new Set(toolResultIndexes.slice(-keepNewest));
  return entries.map((entry, index) => {
    if (!toolResultIndexes.includes(index) || keep.has(index)) return entry;
    const message = entry.data as ToolResultMessage;
    return { ...entry, data: { ...message, content: trimmedToolResultContent(message) } };
  });
}

/** Rough tokens for one entry, rendered the way the request will render it. */
export function entryTokens(entry: SessionEntry, source: SessionSource, timezone?: string): number {
  if (entry.type !== "message") return 0;
  return toProviderMessages([entry], source, timezone).reduce(
    (sum, message) => sum + estimateMessageTokens(message),
    0,
  );
}

export interface CompactionPlan {
  /** Older entries folded into the summary. */
  toSummarize: SessionEntry[];
  /** The oldest entry kept verbatim (inclusive, D26). */
  firstKeptEntryId: string;
  kept: SessionEntry[];
}

/**
 * Pick the newest entries worth `keep_recent_tokens` (clamped to 40% of the
 * context window) as the kept tail. Returns null when everything fits in the
 * keep window (nothing older to summarize).
 */
export function planCompaction(
  entries: SessionEntry[],
  config: Config,
  limits: ModelLimits,
  source: SessionSource,
  timezone?: string,
): CompactionPlan | null {
  const messages = entries.filter((entry) => entry.type === "message");
  if (messages.length === 0) return null;
  const budget = keepRecentBudgetTokens(config, limits);
  let keepStart = messages.length;
  let accumulated = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const tokens = entryTokens(messages[i] as SessionEntry, source, timezone);
    if (keepStart < messages.length && accumulated + tokens > budget) break;
    accumulated += tokens;
    keepStart = i;
  }
  if (keepStart === 0) return null;
  return {
    toSummarize: messages.slice(0, keepStart),
    firstKeptEntryId: (messages[keepStart] as SessionEntry).id,
    kept: messages.slice(keepStart),
  };
}

export interface CompactSessionInput {
  db: Db;
  session: Session;
  config: Config;
  limits: ModelLimits;
  provider: Provider;
  signal: AbortSignal;
  logger: Logger;
  clock?: () => number;
}

export interface CompactionResult {
  compacted: boolean;
  reason: string;
  /** Provider call ran (usage is then defined, possibly empty). */
  called: boolean;
  usage?: StreamUsage;
  summarizedEntries?: number;
  keptEntries?: number;
}

/**
 * SPEC 10.4 summarize pass: one tools-off provider call over everything older
 * than the kept tail (plus any previous summary), then append a compaction
 * entry. Originals stay in SQLite. On failure nothing is appended.
 */
export async function compactSession(input: CompactSessionInput): Promise<CompactionResult> {
  const { db, session, config, limits, provider, signal, logger } = input;
  const clock = input.clock ?? nowMs;
  const branch = getActiveBranch(db, session.id);
  const plan = planCompaction(branch.entries, config, limits, session.source, config.agent.timezone);
  if (plan === null) return { compacted: false, reason: "nothing older to summarize", called: false };

  const previous = branch.compaction?.data.summary;
  const buildText = (body: string): string =>
    previous !== undefined && previous !== ""
      ? `Previous summary:\n${previous}\n\nConversation to summarize:\n${body}`
      : `Conversation to summarize:\n${body}`;

  const oldMessages = toProviderMessages(plan.toSummarize, session.source, config.agent.timezone);
  let transcript = renderTranscriptText(oldMessages);
  const summaryOutputTokens = Math.min(config.context.summary_max_tokens, limits.maxOutputTokens);
  const maxInputTokens = Math.max(
    256,
    Math.floor(limits.contextWindow * config.context.max_context_ratio) -
      summaryOutputTokens -
      estimateTextTokens(SUMMARIZE_SYSTEM_PROMPT) -
      64,
  );
  const allowedChars = Math.max(400, (maxInputTokens - estimateTextTokens(buildText(""))) * 4);
  if (transcript.length > allowedChars) {
    transcript = `[... earlier transcript trimmed ...]\n${transcript.slice(transcript.length - allowedChars)}`;
    logger.warn("compaction_input_trimmed", { session: session.id });
  }
  const request: StreamRequest = {
    model: config.agent.model,
    system: SUMMARIZE_SYSTEM_PROMPT,
    messages: [{ role: "user", text: buildText(transcript) }],
    tools: [],
    maxOutputTokens: summaryOutputTokens,
    sessionId: session.id,
  };

  const assistant = await streamAssistant(provider, request, signal);
  const usage = assistant.usage ?? {};
  if (
    assistant.stopReason === "error" ||
    assistant.stopReason === "aborted" ||
    assistant.stopReason === "content_filter"
  ) {
    const reason = assistant.errorMessage ?? `summary call stopped: ${assistant.stopReason}`;
    logger.warn("compaction_failed", { session: session.id, error: reason });
    return { compacted: false, reason, called: true, usage };
  }
  const summary = assistant.text.trim();
  if (summary === "") {
    logger.warn("compaction_failed", { session: session.id, error: "empty summary" });
    return { compacted: false, reason: "empty summary", called: true, usage };
  }

  const tokensBefore = branch.entries.reduce(
    (sum, entry) => sum + entryTokens(entry, session.source, config.agent.timezone),
    0,
  );
  const data: CompactionData = {
    summary,
    firstKeptEntryId: plan.firstKeptEntryId,
    tokensBefore,
    createdAt: clock(),
  };
  appendCompaction(db, session.id, data);
  logger.info("compacted", {
    session: session.id,
    summarized: plan.toSummarize.length,
    kept: plan.kept.length,
    tokensBefore,
  });
  return {
    compacted: true,
    reason: "summarized",
    called: true,
    usage,
    summarizedEntries: plan.toSummarize.length,
    keptEntries: plan.kept.length,
  };
}

export interface PrepareRequestInput {
  db: Db;
  session: Session;
  config: Config;
  limits: ModelLimits;
  provider: Provider;
  signal: AbortSignal;
  logger: Logger;
  systemPrompt: string;
  tools: readonly ToolSchema[];
  /** Current estimate-to-reported scale for this session. */
  scale: number;
  clock?: () => number;
}

export interface PreparedRequest {
  request: StreamRequest;
  /** The request used a trimmed tool-result view; no entry was appended. */
  trimmed: boolean;
  /** A compaction entry was appended for this request. */
  compacted: boolean;
  /** Oldest messages left out of the request view to fit the budget. */
  droppedMessages: number;
  /** Present when the summary provider call ran (even if it failed). */
  summaryUsage?: StreamUsage;
}

function buildFor(
  input: PrepareRequestInput,
  entries: SessionEntry[],
  summary: string | undefined,
): StreamRequest {
  return buildRequest({
    session: input.session,
    entries,
    systemPrompt: input.systemPrompt,
    tools: input.tools,
    model: input.config.agent.model,
    maxOutputTokens: input.limits.maxOutputTokens,
    thinking: input.config.agent.thinking,
    timezone: input.config.agent.timezone,
    compactionSummary: summary,
  });
}

function dropOldestToFit(
  request: StreamRequest,
  budget: number,
  scale: number,
): { request: StreamRequest; dropped: number } {
  const messages = [...request.messages];
  let dropped = 0;
  const over = (): boolean => estimateRequestTokens({ ...request, messages }) * scale > budget;
  while (messages.length > 1 && over()) {
    messages.shift();
    dropped += 1;
  }
  // Keep the dropped view a valid conversation: it must start with a user message.
  while (messages.length > 1 && messages[0]?.role !== "user") {
    messages.shift();
    dropped += 1;
  }
  return { request: { ...request, messages }, dropped };
}

/**
 * Build the request for one user turn, applying the SPEC 10.4 steps in order
 * when the estimate (times the session scale) is over budget:
 *   1. trim old tool results in the request view (no write),
 *   2. summarize older entries and append one compaction entry,
 *   3. if the summary call fails, drop oldest messages for this request only.
 */
export async function prepareRequest(input: PrepareRequestInput): Promise<PreparedRequest> {
  const { db, session, config, signal, logger } = input;
  const budget = contextBudgetTokens(config, input.limits);
  const scale = input.scale;
  const over = (request: StreamRequest): boolean => estimateRequestTokens(request) * scale > budget;

  const branch = getActiveBranch(db, session.id);
  const full = buildFor(input, branch.entries, branch.compaction?.data.summary);
  if (!over(full)) {
    return { request: full, trimmed: false, compacted: false, droppedMessages: 0 };
  }

  const trimmedEntries = trimOldToolResults(branch.entries, 2);
  const trimmedRequest = buildFor(input, trimmedEntries, branch.compaction?.data.summary);
  if (!over(trimmedRequest)) {
    logger.info("context_trimmed", { session: session.id });
    return { request: trimmedRequest, trimmed: true, compacted: false, droppedMessages: 0 };
  }

  const compaction = await compactSession({
    db,
    session,
    config,
    limits: input.limits,
    provider: input.provider,
    signal,
    logger,
    clock: input.clock,
  });
  if (compaction.compacted) {
    const after = getActiveBranch(db, session.id);
    const compactedRequest = buildFor(input, after.entries, after.compaction?.data.summary);
    if (!over(compactedRequest)) {
      return {
        request: compactedRequest,
        trimmed: false,
        compacted: true,
        droppedMessages: 0,
        summaryUsage: compaction.usage,
      };
    }
    const fitted = dropOldestToFit(compactedRequest, budget, scale);
    if (fitted.dropped > 0) {
      logger.warn("context_dropped_messages", {
        session: session.id,
        dropped: fitted.dropped,
        reason: "still over budget after compaction",
      });
    }
    return {
      request: fitted.request,
      trimmed: false,
      compacted: true,
      droppedMessages: fitted.dropped,
      summaryUsage: compaction.usage,
    };
  }

  const fitted = dropOldestToFit(trimmedRequest, budget, scale);
  logger.warn("context_dropped_messages", {
    session: session.id,
    dropped: fitted.dropped,
    reason: compaction.reason,
  });
  return {
    request: fitted.request,
    trimmed: true,
    compacted: false,
    droppedMessages: fitted.dropped,
    summaryUsage: compaction.usage,
  };
}
