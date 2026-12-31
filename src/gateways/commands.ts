import type { ExtCommand } from "../extensions/api.ts";
import type { Config } from "../config/types.ts";
import { EDITABLE_SETTINGS, findSetting, setConfigValue } from "../config/edit.ts";
import type { Db } from "../platform/sqlite.ts";
import type { ModelLimits, ModelLimitsLookup } from "../providers/model-limits.ts";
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
  /** Extension commands by name (without leading slash). */
  extensionCommands?: ReadonlyMap<string, ExtCommand>;
  /** True when a turn is active in that session. */
  turnActiveFor?: (sessionId: string) => boolean;
  /** Active turn/queue state for /status. */
  turnInfo?: () => { active: boolean; queueLength: number };
  /** Hook seam when /new ends the bound session. */
  endSession?: (sessionId: string) => Promise<void> | void;
  /** Path to config.toml for /config persistence. */
  configFile?: string;
  /** Called after /config changed a value live (TUI rerender, provider swap). */
  onConfigChanged?: (key: string) => Promise<void> | void;
  /** Resolve model limits before saving a model change, when the host can list models. */
  resolveModelLimits?: (model: string) => Promise<ModelLimitsLookup>;
  /** Apply resolved model limits to the live runner after a model change. */
  setModelLimits?: (limits: ModelLimits) => void;
  /** Present when the host can restart the serve process (enables /restart). */
  restartService?: () => void | Promise<void>;
  /** Current YOLO bypass state, when the host supports /yolo. */
  yoloEnabled?: () => boolean;
  /** Set YOLO; returns the resulting state. */
  setYolo?: (enabled: boolean) => boolean;
}

export interface CommandResult {
  /** Lines to show the user; empty means nothing. */
  output: string[];
  /** When set, the interface runs a turn with this text instead of answering directly. */
  run?: { text: string; learn?: boolean };
  /** The host should restart the serve process after delivering `output`. */
  restart?: boolean;
}

