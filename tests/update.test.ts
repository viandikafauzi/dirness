import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { parseUpdateArgs, resolveReleaseBase, updateDirness } from "../src/cli/update.ts";
import { makeTempDir } from "./helpers.ts";

const NEW_BINARY = '#!/bin/sh\necho "dirness 9.9.9"\n';

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

async function withRelease(
  content: string,
  checksum: string,
  run: (baseUrl: string, requests: string[]) => Promise<void>,
): Promise<void> {
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      requests.push(url.pathname);
      if (url.pathname === "/latest/dirness-linux-arm64") return new Response(content, { status: 200 });
      if (url.pathname === "/latest/dirness-linux-arm64.sha256") return new Response(checksum, { status: 200 });
      return new Response("not found", { status: 404 });
    },
  });
  try {
    await run(`http://127.0.0.1:${server.port}/latest`, requests);
  } finally {
    server.stop(true);
  }
}

async function makeTarget(tmpDir: string, name = "dirness"): Promise<{ dir: string; target: string }> {
  const dir = path.join(tmpDir, "bin");
  await mkdir(dir, { recursive: true });
  const target = path.join(dir, name);
  await writeFile(target, '#!/bin/sh\necho "dirness 0.1.0"\n');
  await chmod(target, 0o755);
  return { dir, target };
}

describe("dirness update", () => {
  test("parses --version and resolves the release base", () => {
    expect(parseUpdateArgs([])).toEqual({ ok: true, value: {} });
    expect(parseUpdateArgs(["--version", "0.2.0"])).toEqual({ ok: true, value: { version: "v0.2.0" } });
    expect(parseUpdateArgs(["--version=v1.2.3"])).toEqual({ ok: true, value: { version: "v1.2.3" } });
    expect(parseUpdateArgs(["--version"]).ok).toBe(false);
    expect(parseUpdateArgs(["--version="]).ok).toBe(false);
    expect(parseUpdateArgs(["--bogus"]).ok).toBe(false);
    expect(parseUpdateArgs(["tag"]).ok).toBe(false);

    expect(resolveReleaseBase({}, undefined)).toBe(
      "https://github.com/viandikafauzi/dirness/releases/latest/download",
    );
    expect(resolveReleaseBase({}, "v0.2.0")).toBe(
      "https://github.com/viandikafauzi/dirness/releases/download/v0.2.0",
    );
    expect(resolveReleaseBase({ DIRNESS_RELEASE_BASE: "http://mirror.example/base/" }, "v0.2.0")).toBe(
      "http://mirror.example/base",
    );
  });

  test("downloads, verifies the checksum, checks the binary, and replaces the target", async () => {
    const tmp = await makeTempDir();
    try {
      const { dir, target } = await makeTarget(tmp.dir);
      await withRelease(NEW_BINARY, `${sha256(NEW_BINARY)}  dirness-linux-arm64\n`, async (base, requests) => {
        const out: string[] = [];
        const err: string[] = [];
        const code = await updateDirness({
          env: { DIRNESS_RELEASE_BASE: base },
          out: (line) => out.push(line),
          err: (line) => err.push(line),
          targetPath: target,
          arch: "arm64",
          platform: "linux",
          currentVersion: "dirness 0.1.0",
        });
        expect(code).toBe(0);
        expect(err).toEqual([]);
        expect(requests).toEqual(["/latest/dirness-linux-arm64", "/latest/dirness-linux-arm64.sha256"]);
        expect(await readFile(target, "utf8")).toBe(NEW_BINARY);
        expect((await stat(target)).mode & 0o111).not.toBe(0);
        expect((await readdir(dir)).sort()).toEqual(["dirness"]);
        const text = out.join("\n");
        expect(text).toContain("checksum ok");
        expect(text).toContain("updated dirness dirness 0.1.0 -> dirness 9.9.9");
      });
    } finally {
      await tmp.cleanup();
    }
  });

  test("a checksum mismatch leaves the target untouched and cleans the staging file", async () => {
    const tmp = await makeTempDir();
    try {
      const { dir, target } = await makeTarget(tmp.dir);
      const before = await readFile(target, "utf8");
      await withRelease(NEW_BINARY, `${sha256("different binary")}  dirness-linux-arm64\n`, async (base) => {
        const err: string[] = [];
        const code = await updateDirness({
          env: { DIRNESS_RELEASE_BASE: base },
          out: () => undefined,
          err: (line) => err.push(line),
          targetPath: target,
          arch: "arm64",
          platform: "linux",
        });
        expect(code).toBe(1);
        expect(err.join("\n")).toContain("checksum mismatch");
        expect(await readFile(target, "utf8")).toBe(before);
        expect((await readdir(dir)).sort()).toEqual(["dirness"]);
      });
    } finally {
      await tmp.cleanup();
    }
  });

  test("a downloaded binary that fails --version is rejected and cleaned up", async () => {
    const tmp = await makeTempDir();
    try {
      const { dir, target } = await makeTarget(tmp.dir);
      const broken = "#!/bin/sh\nexit 1\n";
      await withRelease(broken, `${sha256(broken)}  dirness-linux-arm64\n`, async (base) => {
        const err: string[] = [];
        const code = await updateDirness({
          env: { DIRNESS_RELEASE_BASE: base },
          out: () => undefined,
          err: (line) => err.push(line),
          targetPath: target,
          arch: "arm64",
          platform: "linux",
        });
        expect(code).toBe(1);
        expect(err.join("\n")).toContain("failed verification");
        expect((await readdir(dir)).sort()).toEqual(["dirness"]);
      });
    } finally {
      await tmp.cleanup();
    }
  });

  test("rejects non-arm64 hosts, source runtime targets, and HTTP failures before touching the target", async () => {
    const tmp = await makeTempDir();
    try {
      const { target } = await makeTarget(tmp.dir);
      const err: string[] = [];
      const wrongArch = await updateDirness({
        env: {},
        out: () => undefined,
        err: (line) => err.push(line),
        targetPath: target,
        arch: "x64",
        platform: "linux",
        fetchImpl: async () => {
          throw new Error("should not fetch");
        },
      });
      expect(wrongArch).toBe(2);
      expect(err.join("\n")).toContain("Linux arm64 only");

      const bunTarget = await makeTarget(tmp.dir, "bun");
      const sourceErr: string[] = [];
      const sourceCode = await updateDirness({
        env: {},
        out: () => undefined,
        err: (line) => sourceErr.push(line),
        targetPath: bunTarget.target,
        arch: "arm64",
        platform: "linux",
        fetchImpl: async () => {
          throw new Error("should not fetch");
        },
      });
      expect(sourceCode).toBe(1);
      expect(sourceErr.join("\n")).toContain("installed dirness binary");

      const httpErr: string[] = [];
      await withRelease(NEW_BINARY, `${sha256(NEW_BINARY)}  dirness-linux-arm64\n`, async (base) => {
        const code = await updateDirness({
          env: { DIRNESS_RELEASE_BASE: `${base}/nope` },
          out: () => undefined,
          err: (line) => httpErr.push(line),
          targetPath: target,
          arch: "arm64",
          platform: "linux",
        });
        expect(code).toBe(1);
        expect(httpErr.join("\n")).toContain("HTTP 404");
      });
    } finally {
      await tmp.cleanup();
    }
  });
});
