import type { ProviderConfig } from "../config/types.ts";
import { affinityHeaders } from "./affinity.ts";

export interface ProviderReachability {
  ok: boolean;
  status?: number;
  error?: string;
}

export interface NetworkCheckOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sanitize(message: string, secret: string): string {
  if (secret === "") return message;
  return message.split(secret).join("[redacted]");
}

function timeoutController(timeoutMs: number): { signal: AbortSignal; clear: () => void; timedOut: () => boolean } {
  const controller = new AbortController();
  let fired = false;
  const timer = setTimeout(() => {
    fired = true;
    controller.abort();
  }, timeoutMs);
  return {
    signal: controller.signal,
    clear: () => clearTimeout(timer),
    timedOut: () => fired,
  };
}

/**
 * Provider reachability check for `dirness doctor --network`: GET <base>/models
 * with the profile's auth headers. 2xx/3xx/404/405 count as reachable; 401/403
 * is an auth failure; 5xx and network errors are failures. The API key never
 * appears in returned errors.
 */
export async function checkProviderReachability(
  profile: ProviderConfig,
  apiKey: string,
  options: NetworkCheckOptions = {},
): Promise<ProviderReachability> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10000;
  const base = profile.base_url.replace(/\/+$/, "");
  const headers: Record<string, string> = {};
  if (profile.kind === "anthropic") {
    headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
  } else {
    headers.authorization = `Bearer ${apiKey}`;
  }
  Object.assign(headers, affinityHeaders(profile.base_url, `doctor-${Date.now()}`));
  const timer = timeoutController(timeoutMs);
  try {
    const response = await fetchImpl(`${base}/models`, {
      method: "GET",
      headers,
      signal: timer.signal,
    });
    let detail = "";
    try {
      const text = await response.text();
      if (text !== "" && text.length <= 200) detail = text.replace(/\s+/g, " ").trim();
    } catch {
      detail = "";
    }
    if (response.status === 401 || response.status === 403) {
      return { ok: false, status: response.status, error: `HTTP ${response.status}: authentication rejected` };
    }
    if (response.status >= 500) {
      return {
        ok: false,
        status: response.status,
        error: `HTTP ${response.status}${detail === "" ? "" : `: ${sanitize(detail, apiKey)}`}`,
      };
    }
    return { ok: true, status: response.status };
  } catch (error) {
    const message = timer.timedOut() ? `timed out after ${timeoutMs}ms` : messageOf(error);
    return { ok: false, error: sanitize(message, apiKey) };
  } finally {
    timer.clear();
  }
}

export interface TelegramTokenCheck {
  ok: boolean;
  username?: string;
  error?: string;
}

/** Validate the Telegram bot token with getMe; the token never appears in errors. */
export async function checkTelegramToken(
  token: string,
  options: NetworkCheckOptions & { baseUrl?: string } = {},
): Promise<TelegramTokenCheck> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10000;
  const base = (options.baseUrl ?? "https://api.telegram.org").replace(/\/+$/, "");
  const timer = timeoutController(timeoutMs);
  try {
    const response = await fetchImpl(`${base}/bot${token}/getMe`, {
      method: "GET",
      signal: timer.signal,
    });
    let payload: { ok?: boolean; description?: string; result?: { username?: string } } = {};
    try {
      payload = (await response.json()) as typeof payload;
    } catch {
      payload = {};
    }
    if (!response.ok || payload.ok === false) {
      const description =
        typeof payload.description === "string" && payload.description !== ""
          ? payload.description
          : `HTTP ${response.status}`;
      return { ok: false, error: sanitize(description, token) };
    }
    const result: TelegramTokenCheck = { ok: true };
    if (typeof payload.result?.username === "string") result.username = payload.result.username;
    return result;
  } catch (error) {
    const message = timer.timedOut() ? `timed out after ${timeoutMs}ms` : messageOf(error);
    return { ok: false, error: sanitize(message, token) };
  } finally {
    timer.clear();
  }
}
