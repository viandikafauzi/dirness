import { describe, expect, test } from "bun:test";
import { stat } from "node:fs/promises";
import * as path from "node:path";
import { ensureServeSetup } from "../src/cli/setup.ts";
import { loadConfig } from "../src/config/load.ts";
import { loadSecrets } from "../src/config/secrets.ts";
import { makeTempDir, writeConfig, writeFileAt } from "./helpers.ts";

interface TgCall {
  method: string;
  token: string;
}

async function withFakeTelegram(
  run: (baseUrl: string, calls: TgCall[]) => Promise<void>,
): Promise<void> {
  const calls: TgCall[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const parts = url.pathname.split("/");
      const token = (parts[1] ?? "").replace(/^bot/, "");
      const method = parts[2] ?? "";
      calls.push({ method, token });
      if (method === "getMe") {
        return Response.json({ ok: true, result: { id: 1, is_bot: true, username: "testbot" } });
      }
      if (method === "getUpdates") {
        return Response.json({
          ok: true,
          result: [
            {
              update_id: 1,
              message: {
                message_id: 1,
                from: { id: 777, username: "dika" },
                chat: { id: 777, type: "private" },
                text: "hello",
              },
            },
          ],
        });
      }
      return Response.json({ ok: false, description: "unknown method" }, { status: 404 });
    },
  });
  try {
    await run(`http://127.0.0.1:${server.port}`, calls);
  } finally {
    server.stop(true);
  }
}

