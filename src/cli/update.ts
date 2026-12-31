// `dirness update`: download the latest (or a specific) release binary,
// verify its SHA-256, stage and verify it with --version, then atomically
// replace the running executable. No auto-update: only this explicit command.

import { basenamePath, dirnamePath, joinPath, removePath, renamePath, writeBytesFile } from "../platform/fs.ts";
import { sha256HexBytes } from "../platform/hash.ts";
import { newId } from "../platform/random.ts";
import { executablePath, runtimeArch, runtimePlatform } from "../platform/runtime.ts";
import { runProcess } from "../platform/spawn.ts";
import { VERSION } from "../version.ts";
import type { CliIo } from "./io.ts";

const REPO = "viandikafauzi/dirness";
export const BINARY_ASSET = "dirness-linux-arm64";
export const CHECKSUM_ASSET = "dirness-linux-arm64.sha256";

export interface ParsedUpdateArgs {
  version?: string;
}

/** Normalize a tag the way install.sh does: bare "0.2.0" becomes "v0.2.0". */
export function normalizeVersionTag(raw: string): string {
  const value = raw.trim();
  if (value === "" || value.startsWith("v")) return value;
  return `v${value}`;
}

export function parseUpdateArgs(argv: string[]): { ok: true; value: ParsedUpdateArgs } | { ok: false; error: string } {
  let version: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === "--version") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return { ok: false, error: "--version needs a tag" };
      version = normalizeVersionTag(value);
      if (version === "") return { ok: false, error: "--version needs a tag" };
      i += 1;
      continue;
    }
    if (arg.startsWith("--version=")) {
      const value = normalizeVersionTag(arg.slice("--version=".length));
      if (value === "") return { ok: false, error: "--version needs a tag" };
      version = value;
      continue;
    }
    if (arg.startsWith("--")) return { ok: false, error: `unknown option ${arg}` };
    return { ok: false, error: `unexpected argument ${arg}` };
  }
  return { ok: true, value: version === undefined ? {} : { version } };
}

/**
 * Release base URL. Matches install.sh: an explicit DIRNESS_RELEASE_BASE wins
 * (mirrors/tests); otherwise a version tag selects that release, else latest.
 */
export function resolveReleaseBase(env: NodeJS.ProcessEnv, version?: string): string {
  const override = env.DIRNESS_RELEASE_BASE;
  if (override !== undefined && override.trim() !== "") return override.trim().replace(/\/+$/, "");
  if (version !== undefined && version !== "") {
    return `https://github.com/${REPO}/releases/download/${version}`;
  }
  return `https://github.com/${REPO}/releases/latest/download`;
}

/** Minimal fetch seam for update downloads (tests can inject a stub). */
export type UpdateFetch = (url: string) => Promise<Response>;

export interface UpdateOptions {
  env?: NodeJS.ProcessEnv;
  out?: (line: string) => void;
  err?: (line: string) => void;
  fetchImpl?: UpdateFetch;
  /** Test overrides; defaults to the running executable and this machine. */
  targetPath?: string;
  arch?: string;
  platform?: string;
  currentVersion?: string;
  verifyRun?: (path: string) => Promise<{ ok: boolean; output: string; error?: string }>;
}

async function defaultVerifyRun(path: string): Promise<{ ok: boolean; output: string; error?: string }> {
  const result = await runProcess({
    command: path,
    args: ["--version"],
    cwd: dirnamePath(path),
    env: { PATH: "/usr/local/bin:/usr/bin:/bin", LANG: "C.UTF-8" },
    timeoutMs: 10000,
    maxOutputBytes: 4096,
  });
  if (result.spawnError !== undefined) return { ok: false, output: result.output, error: result.spawnError };
  if (result.timedOut) return { ok: false, output: result.output, error: "timed out" };
  if (result.aborted) return { ok: false, output: result.output, error: "aborted" };
  if (result.exitCode !== 0) {
    return { ok: false, output: result.output, error: `exit code ${result.exitCode ?? "unknown"}` };
  }
  return { ok: true, output: result.output };
}

