// Provider HTTP errors and header parsing.

export class ProviderHttpError extends Error {
  constructor(
    readonly profile: string,
    readonly status: number,
    readonly retryAfterMs: number | undefined,
    detail: string,
  ) {
    const trimmed = detail.replace(/\s+/g, " ").trim().slice(0, 300);
    super(`${profile}: HTTP ${status}${trimmed === "" ? "" : `: ${trimmed}`}`);
    this.name = "ProviderHttpError";
  }
}

/** Retry-After / Retry-After-Ms, capped at 30 seconds. */
export function parseRetryAfter(headers: Headers): number | undefined {
  const ms = headers.get("retry-after-ms");
  if (ms !== null) {
    const value = Number(ms);
    if (Number.isFinite(value) && value >= 0) return Math.min(value, 30_000);
  }
  const raw = headers.get("retry-after");
  if (raw !== null) {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 30_000);
    const date = Date.parse(raw);
    if (!Number.isNaN(date)) return Math.max(0, Math.min(date - Date.now(), 30_000));
  }
  return undefined;
}

export async function providerHttpError(profile: string, response: Response): Promise<ProviderHttpError> {
  let detail = "";
  try {
    detail = await response.text();
  } catch {
    detail = "";
  }
  return new ProviderHttpError(profile, response.status, parseRetryAfter(response.headers), detail);
}
