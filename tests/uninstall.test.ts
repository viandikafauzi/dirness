import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { parseUninstallArgs, runUninstall } from "../src/cli/uninstall.ts";
import { makeTempDir } from "./helpers.ts";

async function setup(): Promise<{
  tmpDir: string;
  target: string;
  home: string;
  cleanup: () => Promise<void>;
}> {
  const tmp = await makeTempDir();
  const binDir = path.join(tmp.dir, "bin");
  await mkdir(binDir, { recursive: true });
  const target = path.join(binDir, "dirness");
  await writeFile(target, "fake binary");
  const home = path.join(tmp.dir, "home");
  await mkdir(path.join(home, "skills"), { recursive: true });
  await writeFile(path.join(home, "config.toml"), "[agent]\n");
  return {
    tmpDir: tmp.dir,
    target,
    home,
    cleanup: async () => {
      await tmp.cleanup();
    },
  };
}

describe("dirness uninstall", () => {
  test("parses --yes and --keep-data", () => {
    expect(parseUninstallArgs([])).toEqual({ ok: true, value: { yes: false, keepData: false } });
    expect(parseUninstallArgs(["--yes", "--keep-data"])).toEqual({ ok: true, value: { yes: true, keepData: true } });
    expect(parseUninstallArgs(["-y"])).toEqual({ ok: true, value: { yes: true, keepData: false } });
    expect(parseUninstallArgs(["--bogus"]).ok).toBe(false);
    expect(parseUninstallArgs(["extra"]).ok).toBe(false);
  });

  test("asks, then removes the binary and the runtime home", async () => {
    const env = await setup();
    try {
      const out: string[] = [];
      const err: string[] = [];
      const prompts: string[] = [];
      const code = await runUninstall(
        { yes: false, keepData: false },
        {
          env: { DIRNESS_HOME: env.home },
          targetPath: env.target,
          out: (line) => out.push(line),
          err: (line) => err.push(line),
          ask: async (prompt) => {
            prompts.push(prompt);
            return "y";
          },
        },
      );
      expect(code).toBe(0);
      expect(err).toEqual([]);
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain(env.target);
      expect(prompts[0]).toContain(env.home);
      expect(existsSync(env.target)).toBe(false);
      expect(existsSync(env.home)).toBe(false);
      const text = out.join("\n");
      expect(text).toContain(`removed binary ${env.target}`);
      expect(text).toContain(`removed runtime home ${env.home}`);
      expect(text).toContain("uninstall complete");
      expect(text).toContain("systemctl disable --now dirness");
    } finally {
      await env.cleanup();
    }
  });

  test("--keep-data removes only the binary", async () => {
    const env = await setup();
    try {
      const out: string[] = [];
      const code = await runUninstall(
        { yes: true, keepData: true },
        {
          env: { DIRNESS_HOME: env.home },
          targetPath: env.target,
          out: (line) => out.push(line),
        },
      );
      expect(code).toBe(0);
      expect(existsSync(env.target)).toBe(false);
      expect(await readFile(path.join(env.home, "config.toml"), "utf8")).toBe("[agent]\n");
      expect(out.join("\n")).toContain(`kept runtime home ${env.home}`);
    } finally {
      await env.cleanup();
    }
  });

  test("non-interactive without --yes exits 2 and removes nothing", async () => {
    const env = await setup();
    try {
      const err: string[] = [];
      const code = await runUninstall(
        { yes: false, keepData: false },
        {
          env: { DIRNESS_HOME: env.home },
          targetPath: env.target,
          interactive: false,
          err: (line) => err.push(line),
        },
      );
      expect(code).toBe(2);
      expect(err.join("\n")).toContain("--yes");
      expect(existsSync(env.target)).toBe(true);
      expect(existsSync(env.home)).toBe(true);
    } finally {
      await env.cleanup();
    }
  });

  test("a declined confirmation cancels without removing anything", async () => {
    const env = await setup();
    try {
      const out: string[] = [];
      const code = await runUninstall(
        { yes: false, keepData: false },
        {
          env: { DIRNESS_HOME: env.home },
          targetPath: env.target,
          out: (line) => out.push(line),
          ask: async () => "n",
        },
      );
      expect(code).toBe(1);
      expect(out.join("\n")).toContain("cancelled");
      expect(existsSync(env.target)).toBe(true);
      expect(existsSync(env.home)).toBe(true);
    } finally {
      await env.cleanup();
    }
  });

  test("refuses to remove an unsafe runtime home", async () => {
    const env = await setup();
    try {
      const err: string[] = [];
      const code = await runUninstall(
        { yes: true, keepData: false },
        {
          env: { DIRNESS_HOME: "/" },
          targetPath: env.target,
          err: (line) => err.push(line),
        },
      );
      expect(code).toBe(1);
      expect(err.join("\n")).toContain("refusing to remove");
      expect(existsSync(env.target)).toBe(true);
    } finally {
      await env.cleanup();
    }
  });

  test("running from source leaves the bun executable alone but removes the runtime home", async () => {
    const env = await setup();
    try {
      const bunPath = path.join(env.tmpDir, "bin", "bun");
      await writeFile(bunPath, "fake bun");
      const out: string[] = [];
      const code = await runUninstall(
        { yes: true, keepData: false },
        {
          env: { DIRNESS_HOME: env.home },
          targetPath: bunPath,
          out: (line) => out.push(line),
        },
      );
      expect(code).toBe(0);
      expect(existsSync(bunPath)).toBe(true);
      expect(existsSync(env.home)).toBe(false);
      expect(out.join("\n")).toContain("running from source; binary not removed");
    } finally {
      await env.cleanup();
    }
  });
});
