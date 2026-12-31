import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import { makeTempDir, writeFileAt } from "./helpers.ts";

const INSTALL_SH = new URL("../install.sh", import.meta.url).pathname;
const SH = Bun.which("dash") ?? "/bin/sh";

const FIXTURE_CONFIG = "# example config\n[agent]\nprovider = \"fake\"\n";

const FAKE_BINARY = `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "dirness 0.1.0"
  exit 0
fi
if [ "$1" = "doctor" ]; then
  echo "fail secret example missing (example test binary)"
  echo "doctor found 1 problem"
  exit 1
fi
echo "fake dirness"
`;

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function releaseFiles(binary = FAKE_BINARY, config = FIXTURE_CONFIG): Record<string, string> {
  return {
    "/dirness-linux-arm64": binary,
    "/dirness-linux-arm64.sha256": `${sha256(binary)}  dirness-linux-arm64\n`,
    "/config.example.toml": config,
  };
}

interface Fixture {
  base: string;
  requests: string[];
  stop: () => Promise<unknown>;
}

function startFixture(files: Record<string, string>): Fixture {
  const requests: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url);
      requests.push(url.pathname);
      const body = files[url.pathname];
      if (body === undefined) return new Response("not found", { status: 404 });
      return new Response(body, { status: 200 });
    },
  });
  return {
    base: `http://127.0.0.1:${server.port}`,
    requests,
    stop: () => server.stop(true),
  };
}

function unameShim(arch: string): string {
  return `#!/bin/sh
case "$1" in
  -s) echo Linux ;;
  -m) echo ${arch} ;;
  *) echo Linux ;;
esac
`;
}

async function writeShim(dir: string, name: string, body: string): Promise<void> {
  await writeFileAt(path.join(dir, name), body, 0o755);
}

