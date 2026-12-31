import { joinPath, listDirSync, readTextFile, readTextFileSync, removePath, statSyncOrNull, writeTextFileAtomic } from "../platform/fs.ts";
import type { Logger } from "../platform/log.ts";
import { nowMs } from "../platform/clock.ts";

export type SkillCreator = "agent" | "review" | "user";

export interface SkillMeta {
  name: string;
  description: string;
  /** Absolute path of SKILL.md. */
  path: string;
  /** Absolute path of the skill directory. */
  dir: string;
  createdBy: SkillCreator;
  pinned: boolean;
  createdAt: string | null;
}

export interface SkillLibraryOptions {
  skillsDir: string;
  maxDescriptionChars: number;
  logger: Logger;
  clock?: () => number;
}

export interface ParsedSkillFile {
  frontmatter: Record<string, string>;
  body: string;
}

export interface SkillWriteResult {
  ok: boolean;
  meta?: SkillMeta;
  error?: string;
}

export const MAX_SKILL_NAME_CHARS = 64;
export const MAX_SKILL_BODY_CHARS = 40000;
const SKILL_NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;

/** Parse the simple `---` frontmatter block at the top of a SKILL.md file. */
export function parseSkillFile(raw: string): ParsedSkillFile | null {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  if (lines[0]?.trim() !== "---") return null;
  let close = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]?.trim() === "---") {
      close = i;
      break;
    }
  }
  if (close === -1) return null;
  const frontmatter: Record<string, string> = {};
  for (const line of lines.slice(1, close)) {
    if (line.trim() === "") continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    let value = line.slice(colon + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }
    if (key !== "") frontmatter[key] = value;
  }
  return { frontmatter, body: lines.slice(close + 1).join("\n") };
}

export function validateSkillName(name: string): string | null {
  if (name === "") return "skill name is empty";
  if (!SKILL_NAME_RE.test(name)) {
    return `invalid skill name "${name}": use lowercase letters, digits, dot, underscore, or hyphen`;
  }
  if (name.length > MAX_SKILL_NAME_CHARS) {
    return `skill name is too long (${name.length} chars; max ${MAX_SKILL_NAME_CHARS})`;
  }
  return null;
}

export function validateSkillDescription(
  description: string,
  maxChars: number,
  options: { requirePeriod?: boolean } = {},
): string | null {
  if (description.trim() === "") return "description is empty";
  if (description.includes("\n") || description.includes("\r")) return "description must be one line";
  if (description.length > maxChars) {
    return `description is too long (${description.length} chars; max ${maxChars})`;
  }
  if (options.requirePeriod !== false && !description.endsWith(".")) {
    return "description must end with a period";
  }
  return null;
}

export function validateSkillBody(body: string): string | null {
  if (body.trim() === "") return "body is empty";
  if (body.length > MAX_SKILL_BODY_CHARS) {
    return `body is too long (${body.length} chars; max ${MAX_SKILL_BODY_CHARS})`;
  }
  return null;
}

export function renderSkillFile(input: {
  name: string;
  description: string;
  body: string;
  createdBy: "agent" | "review";
  createdAt: string;
  pinned?: boolean;
}): string {
  const lines = [
    "---",
    `name: ${input.name}`,
    `description: ${input.description}`,
    `created_by: ${input.createdBy}`,
    `created_at: ${input.createdAt}`,
  ];
  if (input.pinned === true) lines.push("pin: true");
  lines.push("---");
  const body = input.body.replace(/\r\n/g, "\n");
  const tail = body.endsWith("\n") ? body : `${body}\n`;
  return `${lines.join("\n")}\n${tail}`;
}

/** The `## Skills` block for the frozen system prompt (SPEC 9.2). */
export function renderSkillsBlock(skills: readonly SkillMeta[]): string {
  const lines = [
    "## Skills",
    "",
    "Before replying, check the skill list. When one matches the task, load it with `read` and follow it. If a skill turns out wrong or incomplete, fix it with `skill_manage`. After a non-trivial reusable workflow, record it with `skill_manage`.",
    "",
    "<available_skills>",
  ];
  for (const skill of skills) lines.push(`- ${skill.name}: ${skill.description} (${skill.path})`);
  lines.push("</available_skills>");
  return lines.join("\n");
}

function parseCreator(value: string | undefined): SkillCreator {
  if (value === "agent") return "agent";
  if (value === "review") return "review";
  return "user";
}