async function fetchOk(fetchImpl: UpdateFetch, url: string): Promise<Response> {
  let response: Response;
  try {
    response = await fetchImpl(url);
  } catch (error) {
    throw new Error(`download failed: ${url}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!response.ok) throw new Error(`download failed: ${url} (HTTP ${response.status})`);
  return response;
}

/** Download, verify, and replace the installed binary. Returns the CLI exit code. */
export async function updateDirness(
  options: UpdateOptions & { version?: string } = {},
): Promise<number> {
  const env = options.env ?? process.env;
  const out = options.out ?? ((line: string) => {
    process.stdout.write(`${line}\n`);
  });
  const err = options.err ?? ((line: string) => {
    process.stderr.write(`${line}\n`);
  });
  const fetchImpl = options.fetchImpl ?? fetch;
  const platform = options.platform ?? runtimePlatform();
  const arch = options.arch ?? runtimeArch();
  const currentVersion = options.currentVersion ?? VERSION;

  if (platform !== "linux" || arch !== "arm64") {
    err(`dirness update: dirness releases are Linux arm64 only (this machine is ${platform}/${arch})`);
    return 2;
  }
  const targetPath = options.targetPath ?? executablePath();
  const targetName = basenamePath(targetPath);
  if (targetName === "bun" || targetName.startsWith("bun")) {
    err("dirness update: run this from the installed dirness binary, not from `bun`");
    return 1;
  }

  const base = resolveReleaseBase(env, options.version);
  const binaryUrl = `${base}/${BINARY_ASSET}`;
  const checksumUrl = `${base}/${CHECKSUM_ASSET}`;
  const label = options.version ?? "latest";
  out(`fetching dirness ${label} from ${base}`);

  let stagedPath: string | null = null;
  try {
    const binaryResponse = await fetchOk(fetchImpl, binaryUrl);
    const bytes = new Uint8Array(await binaryResponse.arrayBuffer());
    const checksumResponse = await fetchOk(fetchImpl, checksumUrl);
    const checksumText = await checksumResponse.text();
    const expected = (checksumText.trim().split(/\s+/)[0] ?? "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error(`invalid checksum file: ${checksumUrl}`);
    const actual = sha256HexBytes(bytes);
    if (actual !== expected) throw new Error(`checksum mismatch: expected ${expected}, got ${actual}`);
    out(`checksum ok (sha256 ${expected.slice(0, 12)}…)`);

    stagedPath = joinPath(dirnamePath(targetPath), `.dirness.new.${newId()}`);
    await writeBytesFile(stagedPath, bytes, 0o755);
    const verify = options.verifyRun ?? defaultVerifyRun;
    const checked = await verify(stagedPath);
    if (!checked.ok) {
      throw new Error(`downloaded binary failed verification${checked.error === undefined ? "" : `: ${checked.error}`}`);
    }
    await renamePath(stagedPath, targetPath);
    stagedPath = null;
    const downloadedVersion = checked.output.trim() === "" ? "unknown" : checked.output.trim();
    out(`updated dirness ${currentVersion} -> ${downloadedVersion} at ${targetPath}`);
    return 0;
  } catch (error) {
    err(`dirness update: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    if (stagedPath !== null) await removePath(stagedPath).catch(() => undefined);
  }
}

export async function cmdUpdate(argv: string[], io: CliIo = {}): Promise<number> {
  const env = io.env ?? process.env;
  const out = io.out ?? ((line: string) => {
    process.stdout.write(`${line}\n`);
  });
  const err = io.err ?? ((line: string) => {
    process.stderr.write(`${line}\n`);
  });
  const parsed = parseUpdateArgs(argv);
  if (!parsed.ok) {
    err(`dirness update: ${parsed.error}`);
    err("usage: dirness update [--version <tag>]");
    return 2;
  }
  return updateDirness({
    env,
    out,
    err,
    ...(parsed.value.version === undefined ? {} : { version: parsed.value.version }),
  });
}