async function baseEnv(home: string, shimDir: string): Promise<Record<string, string>> {
  const tmp = path.join(home, "tmp");
  await mkdir(tmp, { recursive: true });
  return {
    PATH: `${shimDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    HOME: home,
    TMPDIR: tmp,
    DIRNESS_HOME: path.join(home, ".dirness"),
    DIRNESS_INSTALL_DIR: path.join(home, ".local", "bin"),
  };
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function runScript(args: string[], env: Record<string, string>): Promise<RunResult> {
  const proc = Bun.spawn([SH, INSTALL_SH, ...args], {
    env: { ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

describe("install.sh", () => {
  test("installs the binary and bootstraps the runtime home from a release", async () => {
    const tmp = await makeTempDir();
    const fixture = startFixture(releaseFiles());
    try {
      const home = path.join(tmp.dir, "home");
      const shimDir = path.join(tmp.dir, "bin");
      await mkdir(shimDir, { recursive: true });
      await writeShim(shimDir, "uname", unameShim("aarch64"));
      const env = { ...(await baseEnv(home, shimDir)), DIRNESS_RELEASE_BASE: fixture.base };

      const result = await runScript([], env);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("installed at");
      expect(result.stdout).toContain("Next steps:");

      const binary = path.join(home, ".local", "bin", "dirness");
      expect(await readFile(binary, "utf8")).toBe(FAKE_BINARY);
      expect((await stat(binary)).mode & 0o111).not.toBe(0);
      const check = Bun.spawnSync([binary, "--version"]);
      expect(check.stdout.toString().trim()).toBe("dirness 0.1.0");

      const runtime = path.join(home, ".dirness");
      expect((await stat(runtime)).mode & 0o777).toBe(0o700);
      expect(await readFile(path.join(runtime, "config.toml"), "utf8")).toBe(FIXTURE_CONFIG);
      expect((await stat(path.join(runtime, "config.toml"))).mode & 0o777).toBe(0o600);
      expect(await readFile(path.join(runtime, "secrets.toml"), "utf8")).toBe("");
      expect((await stat(path.join(runtime, "secrets.toml"))).mode & 0o777).toBe(0o600);
      expect(await readdir(path.join(home, ".local", "bin"))).toEqual(["dirness"]);
    } finally {
      await fixture.stop();
      await tmp.cleanup();
    }
  });

  test("rerun replaces the binary and keeps existing config and secrets", async () => {
    const tmp = await makeTempDir();
    const fixture = startFixture(releaseFiles());
    try {
      const home = path.join(tmp.dir, "home");
      const shimDir = path.join(tmp.dir, "bin");
      await mkdir(shimDir, { recursive: true });
      await writeShim(shimDir, "uname", unameShim("aarch64"));
      const env = { ...(await baseEnv(home, shimDir)), DIRNESS_RELEASE_BASE: fixture.base };

      const runtime = path.join(home, ".dirness");
      await mkdir(runtime, { recursive: true });
      await writeFileAt(path.join(runtime, "config.toml"), "# my config\n", 0o600);
      await writeFileAt(path.join(runtime, "secrets.toml"), 'example = "value"\n', 0o600);
      const binary = path.join(home, ".local", "bin", "dirness");
      await writeFileAt(binary, "#!/bin/sh\necho old\n", 0o755);

      const result = await runScript([], env);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("config.toml   kept");
      expect(await readFile(path.join(runtime, "config.toml"), "utf8")).toBe("# my config\n");
      expect(await readFile(path.join(runtime, "secrets.toml"), "utf8")).toBe('example = "value"\n');
      const check = Bun.spawnSync([binary, "--version"]);
      expect(check.stdout.toString().trim()).toBe("dirness 0.1.0");
      expect(await readdir(path.join(home, ".local", "bin"))).toEqual(["dirness"]);
    } finally {
      await fixture.stop();
      await tmp.cleanup();
    }
  });

  test("checksum mismatch aborts and leaves the installed binary alone", async () => {
    const tmp = await makeTempDir();
    const files = releaseFiles();
    files["/dirness-linux-arm64.sha256"] = `${"0".repeat(64)}  dirness-linux-arm64\n`;
    const fixture = startFixture(files);
    try {
      const home = path.join(tmp.dir, "home");
      const shimDir = path.join(tmp.dir, "bin");
      await mkdir(shimDir, { recursive: true });
      await writeShim(shimDir, "uname", unameShim("aarch64"));
      const env = { ...(await baseEnv(home, shimDir)), DIRNESS_RELEASE_BASE: fixture.base };

      const binary = path.join(home, ".local", "bin", "dirness");
      await writeFileAt(binary, "#!/bin/sh\necho old\n", 0o755);

      const result = await runScript([], env);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("checksum mismatch");
      const check = Bun.spawnSync([binary, "--version"]);
      expect(check.stdout.toString().trim()).toBe("old");
      expect(await readdir(path.join(home, ".local", "bin"))).toEqual(["dirness"]);
      expect(existsSync(path.join(home, ".dirness"))).toBe(false);
    } finally {
      await fixture.stop();
      await tmp.cleanup();
    }
  });

  test("rejects a non-arm64 machine before downloading", async () => {
    const tmp = await makeTempDir();
    const fixture = startFixture(releaseFiles());
    try {
      const home = path.join(tmp.dir, "home");
      const shimDir = path.join(tmp.dir, "bin");
      await mkdir(shimDir, { recursive: true });
      await writeShim(shimDir, "uname", unameShim("x86_64"));
      const env = { ...(await baseEnv(home, shimDir)), DIRNESS_RELEASE_BASE: fixture.base };

      const result = await runScript([], env);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("arm64");
      expect(fixture.requests).toEqual([]);
      expect(existsSync(path.join(home, ".local", "bin", "dirness"))).toBe(false);
    } finally {
      await fixture.stop();
      await tmp.cleanup();
    }
  });

  test("--help prints usage and touches nothing", async () => {
    const tmp = await makeTempDir();
    try {
      const home = path.join(tmp.dir, "home");
      const result = await runScript(["--help"], {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: home,
      });
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("usage: install.sh");
      expect(existsSync(home)).toBe(false);
    } finally {
      await tmp.cleanup();
    }
  });

  test("--from-source clones the repo and builds with bun", async () => {
    const tmp = await makeTempDir();
    try {
      const home = path.join(tmp.dir, "home");
      const shimDir = path.join(tmp.dir, "bin");
      await mkdir(shimDir, { recursive: true });
      await writeShim(shimDir, "uname", unameShim("aarch64"));

      const fakeBinarySrc = path.join(tmp.dir, "fake-binary");
      await writeFileAt(fakeBinarySrc, FAKE_BINARY, 0o755);
      await writeShim(
        shimDir,
        "bun",
        `#!/bin/sh
if [ "$1" = "run" ] && [ "$2" = "build" ]; then
  mkdir -p dist
  cp "$FAKE_BINARY_SRC" dist/dirness
  chmod 755 dist/dirness
  exit 0
fi
echo "unexpected bun call: $*" >&2
exit 1
`,
      );

      const repo = path.join(tmp.dir, "repo");
      await mkdir(repo, { recursive: true });
      await writeFileAt(path.join(repo, "package.json"), '{"name":"dirness","version":"0.1.0"}\n');
      await writeFileAt(path.join(repo, "config.example.toml"), FIXTURE_CONFIG);
      await writeFileAt(path.join(repo, "src", "main.ts"), "// placeholder\n");
      for (const args of [
        ["init", "-q", "-b", "main"],
        ["add", "-A"],
        ["-c", "user.email=test@example.com", "-c", "user.name=test", "commit", "-q", "-m", "init"],
      ]) {
        const git = Bun.spawnSync(["git", "-C", repo, ...args]);
        expect(git.exitCode).toBe(0);
      }

      const env = {
        ...(await baseEnv(home, shimDir)),
        DIRNESS_RELEASE_BASE: "http://127.0.0.1:1",
        DIRNESS_REPO_URL: `file://${repo}`,
        DIRNESS_SOURCE_REF: "main",
        FAKE_BINARY_SRC: fakeBinarySrc,
      };
      const result = await runScript(["--from-source"], env);
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("Building dirness from source (main)");
      expect(await readFile(path.join(home, ".local", "bin", "dirness"), "utf8")).toBe(FAKE_BINARY);
      expect(await readFile(path.join(home, ".dirness", "config.toml"), "utf8")).toBe(FIXTURE_CONFIG);
    } finally {
      await tmp.cleanup();
    }
  });
});
