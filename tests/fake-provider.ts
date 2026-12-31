import type { Provider, ProviderEvent, StreamRequest } from "../src/providers/types.ts";
import type { StopReason, StreamUsage } from "../src/types.ts";

export interface FakeToolCallSpec {
  id?: string;
  name: string;
  /** Object -> JSON text split into two argument deltas; string -> used raw. */
  arguments: unknown;
}

export interface FakeResponse {
  text?: string;
  textChunks?: string[];
  toolCalls?: FakeToolCallSpec[];
  stopReason?: StopReason;
  /** Fixed usage, or computed from the request that was received. */
  usage?: StreamUsage | ((request: StreamRequest) => StreamUsage);
  errorMessage?: string;
  /** Artificial delay before streaming chunks, for timing tests. */
  delayMs?: number;
}

/** Scripted Provider: records every request and plays one queued response per call. */
export class FakeProvider implements Provider {
  readonly requests: StreamRequest[] = [];
  private readonly queue: FakeResponse[] = [];
  private callCounter = 0;

  enqueue(response: FakeResponse): this {
    this.queue.push(response);
    return this;
  }

  enqueueText(text: string, extra: Partial<FakeResponse> = {}): this {
    return this.enqueue({ text, ...extra });
  }

  enqueueToolCalls(toolCalls: FakeToolCallSpec[], extra: Partial<FakeResponse> = {}): this {
    return this.enqueue({ toolCalls, ...extra });
  }

  get remaining(): number {
    return this.queue.length;
  }

  async *stream(request: StreamRequest, signal: AbortSignal): AsyncIterable<ProviderEvent> {
    this.requests.push(request);
    const response = this.queue.shift();
    if (response === undefined) throw new Error("FakeProvider: no scripted response left");
    const usage = typeof response.usage === "function" ? response.usage(request) : response.usage;

    yield { type: "start" };
    if (response.delayMs !== undefined && response.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, response.delayMs));
    }

    const chunks = response.textChunks ?? (response.text !== undefined && response.text !== "" ? [response.text] : []);
    for (const chunk of chunks) {
      if (signal.aborted) {
        yield { type: "finish", stopReason: "aborted" };
        return;
      }
      yield { type: "text_delta", delta: chunk };
    }

    if (response.errorMessage !== undefined) {
      yield {
        type: "finish",
        stopReason: response.stopReason ?? "error",
        errorMessage: response.errorMessage,
        usage,
      };
      return;
    }

    if (response.toolCalls !== undefined) {
      for (let i = 0; i < response.toolCalls.length; i += 1) {
        const spec = response.toolCalls[i] as FakeToolCallSpec;
        const id = spec.id ?? `call_${(this.callCounter += 1)}`;
        const raw = typeof spec.arguments === "string" ? spec.arguments : JSON.stringify(spec.arguments ?? {});
        yield { type: "toolcall_start", index: i, id, name: spec.name };
        const mid = Math.floor(raw.length / 2);
        if (mid > 0) yield { type: "toolcall_delta", index: i, argsDelta: raw.slice(0, mid) };
        if (raw.length - mid > 0) yield { type: "toolcall_delta", index: i, argsDelta: raw.slice(mid) };
        yield { type: "toolcall_end", index: i };
      }
    }

    yield {
      type: "finish",
      stopReason: response.stopReason ?? (response.toolCalls !== undefined ? "tool_calls" : "end_turn"),
      usage,
    };
  }
}
