import { describe, expect, test } from "bun:test";
import { SecretStore } from "../src/config/secrets.ts";
import { createDefaultConfig, type ProviderConfig } from "../src/config/types.ts";
import { listAgentModels, listProviderModels } from "../src/providers/network.ts";
import { lookupModelLimits, resolveListedModelLimits } from "../src/providers/model-limits.ts";

function profile(baseUrl: string, overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    name: "opencode-go",
    kind: "openai",
    base_url: baseUrl,
    api_key: "opencode_go",
    prompt_cache: false,
    options: {},
    ...overrides,
  };
}

describe("provider model listing", () => {
  test("GETs /models with bearer auth, parses OpenAI data, dedupes and sorts", async () => {
    let seenUrl = "";
    let seenAuth = "";
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        seenUrl = `${new URL(request.url).pathname}`;
        seenAuth = request.headers.get("authorization") ?? "";
        return Response.json({
          object: "list",
          data: [{ id: "zeta" }, { id: "alpha" }, { id: "alpha" }, { name: "beta" }],
        });
      },
    });
    try {
      const result = await listProviderModels(profile(`http://127.0.0.1:${server.port}/v1/`), "secret-key");
      expect(result).toEqual({ ok: true, models: ["alpha", "beta", "zeta"] });
      expect(seenUrl).toBe("/v1/models");
      expect(seenAuth).toBe("Bearer secret-key");
    } finally {
      server.stop(true);
    }
  });

  test("queries opencode with affinity headers and resolves the agent profile via secrets", async () => {
    const config = createDefaultConfig();
    config.agent.provider = "opencode-go";
    config.providers["opencode-go"] = profile("https://opencode.ai/zen/go/v1");
    const secrets = new SecretStore(new Map([["opencode_go", "opencode-secret"]]), {});
    let seenUrl = "";
    let seenHeaders: Record<string, string> = {};
    const result = await listAgentModels(config, secrets, {
      fetchImpl: async (url, init) => {
        seenUrl = url;
        seenHeaders = (init?.headers ?? {}) as Record<string, string>;
        return Response.json({ data: [{ id: "deepseek-v4.1-flash" }, { id: "qwen3-coder" }] });
      },
    });
    expect(result).toEqual({ ok: true, models: ["deepseek-v4.1-flash", "qwen3-coder"] });
    expect(seenUrl).toBe("https://opencode.ai/zen/go/v1/models");
    expect(seenHeaders.authorization).toBe("Bearer opencode-secret");
    expect(typeof seenHeaders["x-opencode-session"]).toBe("string");
  });

  test("returns an auth error without leaking the API key", async () => {
    const secret = "super-secret-token-value";
    const result = await listProviderModels(profile("https://provider.example/v1"), secret, {
      fetchImpl: async () => new Response("bad key", { status: 401 }),
    });
    expect(result.ok).toBe(false);
    expect(result.models).toEqual([]);
    expect(result.error).toContain("authentication rejected");
    expect(result.error?.includes(secret)).toBe(false);
  });

  test("extracts context window and output limit from model metadata", async () => {
    const p = profile("https://opencode.ai/zen/go/v1");
    const result = await listProviderModels(p, "k", {
      fetchImpl: async () =>
        Response.json({
          data: [
            { id: "m1", limit: { context: 1_000_000, input: 900_000, output: 384_000 } },
            { id: "m2", context_length: 128000, max_output_tokens: 4096 },
            { id: "m3", limit: { context: 200000 }, top_provider: { max_completion_tokens: 16000 } },
            { id: "m4", limit: { context: 64000 } },
          ],
        }),
    });
    expect(result.models).toEqual(["m1", "m2", "m3", "m4"]);
    expect(result.limits).toEqual({
      m1: { contextWindow: 1_000_000, maxOutputTokens: 384_000 },
      m2: { contextWindow: 128000, maxOutputTokens: 4096 },
      m3: { contextWindow: 200000, maxOutputTokens: 16000 },
    });
    expect(resolveListedModelLimits("opencode-go", "m1", result)).toEqual({
      contextWindow: 1_000_000,
      maxOutputTokens: 384_000,
    });
    expect(() => resolveListedModelLimits("opencode-go", "m4", result)).toThrow(
      'did not report a context window and output limit for model "m4"',
    );
    expect(() => resolveListedModelLimits("opencode-go", "missing", result)).toThrow(
      'model "missing" is not listed by provider "opencode-go"',
    );

    const lookup = await lookupModelLimits("opencode-go", "m2", async () => result);
    expect(lookup).toEqual({ ok: true, limits: { contextWindow: 128000, maxOutputTokens: 4096 } });

    const failed = await lookupModelLimits("opencode-go", "m1", async () => ({
      ok: false,
      models: [],
      error: "HTTP 503",
    }));
    expect(failed).toEqual({
      ok: false,
      error: "could not load model limits for opencode-go/m1: HTTP 503",
    });
  });

  test("accepts alternate payload shapes and reports empty or invalid responses", async () => {
    const p = profile("https://provider.example/v1");
    const wrapped = await listProviderModels(p, "k", {
      fetchImpl: async () => Response.json({ models: [{ id: "m2" }, "m1"] }),
    });
    expect(wrapped).toEqual({ ok: true, models: ["m1", "m2"] });

    const empty = await listProviderModels(p, "k", {
      fetchImpl: async () => Response.json({ data: [] }),
    });
    expect(empty.ok).toBe(false);
    expect(empty.error).toContain("no models returned");

    const invalid = await listProviderModels(p, "k", {
      fetchImpl: async () => new Response("not json", { status: 200 }),
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.error).toContain("not JSON");

    const missing = await listProviderModels(p, "k", {
      fetchImpl: async () => new Response("server down", { status: 503 }),
    });
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain("HTTP 503");
  });

  test("reports missing provider profile or secret before any network call", async () => {
    const config = createDefaultConfig();
    const secrets = new SecretStore(new Map(), {});
    const noProfile = await listAgentModels(config, secrets, {
      fetchImpl: async () => {
        throw new Error("should not fetch");
      },
    });
    expect(noProfile.ok).toBe(false);
    expect(noProfile.error).toContain('provider "openrouter" is not configured');

    config.agent.provider = "opencode-go";
    config.providers["opencode-go"] = profile("https://opencode.ai/zen/go/v1");
    const noSecret = await listAgentModels(config, secrets, {
      fetchImpl: async () => {
        throw new Error("should not fetch");
      },
    });
    expect(noSecret.ok).toBe(false);
    expect(noSecret.error).toContain('missing secret "opencode_go"');
  });
});
