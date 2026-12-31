import type { StreamUsage } from "../types.ts";
import type { Provider, ProviderEvent, StreamRequest } from "./types.ts";
import { affinityHeaders } from "./affinity.ts";
import { providerHttpError } from "./errors.ts";
import { readSse } from "./sse.ts";

export interface OpenAIProviderOptions {
  name: string;
  baseUrl: string;
  apiKey: string;
}

interface OpenAIChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{
        index: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
  error?: { message?: string };
}

function mapFinishReason(reason: string | null | undefined): "end_turn" | "tool_calls" | "length" | "content_filter" {
  switch (reason) {
    case "tool_calls":
    case "function_call":
      return "tool_calls";
    case "length":
      return "length";
    case "content_filter":
      return "content_filter";
    default:
      return "end_turn";
  }
}

function toOpenAIMessages(request: StreamRequest): unknown[] {
  const messages: unknown[] = [{ role: "system", content: request.system }];
  for (const message of request.messages) {
    if (message.role === "user") {
      messages.push({ role: "user", content: message.text });
    } else if (message.role === "assistant") {
      const entry: Record<string, unknown> = {
        role: "assistant",
        content: message.text === "" ? null : message.text,
      };
      if (message.toolCalls.length > 0) {
        entry.tool_calls = message.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.arguments },
        }));
      }
      messages.push(entry);
    } else {
      messages.push({ role: "tool", tool_call_id: message.toolCallId, content: message.content });
    }
  }
  return messages;
}

function buildBody(request: StreamRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: request.model,
    messages: toOpenAIMessages(request),
    stream: true,
    max_tokens: request.maxOutputTokens,
    stream_options: { include_usage: true },
  };
  if (request.tools.length > 0) {
    body.tools = request.tools.map((tool) => ({
      type: "function",
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }));
    body.tool_choice = "auto";
  }
  if (request.thinking !== undefined && request.thinking !== "off") {
    body.reasoning_effort = request.thinking;
  }
  return body;
}

export function createOpenAIProvider(options: OpenAIProviderOptions): Provider {
  return {
    stream: (request, signal) => streamOpenAI(options, request, signal),
  };
}

async function* streamOpenAI(
  options: OpenAIProviderOptions,
  request: StreamRequest,
  signal: AbortSignal,
): AsyncGenerator<ProviderEvent> {
  const url = `${options.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${options.apiKey}`,
      ...affinityHeaders(options.baseUrl, request.sessionId),
    },
    body: JSON.stringify(buildBody(request)),
    signal,
  });
  if (!response.ok) throw await providerHttpError(options.name, response);

  yield { type: "start" };

  let finishReason: string | null = null;
  let usage: StreamUsage | undefined;
  const toolStates = new Map<number, { id: string; name: string; started: boolean }>();

  for await (const event of readSse(response)) {
    const data = event.data.trim();
    if (data === "") continue;
    if (data === "[DONE]") break;

    let chunk: OpenAIChunk;
    try {
      chunk = JSON.parse(data) as OpenAIChunk;
    } catch {
      throw new Error(`${options.name}: invalid JSON in the response stream`);
    }

    if (chunk.error !== undefined && chunk.error !== null) {
      yield {
        type: "finish",
        stopReason: "error",
        errorMessage: `${options.name}: ${chunk.error.message ?? "stream error"}`,
      };
      return;
    }

    if (chunk.usage !== undefined && chunk.usage !== null) {
      usage = {
        inputTokens: chunk.usage.prompt_tokens,
        outputTokens: chunk.usage.completion_tokens,
        cacheReadTokens: chunk.usage.prompt_tokens_details?.cached_tokens,
      };
    }

    const choice = chunk.choices?.[0];
    if (choice === undefined || choice === null) continue;
    if (typeof choice.finish_reason === "string") finishReason = choice.finish_reason;
    const delta = choice.delta;
    if (delta === undefined || delta === null) continue;

    if (typeof delta.reasoning_content === "string" && delta.reasoning_content !== "") {
      yield { type: "thinking_delta", delta: delta.reasoning_content };
    }
    if (typeof delta.content === "string" && delta.content !== "") {
      yield { type: "text_delta", delta: delta.content };
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const part of delta.tool_calls) {
        if (typeof part.index !== "number") continue;
        let state = toolStates.get(part.index);
        if (state === undefined) {
          state = { id: "", name: "", started: false };
          toolStates.set(part.index, state);
        }
        if (part.id !== undefined && part.id !== "") state.id = part.id;
        if (part.function?.name !== undefined && part.function.name !== "") state.name = part.function.name;
        const start = (): void => {
          state.started = true;
        };
        const startEvent = (): ProviderEvent => ({
          type: "toolcall_start",
          index: part.index,
          id: state.id === "" ? `call_${part.index}` : state.id,
          name: state.name,
        });
        if (!state.started && (state.id !== "" || state.name !== "")) {
          start();
          yield startEvent();
        }
        const argsDelta = part.function?.arguments;
        if (typeof argsDelta === "string" && argsDelta !== "") {
          if (!state.started) {
            start();
            yield startEvent();
          }
          yield { type: "toolcall_delta", index: part.index, argsDelta };
        }
      }
    }
  }

  if (signal.aborted) {
    yield { type: "finish", stopReason: "aborted" };
    return;
  }
  for (const index of [...toolStates.keys()].sort((a, b) => a - b)) {
    if (toolStates.get(index)?.started === true) yield { type: "toolcall_end", index };
  }

  yield { type: "finish", stopReason: mapFinishReason(finishReason), usage };
}