export const BUILTIN_COMMANDS: ReadonlyArray<{ usage: string; description: string }> = [
  { usage: "/new", description: "end this chat's session; the next message starts a fresh one" },
  { usage: "/compact", description: "summarize older history in this session now" },
  { usage: "/model [name]", description: "TUI opens the provider model picker; with a name sets it directly" },
  { usage: "/thinking [level]", description: "show or change reasoning: off | low | medium | high" },
  { usage: "/reasoning [level]", description: "alias for /thinking" },
  { usage: "/stop", description: "abort the active turn in this chat" },
  { usage: "/status", description: "model, session, title, turn, queue, skills, jobs, version" },
  { usage: "/skills", description: "list skills (name and description)" },
  { usage: "/learn <text>", description: "run a skill-writing turn, then force the combined review" },
  { usage: "/title [text]", description: "show or set this session's title" },
  { usage: "/config [key] [value]", description: "show or change settings live (saved to config.toml)" },
  { usage: "/yolo [on|off]", description: "toggle approval bypass for this process (off by default)" },
  { usage: "/restart", description: "restart the dirness serve process (Telegram/serve)" },
  { usage: "/exit", description: "leave the local chat" },
  { usage: "/quit", description: "alias for /exit" },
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

async function applyConfigSetting(ctx: CommandContext, key: string, rawValue: string): Promise<CommandResult> {
  const setting = findSetting(key);
  if (setting === undefined) {
    return { output: [`unknown setting "${key}" (try /config)`] };
  }
  const value = rawValue.trim();
  if (value === "") {
    return { output: [`${setting.key} = ${setting.get(ctx.config)}`] };
  }
  if (ctx.configFile === undefined) {
    return { output: ["config: config file path is not available here"] };
  }
  let limits: ModelLimits | undefined;
  if (setting.key === "agent.model" && ctx.resolveModelLimits !== undefined) {
    const lookup = await ctx.resolveModelLimits(value);
    if (!lookup.ok) return { output: [`config: ${lookup.error}`] };
    limits = lookup.limits;
  }
  const result = await setConfigValue({
    configFile: ctx.configFile,
    config: ctx.config,
    key: setting.key,
    rawValue: value,
  });
  if (!result.ok) return { output: [`config: ${result.error}`] };
  if (limits !== undefined) ctx.setModelLimits?.(limits);
  if (ctx.onConfigChanged !== undefined) {
    try {
      await ctx.onConfigChanged(setting.key);
    } catch (error) {
      return {
        output: [
          `${setting.key} = ${result.value} (saved) but applying failed: ${error instanceof Error ? error.message : String(error)}`,
        ],
      };
    }
  }
  return { output: [`${setting.key} = ${result.value} (saved)`] };
}

function statusLines(ctx: CommandContext): string[] {
  const session = ctx.sessionId !== undefined ? getSession(ctx.db, ctx.sessionId) : undefined;
  const jobs = ctx.db.query("SELECT count(*) AS n FROM cron_jobs WHERE enabled = 1").get() as { n: number };
  const info = ctx.turnInfo?.() ?? { active: false, queueLength: 0 };
  return [
    `model: ${ctx.config.agent.provider}/${ctx.config.agent.model}`,
    `session: ${session?.id ?? "(none)"}`,
    `title: ${session?.title ?? "(untitled)"}`,
    `turn: ${info.active ? "active" : "idle"}`,
    `queue: ${info.queueLength}`,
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
    if (ctx.sessionId !== undefined) await ctx.endSession?.(ctx.sessionId);
    deleteBinding(ctx.db, ctx.bindingKey);
    return { output: ["new session will start on the next message"] };
  }
  if (name === "/compact") {
    if (ctx.sessionId === undefined) return { output: ["no session yet; send a message first"] };
    if (ctx.turnActiveFor?.(ctx.sessionId) === true) {
      return { output: ["cannot compact while a turn is active in this session"] };
    }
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
  if (name === "/config") {
    if (args === "") {
      return { output: EDITABLE_SETTINGS.map((setting) => `${setting.key} = ${setting.get(ctx.config)}`) };
    }
    const key = args.split(/\s+/, 1)[0] ?? "";
    return applyConfigSetting(ctx, key, args.slice(key.length));
  }
  if (name === "/model") {
    return applyConfigSetting(ctx, "agent.model", args);
  }
  if (name === "/thinking" || name === "/reasoning") {
    return applyConfigSetting(ctx, "agent.thinking", args);
  }
  if (name === "/yolo") {
    if (ctx.yoloEnabled === undefined || ctx.setYolo === undefined) {
      return { output: ["yolo is not available in this interface"] };
    }
    const current = ctx.yoloEnabled();
    let next: boolean;
    if (args === "") next = !current;
    else if (args === "on") next = true;
    else if (args === "off") next = false;
    else return { output: ["usage: /yolo [on|off]"] };
    const state = ctx.setYolo(next);
    return { output: [`yolo ${state ? "on" : "off"}`] };
  }
  if (name === "/restart") {
    if (ctx.restartService === undefined) {
      return { output: ["restart is only available in dirness serve (Telegram)"] };
    }
    return { output: ["restarting dirness service…"], restart: true };
  }
  if (name === "/exit" || name === "/quit") {
    return { output: ["exit is only for the local chat; the service keeps running (use /restart to restart it)"] };
  }
  const commandName = name.startsWith("/") ? name.slice(1) : name;
  const extension = ctx.extensionCommands?.get(commandName);
  if (extension !== undefined) {
    try {
      const result = await extension.handler({
        args,
        raw: line.trim(),
        bindingKey: ctx.bindingKey,
        ...(ctx.sessionId === undefined ? {} : { sessionId: ctx.sessionId }),
        db: ctx.db,
        config: ctx.config,
      });
      if (typeof result !== "string") return { output: [] };
      return { output: result === "" ? [] : result.split("\n") };
    } catch (error) {
      return { output: [`${name}: ${error instanceof Error ? error.message : String(error)}`] };
    }
  }
  return { output: [`unknown command ${name} (try /help)`] };
}
