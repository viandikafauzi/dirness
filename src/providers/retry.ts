// Pre-delta retry wrapper: retries only failures that happen before any text
// or tool event has been yielded. Retries 408, 409, 429, 5xx, and network
// failures, up to 3 times with 1s/2s/4s waits (Retry-After honored, <= 30s).

import { sleep } from "../platform/timers.ts";
import { ProviderHttpError } from "./errors.ts";
import type { Provider } from "./types.ts";

export interface RetryPolicyOptions {
  maxRetries?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  onRetry?: (info: { attempt: number; delayMs: number; error: unknown }) => void;
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 409 || status === 429 || (status >= 500 && status <= 599);
}

function isRetryable(error: unknown): boolean {
  if (error instanceof ProviderHttpError) return isRetryableStatus(error.status);
  if (error instanceof TypeError) return true; // fetch network failures
  return false;
}

export function withRetry(provider: Provider, options: RetryPolicyOptions = {}): Provider {
  const maxRetries = options.maxRetries ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 1000;
  const maxDelayMs = options.maxDelayMs ?? 30_000;
  const sleepFn = options.sleep ?? sleep;

  const delayFor = (error: unknown, attempt: number): number => {
    if (error instanceof ProviderHttpError && error.retryAfterMs !== undefined) {
      return Math.min(error.retryAfterMs, maxDelayMs);
    }
    return Math.min(baseDelayMs * 2 ** attempt, maxDelayMs);
  };

  return {
    async *stream(request, signal) {
      let attempt = 0;
      for (;;) {
        let sawOutput = false;
        try {
          for await (const event of provider.stream(request, signal)) {
            if (event.type !== "start" && event.type !== "finish") sawOutput = true;
            yield event;
          }
          return;
        } catch (error) {
          if (signal.aborted) throw error;
          if (sawOutput || attempt >= maxRetries || !isRetryable(error)) throw error;
          const delayMs = delayFor(error, attempt);
          attempt += 1;
          options.onRetry?.({ attempt, delayMs, error });
          await sleepFn(delayMs, signal);
          if (signal.aborted) throw error;
        }
      }
    },
  };
}
