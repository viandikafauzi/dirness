import { basenamePath, dirnamePath, isPathInside, joinPath, pathRelative, realPathOrNull, resolveUserPath } from "../platform/fs.ts";

export type PathResult = { ok: true; path: string } | { ok: false; error: string };

/**
 * Resolve a path for reading: the target must exist and its real path must be
 * inside one of the roots. Roots may be given unrealized; they are resolved here.
 */
export async function resolveReadablePath(rawPath: string, cwd: string, roots: string[]): Promise<PathResult> {
  if (rawPath.trim() === "") return { ok: false, error: "path is empty" };
  const candidate = resolveUserPath(rawPath, cwd);
  const real = await realPathOrNull(candidate);
  if (real === null) return { ok: false, error: `file not found: ${rawPath}` };
  const resolvedRoots = await Promise.all(roots.map((root) => realPathOrNull(root)));
  for (const root of resolvedRoots) {
    if (root !== null && isPathInside(root, real)) return { ok: true, path: real };
  }
  return { ok: false, error: `path is outside the allowed roots: ${rawPath}` };
}

/**
 * Resolve a path for writing: the target may not exist yet, but the nearest
 * existing ancestor is realpath-resolved and the result must stay inside root.
 */
export async function resolveWritablePath(rawPath: string, cwd: string, root: string): Promise<PathResult> {
  if (rawPath.trim() === "") return { ok: false, error: "path is empty" };
  const candidate = resolveUserPath(rawPath, cwd);
  const rootReal = (await realPathOrNull(root)) ?? root;

  let existing = candidate;
  let tail = "";
  for (;;) {
    const realExisting = await realPathOrNull(existing);
    if (realExisting !== null) {
      const resolved = tail === "" ? realExisting : joinPath(realExisting, tail);
      if (!isPathInside(rootReal, resolved)) {
        return { ok: false, error: `path is outside the workspace: ${rawPath}` };
      }
      return { ok: true, path: resolved };
    }
    const parent = dirnamePath(existing);
    if (parent === existing) break;
    tail = tail === "" ? basenamePath(existing) : joinPath(basenamePath(existing), tail);
    existing = parent;
  }
  return { ok: false, error: `path is outside the workspace: ${rawPath}` };
}

export function displayPath(workspace: string, path: string): string {
  if (isPathInside(workspace, path)) {
    const rel = pathRelative(workspace, path);
    return rel === "" ? "." : rel;
  }
  return path;
}
