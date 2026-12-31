import {
  joinPath,
  readTextFile,
  readTextFileSync,
  statSyncOrNull,
  writeTextFileAtomic,
} from "../platform/fs.ts";

export type MemoryFileKey = "memory" | "user";

export const MEMORY_FILE_NAMES: Record<MemoryFileKey, string> = {
  memory: "MEMORY.md",
  user: "USER.md",
};

export interface MemoryStoreOptions {
  memoryDir: string;
  maxCharsMemory: number;
  maxCharsUser: number;
}

export interface MemoryWriteResult {
  ok: boolean;
  text?: string;
  error?: string;
}

interface CacheEntry {
  text: string;
  mtimeMs: number;
  size: number;
  exists: boolean;
}

function countOccurrences(text: string, needle: string): number {
  if (needle === "") return 0;
  let count = 0;
  let index = 0;
  for (;;) {
    const found = text.indexOf(needle, index);
    if (found === -1) break;
    count += 1;
    index = found + needle.length;
  }
  return count;
}

/**
 * MEMORY.md and USER.md: cached in process memory, re-read only when mtime or
 * size changes, and the only writer of the memory files (SPEC 9.1, 12.2).
 */
export class MemoryStore {
  private readonly cache: Record<MemoryFileKey, CacheEntry | null> = { memory: null, user: null };

  constructor(private readonly options: MemoryStoreOptions) {}

  fileNameFor(file: MemoryFileKey): string {
    return MEMORY_FILE_NAMES[file];
  }

  pathFor(file: MemoryFileKey): string {
    return joinPath(this.options.memoryDir, MEMORY_FILE_NAMES[file]);
  }

  capFor(file: MemoryFileKey): number {
    return file === "memory" ? this.options.maxCharsMemory : this.options.maxCharsUser;
  }

  /** Both files as of now, with the mtime cache check (call once per user turn). */
  snapshot(): { memory: string; user: string } {
    return { memory: this.read("memory"), user: this.read("user") };
  }

  read(file: MemoryFileKey): string {
    const path = this.pathFor(file);
    const stat = statSyncOrNull(path);
    const cached = this.cache[file];
    if (stat === null) {
      if (cached === null || cached.exists) {
        this.cache[file] = { text: "", mtimeMs: 0, size: 0, exists: false };
      }
      return "";
    }
    if (cached !== null && cached.exists && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      return cached.text;
    }
    const text = readTextFileSync(path) ?? "";
    this.cache[file] = { text, mtimeMs: stat.mtimeMs, size: stat.size, exists: true };
    return text;
  }

  private async freshRead(file: MemoryFileKey): Promise<string> {
    return (await readTextFile(this.pathFor(file))) ?? "";
  }

  private capError(file: MemoryFileKey, existing: string, next: string): string | null {
    const cap = this.capFor(file);
    if (next.length > cap) {
      return `${MEMORY_FILE_NAMES[file]} would exceed its cap: ${next.length} chars > ${cap} (current ${existing.length} chars)`;
    }
    return null;
  }

  private async write(file: MemoryFileKey, next: string): Promise<MemoryWriteResult> {
    try {
      await writeTextFileAtomic(this.pathFor(file), next);
    } catch (error) {
      return { ok: false, error: `memory write failed: ${error instanceof Error ? error.message : String(error)}` };
    }
    this.cache[file] = null;
    return { ok: true, text: next };
  }

  /** Append content as a new paragraph (blank line separated). */
  async add(file: MemoryFileKey, content: string): Promise<MemoryWriteResult> {
    const addition = content.trim();
    if (addition === "") return { ok: false, error: "content is empty" };
    const existing = await this.freshRead(file);
    const base = existing.trimEnd();
    const next = base === "" ? `${addition}\n` : `${base}\n\n${addition}\n`;
    const capError = this.capError(file, existing, next);
    if (capError !== null) return { ok: false, error: capError };
    return this.write(file, next);
  }

  /** Replace the single occurrence of oldText; refused on zero or several matches. */
  async replace(file: MemoryFileKey, oldText: string, newText: string): Promise<MemoryWriteResult> {
    if (oldText === "") return { ok: false, error: "oldText is empty" };
    const existing = await this.freshRead(file);
    const count = countOccurrences(existing, oldText);
    if (count === 0) return { ok: false, error: `oldText not found in ${MEMORY_FILE_NAMES[file]}` };
    if (count > 1) {
      return { ok: false, error: `oldText occurs ${count} times in ${MEMORY_FILE_NAMES[file]}; it must be unique` };
    }
    const index = existing.indexOf(oldText);
    const next = existing.slice(0, index) + newText + existing.slice(index + oldText.length);
    const capError = this.capError(file, existing, next);
    if (capError !== null) return { ok: false, error: capError };
    return this.write(file, next);
  }

  /** Remove the single occurrence of oldText and one adjacent blank-line seam. */
  async remove(file: MemoryFileKey, oldText: string): Promise<MemoryWriteResult> {
    if (oldText === "") return { ok: false, error: "oldText is empty" };
    const existing = await this.freshRead(file);
    const count = countOccurrences(existing, oldText);
    if (count === 0) return { ok: false, error: `oldText not found in ${MEMORY_FILE_NAMES[file]}` };
    if (count > 1) {
      return { ok: false, error: `oldText occurs ${count} times in ${MEMORY_FILE_NAMES[file]}; it must be unique` };
    }
    const index = existing.indexOf(oldText);
    const joined = existing.slice(0, index) + existing.slice(index + oldText.length);
    let next = joined.replace(/^\n+/, "").replace(/\n{3,}/g, "\n\n").replace(/\n{2,}$/, "\n");
    if (next.trim() === "") next = "";
    return this.write(file, next);
  }
}

/** Render the user-entry context block for a memory snapshot (SPEC 10.2). */
export function renderMemoryContext(snapshot: { memory: string; user: string }): string | null {
  const parts: string[] = [];
  if (snapshot.memory.trim() !== "") parts.push(`## MEMORY.md\n${snapshot.memory.trimEnd()}`);
  if (snapshot.user.trim() !== "") parts.push(`## USER.md\n${snapshot.user.trimEnd()}`);
  return parts.length === 0 ? null : parts.join("\n\n");
}
