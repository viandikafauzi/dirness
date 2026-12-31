import type { StopReason, StreamUsage, ThinkingLevel, ToolSchema } from "../types.ts";

export interface ProviderToolCall {
  id: string;
  name: string;
  /** JSON text for the arguments, exactly as the wire format carries it. */
  arguments: string;
}

export type ProviderMessage =
  | { role: "user"; text: string }
  | {
      role: "assistant";
      text: string;
      toolCalls: ProviderToolCall[];
      /** Stored thinking text and optional Anthropic signature, replayed by the Anthropic adapter. */
      thinking?: string;
      thinkingSignature?: string;
    }
  | { role: "toolResult"; toolCallId: string; toolName: string; content: string; isError: boolean };

export interface StreamRequest {
  model: string;
  system: string;
  messages: ProviderMessage[];
  tools: readonly ToolSchema[];
  maxOutputTokens: number;
  /** Reasoning effort for this request; absent or "off" sends no reasoning fields. */
  thinking?: ThinkingLevel;
  /** Dirness session id; adapters use it for session-affinity headers (D31). */
  sessionId?: string;
}

export type ProviderEvent =
  | { type: "start" }
  | { type: "text_delta"; delta: string }
  | { type: "thinking_delta"; delta: string }
  | { type: "thinking_signature"; signature: string }
  | { type: "toolcall_start"; index: number; id: string; name: string }
  | { type: "toolcall_delta"; index: number; argsDelta: string }
  | { type: "toolcall_end"; index: number }
  | {
      type: "finish";
      stopReason: StopReason;
      usage?: StreamUsage;
      errorMessage?: string;
    };

export interface Provider {
  stream(request: StreamRequest, signal: AbortSignal): AsyncIterable<ProviderEvent>;
}
