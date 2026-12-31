import type { StreamUsage } from "../types.ts";
import type { Provider, ProviderEvent, ProviderMessage, StreamRequest } from "./types.ts";
import { affinityHeaders } from "./affinity.ts";
import { providerHttpError } from "./errors.ts";
import { readSse } from "./sse.ts";

export interface AnthropicProviderOptions {
  name: string;
  baseUrl: string;
  apiKey: string;
  promptCache: boolean;
}

interface AnthropicStreamEvent {
  type?: string;
  index?: number;
  message?: {
    usage?: {
      input_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
    };
  };
  content_block?: { type?: string; id?: string; name?: string };
  delta?: {
    type?: string;
    text?: string;
    thinking?: string;
    signature?: string;
    partial_json?: string;
    stop_reason?: string | null;
  };
  usage?: { output_tokens?: number; input_tokens?: number };
  error?: { type?: string; message?: string };
}

type AnthropicBlock = Record<string, unknown>;
interface AnthropicMessage {
  role: "user" | "assistant";
  content: AnthropicBlock[];
}

function mapStopReason(reason: string | null | undefined): "end_turn" | "tool_calls" | "length" | "content_filter" {
  switch (reason) {
    case "tool_use":
      return "tool_calls";
    case "max_tokens":
      return "length";
    case "refusal":
      return "content_filter";
    case "end_turn":
    case "stop_sequence":
    default:
      return "end_turn";
  }
}

function parseToolInput(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw === "" ? "{}" : raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through
  }
  return {};
}

function toAnthropicMessages(messages: ProviderMessage[]): AnthropicMessage[] {
  const out: AnthropicMessage[] = [];
  const push = (role: "user" | "assistant", blocks: AnthropicBlock[]): void => {
    if (blocks.length === 0) return;
    const last = out[out.length - 1];
    if (last !== undefined && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: [...blocks] });
  };

  for (const message of messages) {
    if (message.role === "user") {
      push("user", [{ type: "text", text: message.text }]);
    } else if (message.role === "assistant") {
      const blocks: AnthropicBlock[] = [];
      // Anthropic requires signed thinking blocks to be replayed before tool use.
      if (
        message.thinking !== undefined &&
        message.thinking !== "" &&
        message.thinkingSignature !== undefined &&
        message.thinkingSignature !== ""
      ) {
        blocks.push({ type: "thinking", thinking: message.thinking, signature: message.thinkingSignature });
      }
      if (message.text !== "") blocks.push({ type: "text", text: message.text });
      for (const call of message.toolCalls) {
        blocks.push({
          type: "tool_use",
          id: call.id,
          name: call.name,
          input: parseToolInput(call.arguments),
        });
      }
      push("assistant", blocks);
    } else {
      const block: AnthropicBlock = {
        type: "tool_result",
        tool_use_id: message.toolCallId,
        content: message.content,
      };
      if (message.isError) block.is_error = true;
      push("user", [block]);
    }
  }
  return out;
}

function buildBody(options: AnthropicProviderOptions, request: StreamRequest): Record<string, unknown> {
  const systemBlock: Record<string, unknown> = { type: "text", text: request.system };
  if (options.promptCache) systemBlock.cache_control = { type: "ephemeral" };

  const body: Record<string, unknown> = {
    model: request.model,
    system: [systemBlock],
    messages: toAnthropicMessages(request.messages),
    max_tokens: request.maxOutputTokens,
    stream: true,
  };
  if (request.tools.length > 0) {
    body.tools = request.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      input_schema: tool.parameters,
    }));
  }
  if (request.thinking !== undefined && request.thinking !== "off") {
    const budgets = { low: 1024, medium: 4096, high: 8192 } as const;
    // Anthropic requires max_tokens > budget_tokens and budget_tokens >= 1024.
    const budget = Math.min(budgets[request.thinking], request.maxOutputTokens - 1024);
    if (budget >= 1024) body.thinking = { type: "enabled", budget_tokens: budget };
  }
  return body;
}

export function createAnthropicProvider(options: AnthropicProviderOptions): Provider {
  return {
    stream: (request, signal) => streamAnthropic(options, request, signal),
  };
}

async function* streamAnthropic(
  options: AnthropicProviderOptions,
  request: StreamRequest,
  signal: AbortSignal,
): AsyncGenerator<ProviderEvent> {
  const url = `${options.baseUrl.replace(/\/+$/, "")}/messages`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": options.apiKey,
      "anthropic-version": "2023-06-01",
      ...affinityHeaders(options.baseUrl, request.sessionId),
    },
    body: JSON.stringify(buildBody(options, request)),
    signal,
  });
  if (!response.ok) throw await providerHttpError(options.name, response);

  yield { type: "start" };

  let stopReason: "end_turn" | "tool_calls" | "length" | "content_filter" = "end_turn";
  const usage: StreamUsage = {};
  const toolIndexes = new Set<number>();

  for await (const event of readSse(response)) {
    const data = event.data.trim();
    if (data === "") continue;
    let payload: AnthropicStreamEvent;
    try {
      payload = JSON.parse(data) as AnthropicStreamEvent;
    } catch {
      throw new Error(`${options.name}: invalid JSON in the response stream`);
    }
    const type = payload.type ?? event.event ?? "";

    switch (type) {
      case "message_start": {
        const u = payload.message?.usage;
        if (u !== undefined) {
          usage.inputTokens = u.input_tokens;
          usage.cacheReadTokens = u.cache_read_input_tokens;
          usage.cacheWriteTokens = u.cache_creation_input_tokens;
        }
        break;
      }
      case "content_block_start": {
        const block = payload.content_block;
        if (block?.type === "tool_use") {
          const index = payload.index ?? 0;
          toolIndexes.add(index);
          yield {
            type: "toolcall_start",
            index,
            id: block.id ?? `call_${index}`,
            name: block.name ?? "",
          };
        }
        break;
      }
      case "content_block_delta": {
        const delta = payload.delta;
        if (delta?.type === "text_delta" && typeof delta.text === "string" && delta.text !== "") {
          yield { type: "text_delta", delta: delta.text };
        } else if (delta?.type === "thinking_delta" && typeof delta.thinking === "string" && delta.thinking !== "") {
          yield { type: "thinking_delta", delta: delta.thinking };
        } else if (delta?.type === "signature_delta" && typeof delta.signature === "string" && delta.signature !== "") {
          yield { type: "thinking_signature", signature: delta.signature };
        } else if (
          delta?.type === "input_json_delta" &&
          typeof delta.partial_json === "string" &&
          delta.partial_json !== ""
        ) {
          yield { type: "toolcall_delta", index: payload.index ?? 0, argsDelta: delta.partial_json };
        }
        break;
      }
      case "content_block_stop": {
        const index = payload.index ?? 0;
        if (toolIndexes.has(index)) {
          toolIndexes.delete(index);
          yield { type: "toolcall_end", index };
        }
        break;
      }
      case "message_delta": {
        if (payload.delta?.stop_reason !== undefined && payload.delta.stop_reason !== null) {
          stopReason = mapStopReason(payload.delta.stop_reason);
        }
        if (payload.usage?.output_tokens !== undefined) usage.outputTokens = payload.usage.output_tokens;
        break;
      }
      case "error": {
        yield {
          type: "finish",
          stopReason: "error",
          errorMessage: `${options.name}: ${payload.error?.message ?? "stream error"}`,
        };
        return;
      }
      default:
        break;
    }
  }

  if (signal.aborted) {
    yield { type: "finish", stopReason: "aborted" };
    return;
  }
  yield { type: "finish", stopReason, usage };
}
