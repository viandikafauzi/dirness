import { describe, expect, test } from "bun:test";
import { createAnthropicProvider } from "../src/providers/anthropic.ts";
import { affinityHeaders, isOpencodeBaseUrl } from "../src/providers/affinity.ts";
import { streamAssistant } from "../src/loop/stream.ts";
import { ProviderHttpError } from "../src/providers/errors.ts";
import { createOpenAIProvider } from "../src/providers/openai.ts";
import { withRetry } from "../src/providers/retry.ts";
import type { Provider, ProviderEvent, StreamRequest } from "../src/providers/types.ts";
import { TurnRunner } from "../src/loop/run-turn.ts";
import { createLogger } from "../src/platform/log.ts";
import { loadEntries } from "../src/sessions/store.ts";
import { bindCliSession, makeHarness } from "./harness.ts";

interface CapturedRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

type Handler = (body: unknown, index: number) => Response | Promise<Response>;

async function withServer(
  handler: Handler,
  run: (baseUrl: string, captured: CapturedRequest[]) => Promise<void>,
): Promise<void> {
  const captured: CapturedRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const text = await request.text();
      const headers: Record<string, string> = {};
      request.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      const body: unknown = text === "" ? null : JSON.parse(text);
      captured.push({ method: request.method, path: url.pathname, headers, body });
      return handler(body, captured.length - 1);
    },
  });
  try {
    await run(`http://127.0.0.1:${server.port}`, captured);
  } finally {
    await server.stop(true);
  }
}

async function collect(
  provider: Provider,
  request: StreamRequest,
  signal: AbortSignal = new AbortController().signal,
): Promise<ProviderEvent[]> {
  const events: ProviderEvent[] = [];
  for await (const event of provider.stream(request, signal)) events.push(event);
  return events;
}

const sampleTools = [
  {
    name: "bash",
    description: "Run a command.",
    parameters: {
      type: "object",
      properties: { command: { type: "string" } },
      required: ["command"],
    },
  },
];

function sampleRequest(): StreamRequest {
  return {
    model: "test-model",
    system: "You are dirness.",
    messages: [
      { role: "user", text: "hi" },
      {
        role: "assistant",
        text: "",
        toolCalls: [{ id: "call_1", name: "bash", arguments: '{"command":"echo hi"}' }],
      },
      { role: "toolResult", toolCallId: "call_1", toolName: "bash", content: "hi\n", isError: false },
    ],
    tools: sampleTools,
    maxOutputTokens: 256,
  };
}