describe("serve interactive setup", () => {
  test("fills the provider key, web token, telegram token, and discovers allow_users", async () => {
    await withFakeTelegram(async (baseUrl, calls) => {
      const tmp = await makeTempDir();
      try {
        await writeConfig(
          tmp.dir,
          [
            "[agent]",
            'provider = "p"',
            'model = "m"',
            "[providers.p]",
            'kind = "openai"',
            'base_url = "http://127.0.0.1:9/v1"',
            'api_key = "p_key"',
            "[telegram]",
            "enabled = true",
            'token = "telegram_bot"',
            "allow_users = []",
            "[web]",
            "enabled = true",
            'token = "web"',
          ].join("\n"),
        );
        const answers = ["provider-secret", "12345:BOT_TOKEN", ""];
        const prompts: string[] = [];
        const out: string[] = [];
        const result = await ensureServeSetup({
          home: tmp.dir,
          out: (line) => out.push(line),
          ask: async (prompt) => {
            prompts.push(prompt);
            return answers.shift() ?? null;
          },
          fetchImpl: fetch,
          telegramBaseUrl: baseUrl,
          timeoutMs: 2000,
          discoveryTimeoutMs: 2000,
          discoveryPollMs: 10,
        });
        expect(result).toEqual({ changed: true, telegramDisabled: false });
        expect(prompts).toHaveLength(3);
        expect(prompts[0]).toContain('provider "p"');
        expect(prompts[1]).toContain("BotFather");
        expect(prompts[2]).toContain("@testbot");

        const config = loadConfig({ home: tmp.dir }).config;
        expect(config.telegram.enabled).toBe(true);
        expect(config.telegram.allow_users).toEqual([777]);
        const secrets = loadSecrets(tmp.dir).store;
        expect(secrets.get("p_key")).toBe("provider-secret");
        expect(secrets.get("telegram_bot")).toBe("12345:BOT_TOKEN");
        expect((secrets.get("web") ?? "").length).toBeGreaterThan(20);
        expect((await stat(path.join(tmp.dir, "secrets.toml"))).mode & 0o777).toBe(0o600);
        expect((await stat(path.join(tmp.dir, "config.toml"))).mode & 0o777).toBe(0o600);
        const output = out.join("\n");
        expect(output).toContain("saved secret p_key");
        expect(output).toContain("generated web token");
        expect(output).toContain("saved telegram token for @testbot");
        expect(output).toContain("allowed Telegram user 777 (@dika)");
        expect(output).not.toContain("provider-secret");
        expect(output).not.toContain("12345:BOT_TOKEN");
        expect(calls.some((call) => call.method === "getMe" && call.token === "12345:BOT_TOKEN")).toBe(true);
        expect(calls.some((call) => call.method === "getUpdates")).toBe(true);

        // Second run: everything is present, so nothing is asked or fetched.
        const callsBefore = calls.length;
        const out2: string[] = [];
        const second = await ensureServeSetup({
          home: tmp.dir,
          out: (line) => out2.push(line),
          ask: async () => {
            throw new Error("should not ask");
          },
          fetchImpl: fetch,
          telegramBaseUrl: baseUrl,
          timeoutMs: 2000,
        });
        expect(second).toEqual({ changed: false, telegramDisabled: false });
        expect(out2).toEqual([]);
        expect(calls.length).toBe(callsBefore);
      } finally {
        await tmp.cleanup();
      }
    });
  });

  test("an empty telegram token disables telegram in config.toml", async () => {
    const tmp = await makeTempDir();
    try {
      await writeConfig(
        tmp.dir,
        [
          "[agent]",
          'provider = "p"',
          "[providers.p]",
          'kind = "openai"',
          'base_url = "http://127.0.0.1:9/v1"',
          'api_key = ""',
          "[telegram]",
          "enabled = true",
          'token = "telegram_bot"',
          "[web]",
          "enabled = false",
        ].join("\n"),
      );
      const out: string[] = [];
      const result = await ensureServeSetup({
        home: tmp.dir,
        out: (line) => out.push(line),
        ask: async () => "",
      });
      expect(result).toEqual({ changed: true, telegramDisabled: true });
      expect(loadConfig({ home: tmp.dir }).config.telegram.enabled).toBe(false);
      expect(out.join("\n")).toContain("telegram disabled");
    } finally {
      await tmp.cleanup();
    }
  });

  test("--setup force re-enables telegram when the token already exists", async () => {
    const tmp = await makeTempDir();
    try {
      await writeConfig(
        tmp.dir,
        [
          "[agent]",
          'provider = "p"',
          "[providers.p]",
          'kind = "openai"',
          'base_url = "http://127.0.0.1:9/v1"',
          'api_key = ""',
          "[telegram]",
          "enabled = false",
          'token = "telegram_bot"',
          "allow_users = [42]",
          "[web]",
          "enabled = false",
        ].join("\n"),
      );
      await writeFileAt(path.join(tmp.dir, "secrets.toml"), 'telegram_bot = "12345:BOT_TOKEN"\n', 0o600);
      const out: string[] = [];
      const result = await ensureServeSetup({
        home: tmp.dir,
        out: (line) => out.push(line),
        ask: async () => {
          throw new Error("should not ask");
        },
        force: true,
      });
      expect(result).toEqual({ changed: true, telegramDisabled: false });
      expect(loadConfig({ home: tmp.dir }).config.telegram.enabled).toBe(true);
    } finally {
      await tmp.cleanup();
    }
  });

  test("a typed numeric user id is saved without calling getUpdates", async () => {
    await withFakeTelegram(async (baseUrl, calls) => {
      const tmp = await makeTempDir();
      try {
        await writeConfig(
          tmp.dir,
          [
            "[agent]",
            'provider = "p"',
            "[providers.p]",
            'kind = "openai"',
            'base_url = "http://127.0.0.1:9/v1"',
            'api_key = ""',
            "[telegram]",
            "enabled = true",
            'token = "telegram_bot"',
            "allow_users = []",
            "[web]",
            "enabled = false",
          ].join("\n"),
        );
        await writeFileAt(path.join(tmp.dir, "secrets.toml"), 'telegram_bot = "12345:BOT_TOKEN"\n', 0o600);
        const out: string[] = [];
        const result = await ensureServeSetup({
          home: tmp.dir,
          out: (line) => out.push(line),
          ask: async () => "888",
          fetchImpl: fetch,
          telegramBaseUrl: baseUrl,
          timeoutMs: 2000,
        });
        expect(result).toEqual({ changed: true, telegramDisabled: false });
        expect(loadConfig({ home: tmp.dir }).config.telegram.allow_users).toEqual([888]);
        expect(out.join("\n")).toContain("allowed Telegram user 888");
        expect(calls.some((call) => call.method === "getMe")).toBe(true);
        expect(calls.some((call) => call.method === "getUpdates")).toBe(false);
      } finally {
        await tmp.cleanup();
      }
    });
  });
});
