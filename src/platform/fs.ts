// Filesystem helpers. Every Bun/node import in src lives in src/platform/.

import * as fs from "node:fs";
import { promises as fsp } from "node:fs";
import * as nodePath from "node:path";
import * as os from "node:os";
import { pathToFileURL } from "node:url";

/** file:// URL for dynamic import of a local module. */
export function fileUrl(p: string): string {
  return pathToFileURL(p).href;
}

export function homedir(): string {
  return os.homedir();
}

export function cwdDir(): string {
  return process.cwd();
}

export function joinPath(...parts: string[]): string {
  return nodePath.join(...parts);
}

export function dirnamePath(p: string): string {
  return nodePath.dirname(p);
}

export function basenamePath(p: string): string {
  return nodePath.basename(p);
}

export function isAbsolutePath(p: string): boolean {
  return nodePath.isAbsolute(p);
}

/** Relative path from `from` to `to` (may contain .. segments). */
export function pathRelative(from: string, to: string): string {
  return nodePath.relative(from, to);
}

/** True when `candidate` is the root itself or lexically inside it. */
export function isPathInside(root: string, candidate: string): boolean {
  const rel = nodePath.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !nodePath.isAbsolute(rel));
}

/**
 * Expand a leading `~` and resolve relative paths against `base`.
 * `home` defaults to the OS home directory.
 */
export function resolveUserPath(raw: string, base: string, home = os.homedir()): string {
  let p = raw;
  if (p === "~") p = home;
  else if (p.startsWith("~/")) p = nodePath.join(home, p.slice(2));
  if (!nodePath.isAbsolute(p)) p = nodePath.join(base, p);
  return nodePath.normalize(p);
}

export function statSyncOrNull(p: string): fs.Stats | null {
  try {
    return fs.statSync(p);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function readTextFileSync(p: string): string | undefined {
  try {
    return fs.readFileSync(p, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function existsSync(p: string): boolean {
  return statSyncOrNull(p) !== null;
}

export async function statOrNull(p: string): Promise<fs.Stats | null> {
  try {
    return await fsp.stat(p);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function readTextFile(p: string): Promise<string | undefined> {
  try {
    return await fsp.readFile(p, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export async function ensureDir(p: string, mode = 0o700): Promise<void> {
  await fsp.mkdir(p, { recursive: true, mode });
}

export async function writeTextFileAtomic(p: string, content: string, mode = 0o644): Promise<void> {
  await ensureDir(dirnamePath(p));
  const tmp = `${p}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
  try {
    await fsp.writeFile(tmp, content, { encoding: "utf8", mode });
    await fsp.rename(tmp, p);
  } catch (error) {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

export async function writeBytesFile(p: string, bytes: Uint8Array, mode = 0o644): Promise<void> {
  await ensureDir(dirnamePath(p));
  await fsp.writeFile(p, bytes, { mode });
  await fsp.chmod(p, mode);
}

export async function renamePath(from: string, to: string): Promise<void> {
  await fsp.rename(from, to);
}

export async function removePath(p: string): Promise<void> {
  await fsp.rm(p, { recursive: true, force: true });
}

export async function realPathOrNull(p: string): Promise<string | null> {
  try {
    return await fsp.realpath(p);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function listDir(p: string): Promise<string[]> {
  try {
    return await fsp.readdir(p);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export function listDirSync(p: string): string[] {
  try {
    return fs.readdirSync(p);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export function realPathSync(p: string): string | null {
  try {
    return fs.realpathSync(p);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export function isDirectory(p: string): boolean {
  return statSyncOrNull(p)?.isDirectory() === true;
}

/** Relative file paths under `root` (sorted), recursing up to maxDepth. Missing dir -> []. */
export async function walkFiles(root: string, maxDepth = 3): Promise<string[]> {
  const found: string[] = [];
  const visit = async (dir: string, prefix: string, depth: number): Promise<void> => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) await visit(joinPath(dir, entry.name), rel, depth + 1);
      else if (entry.isFile()) found.push(rel);
    }
  };
  await visit(root, "", 0);
  return found;
}
