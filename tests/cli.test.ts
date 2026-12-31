import { describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import * as path from "node:path";
import { runCli } from "../src/main.ts";
import { openDatabase } from "../src/platform/sqlite.ts";
import { makeTempDir, writeConfig, writeFileAt } from "./helpers.ts";

describe("runCli", () => {
  test("--version prints the version", async () => {
    const lines: string[] = [];
    const code = await runCli(["--version"], { out: (line) => lines.push(line) });
    expect(code).toBe(0);
    expect(lines[0]).toBe("dirness 0.1.0");
  });

  test("unknown command exits 2", async () => {
    const errors: string[] = [];
    const code = await runCli(["wat"], { out: () => undefined, err: (line) => errors.push(line) });
    expect(code).toBe(2);
    expect(errors[0]).toContain('unknown command "wat"');
  });

  test("doctor passes on a prepared home", async () => {
    const tmp = await makeTempDir();
    try {
      await writeConfig(tmp.dir, "[telegram]\nenabled = false\n[web]\nenabled = false\n");
      for (const dir of ["skills", "memory", "extensions", "tool-output", "workspace"]) {
        await mkdir(path.join(tmp.dir, dir), { recursive: true });
      }
      await writeFileAt(path.join(tmp.dir, "secrets.toml"), "", 0o600);
      const db = openDatabase(path.join(tmp.dir, "dirness.db"), {
        synchronous: "normal",
        wal_autocheckpoint_pages: 512,
      });
      db.close();

      const lines: string[] = [];
      const code = await runCli(["doctor"], {
        env: { DIRNESS_HOME: tmp.dir },
        out: (line) => lines.push(line),
        err: (line) => lines.push(line),
      });
      expect(code).toBe(0);
      expect(lines.some((line) => line.startsWith("ok version"))).toBe(true);
      expect(lines.some((line) => line.startsWith("ok config"))).toBe(true);
      expect(lines.some((line) => line.startsWith("ok secrets"))).toBe(true);
      expect(lines.some((line) => line.startsWith("ok sqlite") && line.includes("integrity=ok"))).toBe(true);
      expect(lines.some((line) => line.startsWith("warn dir"))).toBe(false);
      expect(lines.at(-1)).toBe("doctor ok");
    } finally {
      await tmp.cleanup();
    }
  });

  test("doctor reports missing gateway secrets without a config", async () => {
    const tmp = await makeTempDir();
    try {
      const lines: string[] = [];
      const code = await runCli(["doctor"], {
        env: { DIRNESS_HOME: tmp.dir },
        out: (line) => lines.push(line),
        err: (line) => lines.push(line),
      });
      expect(code).toBe(1);
      expect(lines.some((line) => line.includes("fail secret telegram_bot missing"))).toBe(true);
      expect(lines.some((line) => line.includes("fail secret web missing"))).toBe(true);
      expect(lines.at(-1)).toContain("doctor found");
    } finally {
      await tmp.cleanup();
    }
  });
});
