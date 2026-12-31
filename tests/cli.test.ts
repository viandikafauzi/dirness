import { describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import * as path from "node:path";
import { parseServeArgs, isSystemdService } from "../src/cli/serve.ts";
import { runCli } from "../src/main.ts";
import { VERSION } from "../src/version.ts";
import { openDatabase } from "../src/platform/sqlite.ts";
import { makeTempDir, writeConfig, writeFileAt } from "./helpers.ts";

describe("serve args", () => {
  test("help lists update and uninstall; unknown subcommand options exit 2", async () => {
    const help: string[] = [];
    expect(await runCli(["--help"], { out: (line) => help.push(line) })).toBe(0);
    expect(help.join("\n")).toContain("update [--version <tag>]");
    expect(help.join("\n")).toContain("uninstall [--yes] [--keep-data]");

    const updateErr: string[] = [];
    expect(await runCli(["update", "--bogus"], { out: () => undefined, err: (line) => updateErr.push(line) })).toBe(2);
    expect(updateErr.join("\n")).toContain("unknown option --bogus");

    const uninstallErr: string[] = [];
    expect(
      await runCli(["uninstall", "--bogus"], { out: () => undefined, err: (line) => uninstallErr.push(line) }),
    ).toBe(2);
    expect(uninstallErr.join("\n")).toContain("unknown option --bogus");
  });

  test("parses --yolo and --setup and rejects unknown options", () => {
    expect(isSystemdService({})).toBe(false);
    expect(isSystemdService({ INVOCATION_ID: "abc" })).toBe(true);
    expect(isSystemdService({ JOURNAL_STREAM: "8:1234" })).toBe(true);
    expect(parseServeArgs([])).toEqual({ ok: true, value: { yolo: false, setup: false } });
    expect(parseServeArgs(["--yolo", "--setup"])).toEqual({ ok: true, value: { yolo: true, setup: true } });
    expect(parseServeArgs(["--bogus"]).ok).toBe(false);
    expect(parseServeArgs(["extra"]).ok).toBe(false);
  });

  test("--setup without a TTY exits 2", async () => {
    const errors: string[] = [];
    const code = await runCli(["serve", "--setup"], {
      out: () => undefined,
      err: (line) => errors.push(line),
    });
    expect(code).toBe(2);
    expect(errors.join("\n")).toContain("--setup needs an interactive terminal");
  });
});

describe("runCli", () => {
  test("--version prints the version", async () => {
    const lines: string[] = [];
    const code = await runCli(["--version"], { out: (line) => lines.push(line) });
    expect(code).toBe(0);
    expect(lines[0]).toBe(`dirness ${VERSION}`);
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
      expect(lines.some((line) => line.includes("web"))).toBe(false);
      expect(lines.at(-1)).toContain("doctor found");
    } finally {
      await tmp.cleanup();
    }
  });
});
