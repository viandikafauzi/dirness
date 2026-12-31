import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { loadConfig } from "../src/config/load.ts";
import { captureError, makeTempDir, writeConfig } from "./helpers.ts";

describe("loadConfig", () => {
  test("missing config file returns built-in defaults", async () => {
    const tmp = await makeTempDir();
    try {
      const loaded = loadConfig({ home: tmp.dir });
      expect(loaded.exists).toBe(false);
      expect(loaded.config.agent.provider).toBe("openrouter");
      expect(loaded.config.agent.thinking).toBe("off");
      expect(loaded.config.context.max_context_ratio).toBe(0.8);
      expect(loaded.config.memory.max_chars_memory).toBe(2200);
      expect(loaded.config.memory.max_chars_user).toBe(1375);
      expect(loaded.config.telegram.enabled).toBe(true);
      expect(loaded.config.telegram.allow_users).toEqual([]);
      expect(loaded.config.web.port).toBe(8787);
      expect(loaded.config.extensions.dir).toBe("");
      expect(loaded.config.storage.synchronous).toBe("normal");
      expect(Object.keys(loaded.config.providers)).toHaveLength(0);
    } finally {
      await tmp.cleanup();
    }
  });

  test("config.example.toml loads and stays in sync with the loader", async () => {
    const tmp = await makeTempDir();
    try {
      const example = readFileSync(new URL("../config.example.toml", import.meta.url), "utf8");
      await writeConfig(tmp.dir, example);
      const { config } = loadConfig({ home: tmp.dir });
      expect(config.providers.openrouter.kind).toBe("openai");
      expect(config.providers.openrouter.base_url).toBe("https://openrouter.ai/api/v1");
      expect(config.providers.anthropic.kind).toBe("anthropic");
      expect(config.providers.anthropic.prompt_cache).toBe(true);
      expect(config.agent.thinking).toBe("off");
      expect(config.telegram.allow_users).toEqual([]);
    } finally {
      await tmp.cleanup();
    }
  });

  test("values, arrays, comments and extension tables parse", async () => {
    const tmp = await makeTempDir();
    try {
      await writeConfig(
        tmp.dir,
        [
          "[agent]",
          "max_tool_iterations = 7 # a comment",
          "[telegram]",
          "enabled = false",
          "allow_users = [",
          "  101,",
          "  202, # trailing comma below",
          "]",
          "[extensions]",
          "enabled = true",
          "[extensions.hello]",
          'greeting = "hi"',
          "[providers.echo]",
          'kind = "echo"',
          'base_url = "http://127.0.0.1:9999"',
          'model = "echo-1"',
        ].join("\n"),
      );
      const { config } = loadConfig({ home: tmp.dir });
      expect(config.agent.max_tool_iterations).toBe(7);
      expect(config.telegram.enabled).toBe(false);
      expect(config.telegram.allow_users).toEqual([101, 202]);
      expect(config.extensions.settings.hello?.greeting).toBe("hi");
      expect(config.providers.echo?.options.model).toBe("echo-1");
    } finally {
      await tmp.cleanup();
    }
  });

  test("legacy agent context_window/max_output_tokens and web token keys are ignored", async () => {
    const tmp = await makeTempDir();
    try {
      await writeConfig(
        tmp.dir,
        [
          "[agent]",
          "context_window = 64000",
          "max_output_tokens = 2048",
          "[web]",
          'token = "web"',
        ].join("\n"),
      );
      const { config } = loadConfig({ home: tmp.dir });
      expect("context_window" in config.agent).toBe(false);
      expect("max_output_tokens" in config.agent).toBe(false);
      expect("token" in config.web).toBe(false);
      expect(config.web.bind).toBe("127.0.0.1");
    } finally {
      await tmp.cleanup();
    }
  });

  test("unknown key error names the file and the dotted key", async () => {
    const tmp = await makeTempDir();
    try {
      const file = await writeConfig(tmp.dir, "[agent]\ncontext_windw = 1000\n");
      const error = captureError(() => loadConfig({ home: tmp.dir }));
      expect(error.message).toContain(file);
      expect(error.message).toContain('unknown key "agent.context_windw"');
    } finally {
      await tmp.cleanup();
    }
  });

  test("unknown top-level key is reported", async () => {
    const tmp = await makeTempDir();
    try {
      await writeConfig(tmp.dir, "wat = 1\n");
      const error = captureError(() => loadConfig({ home: tmp.dir }));
      expect(error.message).toContain('unknown key "wat"');
    } finally {
      await tmp.cleanup();
    }
  });

  test("wrong types and out-of-range values are rejected", async () => {
    const tmp = await makeTempDir();
    try {
      await writeConfig(tmp.dir, '[agent]\nmax_tool_iterations = "ten"\n');
      expect(captureError(() => loadConfig({ home: tmp.dir })).message).toContain(
        '"agent.max_tool_iterations" must be an integer',
      );

      await writeConfig(tmp.dir, "[web]\nport = 70000\n");
      expect(captureError(() => loadConfig({ home: tmp.dir })).message).toContain(
        '"web.port" must be <= 65535',
      );

      await writeConfig(tmp.dir, '[agent]\ntimezone = "Mars/Olympus"\n');
      expect(captureError(() => loadConfig({ home: tmp.dir })).message).toContain(
        '"agent.timezone" is not a valid IANA time zone',
      );

      await writeConfig(tmp.dir, '[agent]\nthinking = "max"\n');
      expect(captureError(() => loadConfig({ home: tmp.dir })).message).toContain(
        '"agent.thinking" must be one of: off, low, medium, high',
      );
    } finally {
      await tmp.cleanup();
    }
  });

  test("credential-looking values in secret-name fields are rejected", async () => {
    const tmp = await makeTempDir();
    try {
      await writeConfig(
        tmp.dir,
        [
          "[providers.x]",
          'kind = "openai"',
          'base_url = "https://example.com/v1"',
          'api_key = "sk-or-v1-abcdefghijklmnop"',
        ].join("\n"),
      );
      const error = captureError(() => loadConfig({ home: tmp.dir }));
      expect(error.message).toContain("providers.x.api_key");
      expect(error.message).toContain("credential value");

      await writeConfig(tmp.dir, '[telegram]\ntoken = "123456789:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi"\n');
      const telegramError = captureError(() => loadConfig({ home: tmp.dir }));
      expect(telegramError.message).toContain("telegram.token");
      expect(telegramError.message).toContain("credential value");

      await writeConfig(tmp.dir, '[web]\ntoken = "legacy-ignored"\n');
      const { config } = loadConfig({ home: tmp.dir });
      expect("token" in config.web).toBe(false);
    } finally {
      await tmp.cleanup();
    }
  });

  test("a valid secret name is accepted", async () => {
    const tmp = await makeTempDir();
    try {
      await writeConfig(
        tmp.dir,
        '[providers.x]\nkind = "anthropic"\nbase_url = "https://example.com"\napi_key = "anthropic_key"\n',
      );
      const { config } = loadConfig({ home: tmp.dir });
      expect(config.providers.x?.api_key).toBe("anthropic_key");
      expect(config.providers.x?.prompt_cache).toBe(true);
    } finally {
      await tmp.cleanup();
    }
  });
});
