import { describe, expect, test } from "bun:test";
import { chmod } from "node:fs/promises";
import * as path from "node:path";
import { envNameFor, loadSecrets, SecretsError } from "../src/config/secrets.ts";
import { captureError, makeTempDir, writeFileAt } from "./helpers.ts";

describe("loadSecrets", () => {
  test("missing file is empty", async () => {
    const tmp = await makeTempDir();
    try {
      const loaded = loadSecrets(tmp.dir, {});
      expect(loaded.exists).toBe(false);
      expect(loaded.store.names()).toEqual([]);
      expect(loaded.store.has("anything")).toBe(false);
      expect(loaded.store.get("anything")).toBeUndefined();
    } finally {
      await tmp.cleanup();
    }
  });

  test("reads values and env wins over the file", async () => {
    const tmp = await makeTempDir();
    try {
      const file = path.join(tmp.dir, "secrets.toml");
      await writeFileAt(file, 'openrouter = "file-value"\nweb = "web-token-value"\n', 0o600);
      const loaded = loadSecrets(tmp.dir, { DIRNESS_SECRET_OPENROUTER: "env-value" });
      expect(loaded.exists).toBe(true);
      expect(loaded.store.get("openrouter")).toBe("env-value");
      expect(loaded.store.get("web")).toBe("web-token-value");
      expect(loaded.store.has("missing")).toBe(false);
      expect(loaded.store.names()).toEqual(["openrouter", "web"]);
    } finally {
      await tmp.cleanup();
    }
  });

  test("hyphenated secret names map to underscored env vars", async () => {
    const tmp = await makeTempDir();
    try {
      const file = path.join(tmp.dir, "secrets.toml");
      await writeFileAt(file, 'my-key = "file-value"\n', 0o600);
      expect(envNameFor("my-key")).toBe("DIRNESS_SECRET_MY_KEY");
      const loaded = loadSecrets(tmp.dir, { DIRNESS_SECRET_MY_KEY: "env-value" });
      expect(loaded.store.get("my-key")).toBe("env-value");
    } finally {
      await tmp.cleanup();
    }
  });

  test("refuses group- or world-readable secrets.toml", async () => {
    const tmp = await makeTempDir();
    try {
      const file = path.join(tmp.dir, "secrets.toml");
      await writeFileAt(file, 'web = "web-token-value"\n', 0o644);
      const error = captureError(() => loadSecrets(tmp.dir, {}));
      expect(error).toBeInstanceOf(SecretsError);
      expect(error.message).toContain("must be mode 0600");
      expect(error.message).toContain("chmod 600");

      await chmod(file, 0o600);
      expect(() => loadSecrets(tmp.dir, {})).not.toThrow();
    } finally {
      await tmp.cleanup();
    }
  });

  test("non-string values and nested tables are rejected", async () => {
    const tmp = await makeTempDir();
    try {
      const file = path.join(tmp.dir, "secrets.toml");
      await writeFileAt(file, "web = 42\n", 0o600);
      expect(captureError(() => loadSecrets(tmp.dir, {})).message).toContain('"web" must be a string');

      await writeFileAt(file, '[web]\nvalue = "x"\n', 0o600);
      expect(captureError(() => loadSecrets(tmp.dir, {})).message).toContain('"web" must be a string');
    } finally {
      await tmp.cleanup();
    }
  });

  test("valuesForScan omits short values and includes env overrides", async () => {
    const tmp = await makeTempDir();
    try {
      const file = path.join(tmp.dir, "secrets.toml");
      await writeFileAt(file, 'short = "abc"\nlonger = "long-enough-value"\n', 0o600);
      const store = loadSecrets(tmp.dir, { DIRNESS_SECRET_EXTRA: "extra-secret-value" }).store;
      const values = store.valuesForScan(["extra"]);
      expect(values).toContain("long-enough-value");
      expect(values).toContain("extra-secret-value");
      expect(values).not.toContain("abc");
    } finally {
      await tmp.cleanup();
    }
  });
});
