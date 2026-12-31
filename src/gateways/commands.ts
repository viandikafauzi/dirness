import type { Config } from "../config/types.ts";
import type { Db } from "../platform/sqlite.ts";
import { deleteBinding, getSession, setSessionTitle } from "../sessions/store.ts";
import type { SkillLibrary } from "../skills/store.ts";
import { VERSION } from "../version.ts";

/** Built-in slash commands answered by the harness without a model call. */
export interface CommandContext {
  db: Db;
  config: Config;
  /** Binding key of the chat this command arrived on, e.g. `cli:chat` or `tg:<chat id>`. */
  bindingKey: string;
  /** Currently bound session, when one exists; commands never create one. */
  sessionId?: string;
  skills: SkillLibrary;
  /** Abort the active turn for this chat; true when one was aborted. */
  stopActiveTurn: () => boolean;
  /** Summarize older history on a session now; resolves the line to show. */
  compactNow: (sessionId: string) => Promise<string>;
}

export interface CommandResult {
  /** Lines to show the user; empty means nothing. */
  output: string[];
  /** When set, the interface runs a turn with this text instead of answering directly. */
  run?: { text: string; learn?: boolean };
}

export const BUILTIN_COMMANDS: ReadonlyArray<{ usage: string; description: string }> = [
  { usage: "/new", description: "end this chat's session; the next message starts a fresh one" },
  { usage: "/compact", description: "summarize older history in this session now" },
  { usage: "/stop", description: "abort the active turn in this chat" },
  { usage: "/status", description: "model, session, title, turn, queue, skills, jobs, version" },
  { usage: "/skills", description: "list skills (name and description)" },
  { usage: "/learn <text>", description: "run a skill-writing turn, then force the combined review" },
  { usage: "/title [text]", description: "show or set this session's title" },
  { usage: "/help", description: "list these commands" },
];

export function learnPrompt(keyword: string): string {
  return [
    "Learn from this conversation and update the skill library.",
    "",
    `Keyword: ${keyword}`,
    "",
    "Review what we just did in this session. Use read to check any relevant existing skill, then use skill_manage to create or patch one. Prefer patching an existing skill; create a new class-level skill only when nothing fits. Keep the description at most 60 characters and end it with a period. Record the durable procedure, not the story of this session.",
  ].join("\n");
}

export function parseSlashInput(line: string): { name: string; args: string } {
  const trimmed = line.trim();
  const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  return { name: match?.[1] ?? "", args: (match?.[2] ?? "").trim() };
}

function statusLines(ctx: CommandContext): string[] {
  const session = ctx.sessionId !== undefined ? getSession(ctx.db, ctx.sessionId) : undefined;
  const jobs = ctx.db.query("SELECT count(*) AS n FROM cron_jobs WHERE enabled = 1").get() as { n: number };
  return [
    `model: ${ctx.config.agent.provider}/${ctx.config.agent.model}`,
    `session: ${session?.id ?? "(none)"}`,
    `title: ${session?.title ?? "(untitled)"}`,
    "turn: idle",
    "queue: 0",
    `skills: ${ctx.skills.list().length}`,
    `jobs: ${jobs.n}`,
    `version: ${VERSION}`,
  ];
}

export async function executeSlashCommand(line: string, ctx: CommandContext): Promise<CommandResult> {
  const { name, args } = parseSlashInput(line);

  if (name === "/help") {
    return {
      output: ["commands:", ...BUILTIN_COMMANDS.map((command) => `  ${command.usage.padEnd(15)} ${command.description}`)],
    };
  }
  if (name === "/new") {
    deleteBinding(ctx.db, ctx.bindingKey);
    return { output: ["new session will start on the next message"] };
  }
  if (name === "/compact") {
    if (ctx.sessionId === undefined) return { output: ["no session yet; send a message first"] };
    return { output: [await ctx.compactNow(ctx.sessionId)] };
  }
  if (name === "/stop") {
    return { output: [ctx.stopActiveTurn() ? "stopped the active turn" : "no active turn"] };
  }
  if (name === "/status") {
    return { output: statusLines(ctx) };
  }
  if (name === "/skills") {
    const skills = ctx.skills.list();
    if (skills.length === 0) return { output: ["no skills"] };
    return { output: skills.map((skill) => `- ${skill.name}: ${skill.description}`) };
  }
  if (name === "/learn") {
    if (args === "") return { output: ["usage: /learn <text>"] };
    return { output: [], run: { text: learnPrompt(args), learn: true } };
  }
  if (name === "/title") {
    if (ctx.sessionId === undefined) {
      return { output: ["no session yet; send a message first"] };
    }
    if (args === "") {
      const title = getSession(ctx.db, ctx.sessionId)?.title;
      return { output: [title !== null && title !== undefined && title !== "" ? title : "(untitled)"] };
    }
    setSessionTitle(ctx.db, ctx.sessionId, args);
    return { output: [`title set: ${args}`] };
  }
  return { output: [`unknown command ${name} (try /help)`] };
}