function parsePinned(value: string | undefined): boolean {
  return value === "true" || value === "yes";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
 * The in-memory skill index plus the only writer of the skills directory.
 * Writes are serialized in-process and atomic; the index is rescanned after
 * every mutation and at construction.
 */
export class SkillLibrary {
  private skills: SkillMeta[] = [];
  private chain: Promise<void> = Promise.resolve();
  private readonly clock: () => number;

  constructor(private readonly options: SkillLibraryOptions) {
    this.clock = options.clock ?? nowMs;
    this.scan();
  }

  scan(): SkillMeta[] {
    const found: SkillMeta[] = [];
    for (const entry of listDirSync(this.options.skillsDir).sort()) {
      if (entry.startsWith(".")) continue;
      const dir = joinPath(this.options.skillsDir, entry);
      const stat = statSyncOrNull(dir);
      if (stat === null || !stat.isDirectory()) continue;
      const file = joinPath(dir, "SKILL.md");
      const raw = readTextFileSync(file);
      if (raw === undefined) {
        this.options.logger.warn("skill_invalid", { name: entry, reason: "missing SKILL.md" });
        continue;
      }
      const parsed = parseSkillFile(raw);
      if (parsed === null) {
        this.options.logger.warn("skill_invalid", { name: entry, reason: "missing frontmatter" });
        continue;
      }
      const name = parsed.frontmatter.name ?? "";
      const description = parsed.frontmatter.description ?? "";
      const nameError = validateSkillName(name);
      if (nameError !== null) {
        this.options.logger.warn("skill_invalid", { name: entry, reason: nameError });
        continue;
      }
      if (name !== entry) {
        this.options.logger.warn("skill_invalid", { name: entry, reason: "directory name does not match skill name" });
        continue;
      }
      const descriptionError = validateSkillDescription(description, this.options.maxDescriptionChars, {
        requirePeriod: false,
      });
      if (descriptionError !== null) {
        this.options.logger.warn("skill_invalid", { name: entry, reason: descriptionError });
        continue;
      }
      found.push({
        name,
        description,
        path: file,
        dir,
        createdBy: parseCreator(parsed.frontmatter.created_by),
        pinned: parsePinned(parsed.frontmatter.pin),
        createdAt: parsed.frontmatter.created_at ?? null,
      });
    }
    found.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    this.skills = found;
    return this.skills;
  }

  list(): readonly SkillMeta[] {
    return this.skills;
  }

  get(name: string): SkillMeta | undefined {
    return this.skills.find((skill) => skill.name === name);
  }

  dirFor(name: string): string {
    return joinPath(this.options.skillsDir, name);
  }

  pathFor(name: string): string {
    return joinPath(this.options.skillsDir, name, "SKILL.md");
  }

  async read(name: string): Promise<{ meta: SkillMeta; raw: string; body: string } | undefined> {
    const meta = this.get(name);
    if (meta === undefined) return undefined;
    const raw = await readTextFile(meta.path);
    if (raw === undefined) return undefined;
    const parsed = parseSkillFile(raw);
    return { meta, raw, body: parsed?.body ?? "" };
  }

  private async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.chain;
    let release!: () => void;
    this.chain = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  async create(input: {
    name: string;
    description: string;
    body: string;
    createdBy?: "agent" | "review";
  }): Promise<SkillWriteResult> {
    return this.exclusive(async () => {
      const nameError = validateSkillName(input.name);
      if (nameError !== null) return { ok: false, error: nameError };
      const descriptionError = validateSkillDescription(input.description, this.options.maxDescriptionChars);
      if (descriptionError !== null) return { ok: false, error: descriptionError };
      const bodyError = validateSkillBody(input.body);
      if (bodyError !== null) return { ok: false, error: bodyError };
      if (this.get(input.name) !== undefined || statSyncOrNull(this.dirFor(input.name)) !== null) {
        return { ok: false, error: `skill already exists: ${input.name}` };
      }
      const file = renderSkillFile({
        name: input.name,
        description: input.description,
        body: input.body,
        createdBy: input.createdBy ?? "agent",
        createdAt: new Date(this.clock()).toISOString(),
      });
      try {
        await writeTextFileAtomic(this.pathFor(input.name), file);
      } catch (error) {
        return { ok: false, error: `skill write failed: ${messageOf(error)}` };
      }
      this.scan();
      const meta = this.get(input.name);
      if (meta === undefined) return { ok: false, error: "skill was not indexed after write" };
      return { ok: true, meta };
    });
  }

  async patch(input: { name: string; oldString: string; newString: string }): Promise<SkillWriteResult> {
    return this.exclusive(async () => {
      const meta = this.get(input.name);
      if (meta === undefined) return { ok: false, error: `skill not found: ${input.name}` };
      if (input.oldString === "") return { ok: false, error: "oldString must not be empty" };
      const raw = (await readTextFile(meta.path)) ?? "";
      const count = countOccurrences(raw, input.oldString);
      if (count === 0) return { ok: false, error: `oldString not found in ${input.name}` };
      if (count > 1) return { ok: false, error: `oldString occurs ${count} times in ${input.name}; it must be unique` };
      const index = raw.indexOf(input.oldString);
      const updated = raw.slice(0, index) + input.newString + raw.slice(index + input.oldString.length);
      const parsed = parseSkillFile(updated);
      if (parsed === null) return { ok: false, error: "patch would break the skill frontmatter" };
      const descriptionError = validateSkillDescription(
        parsed.frontmatter.description ?? "",
        this.options.maxDescriptionChars,
        { requirePeriod: false },
      );
      if (descriptionError !== null) return { ok: false, error: descriptionError };
      const bodyError = validateSkillBody(parsed.body);
      if (bodyError !== null) return { ok: false, error: bodyError };
      try {
        await writeTextFileAtomic(meta.path, updated);
      } catch (error) {
        return { ok: false, error: `skill write failed: ${messageOf(error)}` };
      }
      this.scan();
      const after = this.get(input.name);
      if (after === undefined) return { ok: false, error: "skill was not indexed after patch" };
      return { ok: true, meta: after };
    });
  }

  async remove(name: string): Promise<SkillWriteResult> {
    return this.exclusive(async () => {
      const meta = this.get(name);
      if (meta === undefined) return { ok: false, error: `skill not found: ${name}` };
      try {
        await removePath(meta.dir);
      } catch (error) {
        return { ok: false, error: `skill delete failed: ${messageOf(error)}` };
      }
      this.scan();
      return { ok: true, meta };
    });
  }
}