function sseResponse(events: string[]): Response {
  const body = events.map((line) => `${line}\n\n`).join("");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

function textDeltas(events: ProviderEvent[]): string[] {
  return events.filter((event): event is Extract<ProviderEvent, { type: "text_delta" }> => event.type === "text_delta").map(
    (event) => event.delta,
  );
}

function finishEvent(events: ProviderEvent[]): Extract<ProviderEvent, { type: "finish" }> {
  const finish = events.find((event): event is Extract<ProviderEvent, { type: "finish" }> => event.type === "finish");
  if (finish === undefined) throw new Error("no finish event");
  return finish;
}

describe("OpenCode affinity header", () => {
  test("only opencode.ai hosts get x-opencode-session", () => {
    expect(isOpencodeBaseUrl("https://opencode.ai/zen/go/v1")).toBe(true);
    expect(isOpencodeBaseUrl("https://api.opencode.ai/v1")).toBe(true);
    expect(isOpencodeBaseUrl("https://example.com/v1")).toBe(false);
    expect(affinityHeaders("https://opencode.ai/zen/go/v1", "s_abc")).toEqual({ "x-opencode-session": "s_abc" });
    expect(affinityHeaders("https://example.com/v1", "s_abc")).toEqual({});
    const fallback = affinityHeaders("https://opencode.ai/zen/go/v1", undefined);
    expect(Object.keys(fallback)).toEqual(["x-opencode-session"]);
    expect(fallback["x-opencode-session"]).toMatch(/^oneshot_/);
  });
});

describe("OpenAI-compatible adapter", () => {
  test("thinking level sends reasoning_effort; off omits it", async () => {
    await withServer(
      () => sseResponse(['data: {"choices":[{"delta":{},"finish_reason":"stop"}]}', "data: [DONE]"]),
      async (baseUrl, captured) => {
        const provider = createOpenAIProvider({ name: "test-openai", baseUrl, apiKey: "k" });
        await collect(provider, { ...sampleRequest(), thinking: "medium" });
        await collect(provider, { ...sampleRequest(), thinking: "off" });
        const medium = captured[0]?.body as Record<string, unknown>;
        const off = captured[1]?.body as Record<string, unknown>;
        expect(medium.reasoning_effort).toBe("medium");
        expect("reasoning_effort" in off).toBe(false);
      },
    );
  });

  test("parses text, streamed tool-call arguments, finish reason, and usage", async () => {
    await withServer(
      () =>
        sseResponse([
          'data: {"choices":[{"delta":{"content":"Hel"}}]}',
          'data: {"choices":[{"delta":{"content":"lo"}}]}',
          'data: {"choices":[{"delta":null}],"usage":null}',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_9","function":{"name":"bash","arguments":"{\\"comm"}}]}}]}',
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"and\\":\\"ls\\"}"}}]}}]}',
          'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
          'data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":7,"prompt_tokens_details":{"cached_tokens":3}}}',
          "data: [DONE]",
        ]),
      async (baseUrl, captured) => {
        const provider = createOpenAIProvider({ name: "test-openai", baseUrl, apiKey: "test-key" });
        const events = await collect(provider, sampleRequest());

        expect(textDeltas(events)).toEqual(["Hel", "lo"]);
        const start = events.find((event) => event.type === "toolcall_start");
        expect(start).toEqual({ type: "toolcall_start", index: 0, id: "call_9", name: "bash" });
        const deltas = events.filter(
          (event): event is Extract<ProviderEvent, { type: "toolcall_delta" }> => event.type === "toolcall_delta",
        );
        expect(deltas.map((event) => event.argsDelta).join("")).toBe('{"command":"ls"}');
        expect(events.some((event) => event.type === "toolcall_end" && event.index === 0)).toBe(true);
        expect(finishEvent(events).stopReason).toBe("tool_calls");
        expect(finishEvent(events).usage).toEqual({
          inputTokens: 11,
          outputTokens: 7,
          cacheReadTokens: 3,
        });

        expect(captured).toHaveLength(1);
        const request = captured[0] as CapturedRequest;
        expect(request.path).toBe("/chat/completions");
        expect(request.headers.authorization).toBe("Bearer test-key");
        const body = request.body as Record<string, unknown>;
        expect(body.model).toBe("test-model");
        expect(body.stream).toBe(true);
        expect(body.stream_options).toEqual({ include_usage: true });
        expect(body.tool_choice).toBe("auto");
        expect(body.max_tokens).toBe(256);
        const messages = body.messages as Array<Record<string, unknown>>;
        expect(messages[0]).toEqual({ role: "system", content: "You are dirness." });
        expect(messages[1]).toEqual({ role: "user", content: "hi" });
        expect(messages[2]?.role).toBe("assistant");
        expect(messages[2]?.content).toBeNull();
        expect(Array.isArray(messages[2]?.tool_calls)).toBe(true);
        expect(messages[3]).toEqual({ role: "tool", tool_call_id: "call_1", content: "hi\n" });
        const tools = body.tools as Array<{ type: string; function: { name: string } }>;
        expect(tools[0]?.type).toBe("function");
        expect(tools[0]?.function.name).toBe("bash");
      },
    );
  });
});

