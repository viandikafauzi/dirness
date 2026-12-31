import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import { setConfigValue } from "../src/config/edit.ts";
import { loadConfig } from "../src/config/load.ts";
import { loadSecrets, writeSecretValue } from "../src/config/secrets.ts";
import { patchTomlRaw } from "../src/config/toml-edit.ts";
import { makeTempDir, writeConfig, writeFileAt } from "./helpers.ts";

describe("TOML patch and live config", () => {
  test("patchTomlRaw replaces, inserts, appends sections, and keeps the rest", () => {
    const source = [
      "# top comment",
      "[agent]",
      'model = "old"   # inline',
      "max_tool_iterations = 10",
      "",
      "[web]",
      "port = 8787",
      "",
    ].join("\n");
    const replaced = patchTomlRaw(source, "agent", "model", '"new"');
    expect(replaced).toContain('model = "new"');
    expect(replaced).toContain("max_tool_iterations = 10");
    expect(replaced).toContain("# top comment");
    expect(replaced).toContain("[web]\nport = 8787");

    const inserted = patchTomlRaw(source, "agent", "thinking", '"high"');
    expect(inserted).toContain('thinking = "high"');
    expect(inserted.indexOf('thinking = "high"')).toBeLessThan(inserted.indexOf("[web]"));

    const appended = patchTomlRaw('[agent]\nmodel = "m"\n', "telegram", "allow_users", "[42]");
    expect(appended).toContain("[telegram]\nallow_users = [42]");

    const topLevel = patchTomlRaw('a = "1"\n', "", "b", '"2"');
    expect(topLevel).toBe('a = "1"\nb = "2"\n');

    const replacedTop = patchTomlRaw(topLevel, "", "a", '"9"');
    expect(replacedTop).toBe('a = "9"\nb = "2"\n');

    const multiLine = [
      "[telegram]",
      "enabled = true",
      "allow_users = [",
      "  101,",
      "  202,",
      "]",
      "[web]",
      "port = 8787",
      "",
    ].join("\n");
    const patchedArray = patchTomlRaw(multiLine, "telegram", "allow_users", "[777]");
    expect(patchedArray).toContain("allow_users = [777]");
    expect(patchedArray).not.toContain("101");
    expect(patchedArray).not.toContain("202");
    expect(patchedArray).toContain("[web]\nport = 8787");
  });

  test("setConfigValue persists to config.toml, applies live, and rejects bad values", async () => {
    const tmp = await makeTempDir();
    try {
      const example = readFileSync(new URL("../config.example.toml", import.meta.url), "utf8");
      await writeConfig(tmp.dir, example);
      const file = path.join(tmp.dir, "config.toml");
      const config = loadConfig({ home: tmp.dir }).config;

      let result = await setConfigValue({ configFile: file, config, key: "agent.model", rawValue: "new-model" });
      expect(result).toEqual({ ok: true, value: "new-model" });
      expect(config.agent.model).toBe("new-model");
      expect(await readFile(file, "utf8")).toContain('model = "new-model"');
      expect(await readFile(file, "utf8")).toContain("# dirness — example config");
      expect((await stat(file)).mode & 0o777).toBe(0o600);
      expect(loadConfig({ home: tmp.dir }).config.agent.model).toBe("new-model");

      result = await setConfigValue({ configFile: file, config, key: "agent.thinking", rawValue: "high" });
      expect(result).toEqual({ ok: true, value: "high" });
      expect(config.agent.thinking).toBe("high");
      expect(loadConfig({ home: tmp.dir }).config.agent.thinking).toBe("high");

      result = await setConfigValue({ configFile: file, config, key: "agent.thinking", rawValue: "max" });
      expect(result.ok).toBe(false);
      expect(result.error).toContain("thinking must be one of");
      expect(config.agent.thinking).toBe("high");

      result = await setConfigValue({
        configFile: file,
        config,
        key: "agent.context_window",
        rawValue: "64000",
      });
      expect(result.ok).toBe(false);
      expect(result.error).toContain("unknown setting");
      result = await setConfigValue({
        configFile: file,
        config,
        key: "agent.max_output_tokens",
        rawValue: "2048",
      });
      expect(result.ok).toBe(false);
      expect(result.error).toContain("unknown setting");

      result = await setConfigValue({ configFile: file, config, key: "tools.bash.approval", rawValue: "never" });
      expect(result.ok).toBe(true);
      expect(config.tools.bash.approval).toBe("never");
      expect(loadConfig({ home: tmp.dir }).config.tools.bash.approval).toBe("never");

      result = await setConfigValue({ configFile: file, config, key: "nope.key", rawValue: "x" });
      expect(result.ok).toBe(false);
      expect(result.error).toContain("unknown setting");
    } finally {
      await tmp.cleanup();
    }
  });

  test("writeSecretValue keeps existing lines and the 0600 mode, and creates a missing file", async () => {
    const tmp = await makeTempDir();
    const fresh = await makeTempDir();
    try {
      const file = path.join(tmp.dir, "secrets.toml");
      await writeFileAt(file, 'a = "1"\n', 0o600);
      await writeSecretValue(file, "b", 'two"quoted');
      const store = loadSecrets(tmp.dir).store;
      expect(store.get("a")).toBe("1");
      expect(store.get("b")).toBe('two"quoted');
      expect((await stat(file)).mode & 0o777).toBe(0o600);

      const newFile = path.join(fresh.dir, "secrets.toml");
      await writeSecretValue(newFile, "x", "value-1");
      expect(loadSecrets(fresh.dir).store.get("x")).toBe("value-1");
      expect((await stat(newFile)).mode & 0o777).toBe(0o600);
    } finally {
      await tmp.cleanup();
      await fresh.cleanup();
    }
  });
});
