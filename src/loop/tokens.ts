import type { Config } from "../config/types.ts";
import type { ModelLimits } from "../providers/model-limits.ts";
import type { ProviderMessage } from "../providers/types.ts";
import type { ToolSchema } from "../types.ts";

/** Framing tokens added per message (SPEC 10.3). */
export const MESSAGE_FRAMING_TOKENS = 8;
export const SCALE_MIN = 0.5;
export const SCALE_MAX = 4;

/** ceil(chars / 4) for one text block. */
export function estimateTextTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function messageCharCount(message: ProviderMessage): number {
  if (message.role === "user") return message.text.length;
  if (message.role === "assistant") {
    let chars = message.text.length;
    for (const call of message.toolCalls) {
      chars += call.id.length + call.name.length + call.arguments.length;
    }
    return chars;
  }
  return message.toolName.length + message.content.length;
}

export function estimateMessageTokens(message: ProviderMessage): number {
  return Math.ceil(messageCharCount(message) / 4) + MESSAGE_FRAMING_TOKENS;
}

export interface EstimatableRequest {
  system: string;
  messages: readonly ProviderMessage[];
  tools: readonly ToolSchema[];
}

/** SPEC 10.3: system, messages with framing, and tool schema JSON (all chars / 4). */
export function estimateRequestTokens(request: EstimatableRequest): number {
  let total = estimateTextTokens(request.system);
  for (const message of request.messages) total += estimateMessageTokens(message);
  total += Math.ceil(JSON.stringify(request.tools).length / 4);
  return total;
}

/** Budget = context_window * max_context_ratio - max_output_tokens. */
export function contextBudgetTokens(config: Config, limits: ModelLimits): number {
  return Math.floor(limits.contextWindow * config.context.max_context_ratio) - limits.maxOutputTokens;
}

/** Keep-window for compaction: keep_recent_tokens clamped to 40% of the context window. */
export function keepRecentBudgetTokens(config: Config, limits: ModelLimits): number {
  return Math.min(config.context.keep_recent_tokens, Math.floor(limits.contextWindow * 0.4));
}

/**
 * Per-session multiplier between our estimate and the provider's reported
 * input tokens. In-memory only: a process restart starts every session at 1.
 */
export class TokenScale {
  private readonly scaleBySession = new Map<string, number>();

  scaleFor(sessionId: string): number {
    return this.scaleBySession.get(sessionId) ?? 1;
  }

  /** Update after a provider response that reported input tokens; clamped to [0.5, 4]. */
  update(sessionId: string, estimatedTokens: number, reportedInputTokens: number | undefined): void {
    if (reportedInputTokens === undefined || reportedInputTokens <= 0 || estimatedTokens <= 0) return;
    const raw = reportedInputTokens / estimatedTokens;
    this.scaleBySession.set(sessionId, Math.min(SCALE_MAX, Math.max(SCALE_MIN, raw)));
  }
}
