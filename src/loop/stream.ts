import type { Provider, StreamRequest } from "../providers/types.ts";
import type { AssistantMessage, StopReason, StreamUsage, ToolCall } from "../types.ts";
import type { TurnEventSink } from "./events.ts";

interface PartialToolCall {
  id: string;
  name: string;
  args: string;
}

/**
 * Consume one provider stream into an AssistantMessage. Text deltas are
 * forwarded to the event sink as they arrive. A throw before finish becomes
 * stopReason "error"; an abort becomes "aborted" with whatever text arrived.
 */
export async function streamAssistant(
  provider: Provider,
  request: StreamRequest,
  signal: AbortSignal,
  emit?: TurnEventSink,
): Promise<AssistantMessage> {
  let text = "";
  let thinking = "";
  let thinkingSignature = "";
  const partialCalls = new Map<number, PartialToolCall>();
  let stopReason: StopReason = "end_turn";
  let usage: StreamUsage | undefined;
  let errorMessage: string | undefined;
  let sawFinish = false;

  try {
    for await (const event of provider.stream(request, signal)) {
      switch (event.type) {
        case "start":
          break;
        case "text_delta":
          text += event.delta;
          emit?.({ type: "text_delta", delta: event.delta });
          break;
        case "thinking_delta":
          thinking += event.delta;
          break;
        case "thinking_signature":
          thinkingSignature += event.signature;
          break;
        case "toolcall_start":
          partialCalls.set(event.index, { id: event.id, name: event.name, args: "" });
          break;
        case "toolcall_delta": {
          const call = partialCalls.get(event.index);
          if (call !== undefined) call.args += event.argsDelta;
          break;
        }
        case "toolcall_end":
          break;
        case "finish":
          sawFinish = true;
          stopReason = event.stopReason;
          usage = event.usage;
          errorMessage = event.errorMessage;
          break;
      }
    }
  } catch (error) {
    if (signal.aborted) {
      stopReason = "aborted";
    } else {
      stopReason = "error";
      errorMessage = error instanceof Error ? error.message : String(error);
    }
  }
  if (signal.aborted && stopReason !== "aborted") stopReason = "aborted";
  if (!sawFinish && stopReason !== "aborted" && stopReason !== "error") {
    stopReason = "error";
    errorMessage = "provider stream ended without a finish event";
  }

  const toolCalls: ToolCall[] = [];
  for (const index of [...partialCalls.keys()].sort((a, b) => a - b)) {
    const partial = partialCalls.get(index) as PartialToolCall;
    let args: Record<string, unknown> = {};
    let rawArguments: string | undefined;
    const argumentText = partial.args === "" ? "{}" : partial.args;
    try {
      const parsed: unknown = JSON.parse(argumentText);
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
        args = parsed as Record<string, unknown>;
      } else {
        rawArguments = argumentText;
      }
    } catch {
      rawArguments = argumentText;
    }
    const call: ToolCall = {
      id: partial.id === "" ? `call_${index}` : partial.id,
      name: partial.name,
      arguments: args,
    };
    if (rawArguments !== undefined) call.rawArguments = rawArguments;
    toolCalls.push(call);
  }

  const message: AssistantMessage = {
    role: "assistant",
    text,
    toolCalls,
    stopReason,
    ts: Date.now(),
  };
  if (thinking !== "") message.thinking = thinking;
  if (thinkingSignature !== "") message.thinkingSignature = thinkingSignature;
  if (usage !== undefined) message.usage = usage;
  if (errorMessage !== undefined) message.errorMessage = errorMessage;
  return message;
}
