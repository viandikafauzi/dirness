import type { ApprovalDecision, StopReason } from "../types.ts";

/** Events the loop emits for gateways (SPEC 5.2) plus internal ones. */
export type TurnEvent =
  | { type: "turn_start"; turnId: string; sessionId: string }
  | { type: "text_delta"; delta: string }
  | { type: "tool_start"; toolCallId: string; tool: string; args: Record<string, unknown> }
  | { type: "tool_update"; toolCallId: string; delta: string }
  | { type: "approval_request"; approvalId: string; tool: string; args: Record<string, unknown> }
  | { type: "approval_resolved"; approvalId: string; decision: ApprovalDecision }
  | { type: "tool_end"; toolCallId: string; isError: boolean; durationMs: number }
  | { type: "turn_end"; stopReason: StopReason; usage: { inputTokens: number; outputTokens: number } }
  | { type: "error"; message: string };

export type TurnEventSink = (event: TurnEvent) => void;
