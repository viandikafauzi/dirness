import type { Config, ProviderConfig } from "../config/types.ts";
import type { SecretStore } from "../config/secrets.ts";
import { affinityHeaders } from "./affinity.ts";
import type { ModelLimits } from "./model-limits.ts";

export interface ProviderReachability {
  ok: boolean;
  status?: number;
  error?: string;
}

export interface ProviderModelList {
  ok: boolean;
  models: string[];
  /** Model limits reported by the provider; present when at least one model carries them. */
  limits?: Record<string, ModelLimits>;
  error?: string;
}

export interface NetworkCheckOptions {
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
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

function providerAuthHeaders(profile: ProviderConfig, apiKey: string, sessionPrefix: string): Record<string, string> {
  const headers: Record<string, string> = {};
  if (profile.kind === "anthropic") {
    headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
  } else {
    headers.authorization = `Bearer ${apiKey}`;
  }
  Object.assign(headers, affinityHeaders(profile.base_url, `${sessionPrefix}-${Date.now()}`));
  return headers;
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
  const headers = providerAuthHeaders(profile, apiKey, "doctor");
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

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/**
 * Extract context/output limits from one `/models` entry. Opencode returns
 * `limit: { context, output }`; common OpenAI-compatible payloads use
 * `context_length`/`max_output_tokens`/`max_completion_tokens` or
 * `top_provider.max_completion_tokens`. Both numbers must be present.
 */
function modelLimitsFromEntry(entry: Record<string, unknown>): ModelLimits | undefined {
  const limit = recordOf(entry.limit);
  const topProvider = recordOf(entry.top_provider);
  const contextWindow =
    positiveInt(limit?.context) ??
    positiveInt(limit?.context_length) ??
    positiveInt(entry.context_length) ??
    positiveInt(entry.context_window);
  const maxOutputTokens =
    positiveInt(limit?.output) ??
    positiveInt(limit?.max_output_tokens) ??
    positiveInt(entry.max_output_tokens) ??
    positiveInt(entry.max_completion_tokens) ??
    positiveInt(topProvider?.max_completion_tokens);
  if (contextWindow === undefined || maxOutputTokens === undefined) return undefined;
  return { contextWindow, maxOutputTokens };
}

function parseModelEntries(payload: unknown): { models: string[]; limits: Record<string, ModelLimits> } {
  let entries: unknown[] = [];
  if (Array.isArray(payload)) {
    entries = payload;
  } else if (typeof payload === "object" && payload !== null) {
    const record = payload as Record<string, unknown>;
    if (Array.isArray(record.data)) entries = record.data;
    else if (Array.isArray(record.models)) entries = record.models;
  }
  const ids: string[] = [];
  const limits: Record<string, ModelLimits> = {};
  for (const entry of entries) {
    if (typeof entry === "string") {
      const id = entry.trim();
      if (id !== "") ids.push(id);
      continue;
    }
    if (typeof entry === "object" && entry !== null) {
      const record = entry as Record<string, unknown>;
      const candidate = typeof record.id === "string" ? record.id : typeof record.name === "string" ? record.name : undefined;
      if (candidate === undefined || candidate.trim() === "") continue;
      const id = candidate.trim();
      ids.push(id);
      const modelLimits = modelLimitsFromEntry(record);
      if (modelLimits !== undefined) limits[id] = modelLimits;
    }
  }
  return { models: [...new Set(ids)].sort((a, b) => a.localeCompare(b)), limits };
}

/**
 * List the models the provider exposes via GET <base>/models (the same
 * endpoint and auth headers as doctor). Supports OpenAI's `{ data: [{ id }] }`,
 * `{ models: [...] }`, and a bare array; returns sorted unique ids.
 */
export async function listProviderModels(
  profile: ProviderConfig,
  apiKey: string,
  options: NetworkCheckOptions = {},
): Promise<ProviderModelList> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 10000;
  const base = profile.base_url.replace(/\/+$/, "");
  const headers = providerAuthHeaders(profile, apiKey, "models");
  const timer = timeoutController(timeoutMs);
  try {
    const response = await fetchImpl(`${base}/models`, { method: "GET", headers, signal: timer.signal });
    let text = "";
    try {
      text = await response.text();
    } catch {
      text = "";
    }
    if (response.status === 401 || response.status === 403) {
      return { ok: false, models: [], error: `HTTP ${response.status}: authentication rejected` };
    }
    if (!response.ok) {
      const detail = text.replace(/\s+/g, " ").trim().slice(0, 200);
      return {
        ok: false,
        models: [],
        error: `HTTP ${response.status}${detail === "" ? "" : `: ${sanitize(detail, apiKey)}`}`,
      };
    }
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      return { ok: false, models: [], error: "models response was not JSON" };
    }
    const { models, limits } = parseModelEntries(payload);
    if (models.length === 0) return { ok: false, models: [], error: "no models returned" };
    return Object.keys(limits).length === 0 ? { ok: true, models } : { ok: true, models, limits };
  } catch (error) {
    const message = timer.timedOut() ? `timed out after ${timeoutMs}ms` : messageOf(error);
    return { ok: false, models: [], error: sanitize(message, apiKey) };
  } finally {
    timer.clear();
  }
}

/** List models for the agent's configured provider profile. */
export async function listAgentModels(
  config: Config,
  secrets: SecretStore,
  options: NetworkCheckOptions = {},
): Promise<ProviderModelList> {
  const profile = config.providers[config.agent.provider];
  if (profile === undefined) {
    return {
      ok: false,
      models: [],
      error: `provider "${config.agent.provider}" is not configured (add [providers.${config.agent.provider}] to config.toml)`,
    };
  }
  let apiKey = "";
  if (profile.api_key !== "") {
    const value = secrets.get(profile.api_key);
    if (value === undefined || value === "") {
      return { ok: false, models: [], error: `missing secret "${profile.api_key}" for provider "${profile.name}"` };
    }
    apiKey = value;
  }
  return listProviderModels(profile, apiKey, options);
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