describe("Anthropic adapter", () => {
  test("thinking deltas and signature are stored and replayed before tool use", async () => {
    await withServer(
      () =>
        sseResponse([
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking"}}',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hmm"}}',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig123"}}',
          'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
          'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Hi"}}',
          'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}',
          'event: message_stop\ndata: {"type":"message_stop"}',
        ]),
      async (baseUrl, captured) => {
        const provider = createAnthropicProvider({ name: "t", baseUrl, apiKey: "k", promptCache: true });
        const message = await streamAssistant(
          provider,
          { ...sampleRequest(), messages: [{ role: "user", text: "hi" }] },
          new AbortController().signal,
        );
        expect(message.thinking).toBe("hmm");
        expect(message.thinkingSignature).toBe("sig123");
        expect(message.text).toBe("Hi");

        await collect(provider, {
          ...sampleRequest(),
          messages: [
            { role: "user", text: "hi" },
            {
              role: "assistant",
              text: "",
              toolCalls: [{ id: "call_1", name: "bash", arguments: '{"command":"ls"}' }],
              thinking: "hmm",
              thinkingSignature: "sig123",
            },
            { role: "toolResult", toolCallId: "call_1", toolName: "bash", content: "x", isError: false },
          ],
        });
        const body = captured[1]?.body as {
          messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
        };
        expect(body.messages[1]?.content[0]).toEqual({ type: "thinking", thinking: "hmm", signature: "sig123" });
        expect(body.messages[1]?.content[1]?.type).toBe("tool_use");
      },
    );
  });

  test("thinking level sets an enabled budget clamped below max_tokens", async () => {
    await withServer(
      () =>
        sseResponse([
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}',
          'event: message_stop\ndata: {"type":"message_stop"}',
        ]),
      async (baseUrl, captured) => {
        const provider = createAnthropicProvider({
          name: "test-anthropic",
          baseUrl,
          apiKey: "k",
          promptCache: true,
        });
        await collect(provider, { ...sampleRequest(), maxOutputTokens: 8192, thinking: "medium" });
        await collect(provider, { ...sampleRequest(), maxOutputTokens: 8192, thinking: "high" });
        await collect(provider, { ...sampleRequest(), maxOutputTokens: 2000, thinking: "high" });
        await collect(provider, { ...sampleRequest(), maxOutputTokens: 8192, thinking: "off" });
        const medium = captured[0]?.body as { thinking?: unknown };
        expect(medium.thinking).toEqual({ type: "enabled", budget_tokens: 4096 });
        expect((captured[1]?.body as { thinking?: { budget_tokens: number } }).thinking?.budget_tokens).toBe(7168);
        expect((captured[2]?.body as Record<string, unknown>).thinking).toBeUndefined();
        expect((captured[3]?.body as Record<string, unknown>).thinking).toBeUndefined();
      },
    );
  });

  test("parses text, tool use, stop reason, usage, and sends a cached system block", async () => {
    await withServer(
      () =>
        sseResponse([
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":12,"cache_read_input_tokens":4,"cache_creation_input_tokens":2}}}',
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}',
          'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"bash"}}',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"command\\":\\"pwd\\"}"}}',
          'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":9}}',
          'event: message_stop\ndata: {"type":"message_stop"}',
        ]),
      async (baseUrl, captured) => {
        const provider = createAnthropicProvider({
          name: "test-anthropic",
          baseUrl,
          apiKey: "test-key",
          promptCache: true,
        });
        const events = await collect(provider, sampleRequest());

        expect(textDeltas(events)).toEqual(["Hi"]);
        expect(events.some((event) => event.type === "toolcall_start" && event.id === "toolu_1")).toBe(true);
        const toolDelta = events.find((event) => event.type === "toolcall_delta");
        expect(toolDelta).toEqual({ type: "toolcall_delta", index: 1, argsDelta: '{"command":"pwd"}' });
        expect(events.some((event) => event.type === "toolcall_end" && event.index === 1)).toBe(true);
        const finish = finishEvent(events);
        expect(finish.stopReason).toBe("tool_calls");
        expect(finish.usage).toEqual({
          inputTokens: 12,
          outputTokens: 9,
          cacheReadTokens: 4,
          cacheWriteTokens: 2,
        });

        const request = captured[0] as CapturedRequest;
        expect(request.path).toBe("/messages");
        expect(request.headers["x-api-key"]).toBe("test-key");
        expect(request.headers["anthropic-version"]).toBe("2023-06-01");
        const body = request.body as Record<string, unknown>;
        expect(body.model).toBe("test-model");
        expect(body.stream).toBe(true);
        expect(body.max_tokens).toBe(256);
        const system = body.system as Array<{ type: string; text: string; cache_control?: { type: string } }>;
        expect(system).toHaveLength(1);
        expect(system[0]?.text).toBe("You are dirness.");
        expect(system[0]?.cache_control).toEqual({ type: "ephemeral" });

        const messages = body.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
        expect(messages[0]).toEqual({ role: "user", content: [{ type: "text", text: "hi" }] });
        expect(messages[1]?.role).toBe("assistant");
        expect(messages[1]?.content).toEqual([
          { type: "tool_use", id: "call_1", name: "bash", input: { command: "echo hi" } },
        ]);
        expect(messages[2]).toEqual({
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "call_1", content: "hi\n" }],
        });
        const tools = body.tools as Array<{ name: string; input_schema: unknown }>;
        expect(tools[0]?.name).toBe("bash");
        expect(tools[0]?.input_schema).toEqual(sampleTools[0]?.parameters);
      },
    );
  });

  test("omits cache_control when prompt_cache is false", async () => {
    await withServer(
      () =>
        sseResponse([
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":1}}}',
          'event: message_stop\ndata: {"type":"message_stop"}',
        ]),
      async (baseUrl, captured) => {
        const provider = createAnthropicProvider({
          name: "test-anthropic",
          baseUrl,
          apiKey: "k",
          promptCache: false,
        });
        await collect(provider, sampleRequest());
        const body = (captured[0] as CapturedRequest).body as {
          system: Array<{ cache_control?: unknown }>;
        };
        expect(body.system[0]?.cache_control).toBeUndefined();
      },
    );
  });
});

describe("pre-delta retry", () => {
  test("429 with Retry-After then success: one retry, turn events complete", async () => {
    let attempts = 0;
    await withServer(
      () => {
        attempts += 1;
        if (attempts === 1) {
          return new Response("rate limited", { status: 429, headers: { "retry-after": "0" } });
        }
        return sseResponse([
          'data: {"choices":[{"delta":{"content":"ok"}}]}',
          'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
          "data: [DONE]",
        ]);
      },
      async (baseUrl, captured) => {
        const provider = withRetry(createOpenAIProvider({ name: "retry-profile", baseUrl, apiKey: "k" }));
        const events = await collect(provider, sampleRequest());
        expect(attempts).toBe(2);
        expect(captured).toHaveLength(2);
        expect(textDeltas(events)).toEqual(["ok"]);
        expect(finishEvent(events).stopReason).toBe("end_turn");
      },
    );
  });

  test("three 500s end with an error naming the profile", async () => {
    let attempts = 0;
    await withServer(
      () => {
        attempts += 1;
        return new Response("upstream exploded", { status: 500 });
      },
      async (baseUrl) => {
        const provider = withRetry(createOpenAIProvider({ name: "broken-profile", baseUrl, apiKey: "k" }), {
          baseDelayMs: 1,
          maxDelayMs: 5,
        });
        let failure: unknown;
        try {
          await collect(provider, sampleRequest());
        } catch (error) {
          failure = error;
        }
        expect(failure).toBeInstanceOf(ProviderHttpError);
        expect((failure as ProviderHttpError).message).toContain("broken-profile");
        expect((failure as ProviderHttpError).message).toContain("500");
        expect(attempts).toBe(4);
      },
    );
  });

  test("no retry after a text delta; streamAssistant stores the partial text as an error", async () => {
    let attempts = 0;
    await withServer(
      () => {
        attempts += 1;
        return new Response(
          [
            'data: {"choices":[{"delta":{"content":"partial"}}]}',
            "",
            "data: {broken json",
            "",
          ].join("\n"),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      },
      async (baseUrl) => {
        const provider = withRetry(createOpenAIProvider({ name: "stream-profile", baseUrl, apiKey: "k" }));
        let failure: unknown;
        try {
          await collect(provider, sampleRequest());
        } catch (error) {
          failure = error;
        }
        expect(failure).toBeInstanceOf(Error);
        expect(attempts).toBe(1);
      },
    );
  });
});

// keep no unused type imports

describe("real adapter through the loop", () => {
  test("an error after a text delta stores partial assistant text with stopReason error", async () => {
    await withServer(
      () =>
        new Response(
          ['data: {"choices":[{"delta":{"content":"partial"}}]}', "", "data: {broken json", ""].join("\n"),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
      async (baseUrl) => {
        const h = await makeHarness();
        try {
          const sessionId = bindCliSession(h);
          const provider = withRetry(createOpenAIProvider({ name: "stream-profile", baseUrl, apiKey: "k" }));
          const runner = new TurnRunner({
            db: h.db,
            config: h.config,
            paths: h.paths,
            logger: createLogger({ level: "error", write: () => undefined }),
            provider,
            ask: async () => "allow_once",
            modelLimits: h.modelLimits,
          });
          const result = await runner.run({ sessionId, text: "hi", signal: new AbortController().signal });
          expect(result.stopReason).toBe("error");
          expect(result.text).toBe("partial");
          const entries = loadEntries(h.db, sessionId);
          const assistant = entries.at(-1)?.data as { role?: string; text?: string; stopReason?: string };
          expect(assistant.role).toBe("assistant");
          expect(assistant.text).toBe("partial");
          expect(assistant.stopReason).toBe("error");
        } finally {
          await h.cleanup();
        }
      },
    );
  });
});
