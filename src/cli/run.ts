import type { Config } from "../config/types.ts";
import { ensureHomeDirs, resolveDirnessHome, resolvePaths, type HomePaths } from "../config/home.ts";
import { ConfigError, loadConfig } from "../config/load.ts";
import { loadSecrets, SecretsError } from "../config/secrets.ts";
import { createLogger, type Logger } from "../platform/log.ts";
import { askLine } from "../platform/stdio.ts";
import { closeDatabase, openDatabase, type Db } from "../platform/sqlite.ts";
import { createProviderForAgent } from "../providers/registry.ts";
import { listAgentModels } from "../providers/network.ts";
import { ModelLimitsError, resolveListedModelLimits, type ModelLimits } from "../providers/model-limits.ts";
import type { Provider } from "../providers/types.ts";
import { deleteBinding, resolveBinding } from "../sessions/store.ts";
import { loadExtensions, type ExtensionHost } from "../extensions/loader.ts";
import { TurnRunner } from "../loop/run-turn.ts";
import type { ApprovalAsk, PendingApproval } from "../tools/approvals.ts";
import type { ApprovalDecision } from "../types.ts";
import type { CliIo } from "./io.ts";
import { reviewProviderFor, secretValuesFor } from "./runtime.ts";

export interface ParsedRun {
  session: string;
  newSession: boolean;
  yolo?: boolean;
  prompt: string;
}

export function parseRunArgs(argv: string[]): { ok: true; value: ParsedRun } | { ok: false; error: string } {
  let session = "default";
  let newSession = false;
  let yolo = false;
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === "--new") {
      newSession = true;
      continue;
    }
    if (arg === "--yolo") {
      yolo = true;
      continue;
    }
    if (arg === "--session") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return { ok: false, error: "--session needs a value" };
      session = value;
      i += 1;
      continue;
    }
    if (arg.startsWith("--session=")) {
      const value = arg.slice("--session=".length);
      if (value === "") return { ok: false, error: "--session needs a value" };
      session = value;
      continue;
    }
    if (arg === "--") {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) return { ok: false, error: `unknown option ${arg}` };
    positional.push(arg);
  }
  const prompt = positional.join(" ").trim();
  if (prompt === "") return { ok: false, error: "missing prompt" };
  const value: ParsedRun = { session, newSession, ...(yolo ? { yolo: true } : {}), prompt };
  return { ok: true, value };
}

/** The CLI approval prompt: full command/args, then [y] once [a] always [n] deny. */
export function approvalPromptText(request: PendingApproval): string {
  const label = request.label !== undefined ? ` (${request.label})` : "";
  const lines = ["", "[dirness] approval needed", `tool: ${request.tool}${label}`];
  if (request.queued !== undefined && request.queued > 0) {
    lines.push(`queued: ${request.queued}`);
  }
  if (request.scope !== undefined && request.scope !== "") {
    lines.push(`dir: ${request.scope}`);
  }
  if (typeof request.args.command === "string") {
    lines.push(`command: ${request.args.command}`);
  } else {
    lines.push(`args: ${JSON.stringify(request.args)}`);
  }
  return lines.join("\n") + "\nallow? [y] once  [a] always (this dir)  [n] deny > ";
}

export function parseApprovalAnswer(answer: string | null): ApprovalDecision {
  if (answer === null) return "deny";
  const choice = answer.trim().toLowerCase();
  if (choice === "y" || choice === "yes") return "allow_once";
  if (choice === "a" || choice === "always") return "always";
  return "deny";
}

/** The CLI approval prompt: full command/args on stderr, one line from stdin. */
export const cliAsk: ApprovalAsk = async (request): Promise<ApprovalDecision> =>
  parseApprovalAnswer(await askLine(approvalPromptText(request)));

export interface OneShotOptions {
  db: Db;
  config: Config;
  paths: HomePaths;
  logger: Logger;
  provider: Provider;
  ask: ApprovalAsk;
  /** Provider-reported limits for the active model. */
  modelLimits: ModelLimits;
  session: string;
  newSession: boolean;
  /** Skip every approval prompt for this run. */
  yolo?: boolean;
  prompt: string;
  out: (line: string) => void;
  err: (line: string) => void;
  signal?: AbortSignal;
  /** Provider for the combined review when review.provider is set. */
  reviewProvider?: Provider;
  /** Resolved secret values refused in memory/skill writes. */
  secretValues?: string[];
  /** Loaded extensions; when omitted, runOneShot loads them from the extensions dir. */
  extensions?: ExtensionHost;
}

/** Run one turn on `cli:<session>` and print the final text. */
export async function runOneShot(options: OneShotOptions): Promise<number> {
  const key = `cli:${options.session}`;
  if (options.newSession) deleteBinding(options.db, key);
  const { session } = resolveBinding(options.db, key, "cli", {
    model: options.config.agent.model,
    provider: options.config.agent.provider,
  });
  const signal = options.signal ?? new AbortController().signal;
  const extensions =
    options.extensions ??
    (await loadExtensions({
      dir: options.paths.extensionsDir,
      enabled: options.config.extensions.enabled,
      settings: options.config.extensions.settings,
      logger: options.logger,
    }));
  const runner = new TurnRunner({
    db: options.db,
    config: options.config,
    paths: options.paths,
    logger: options.logger,
    provider: options.provider,
    ask: options.ask,
    modelLimits: options.modelLimits,
    secretValues: options.secretValues,
    reviewProvider: options.reviewProvider,
    extensions,
    ...(options.yolo === true ? { yolo: true } : {}),
  });
  const result = await runner.run({
    sessionId: session.id,
    text: options.prompt,
    signal,
  });
  if (result.text !== "") options.out(result.text);
  if (result.stopReason === "error" || result.stopReason === "aborted") {
    if (result.error !== undefined) options.err(`dirness: ${result.error}`);
    return 1;
  }
  // Run the combined review after the reply is printed; the one-shot process
  // must wait for it or the review would be lost on exit.
  await runner.reviewIfDue(session.id, signal);
  return 0;
}

export async function cmdRun(argv: string[], io: CliIo = {}): Promise<number> {
  const env = io.env ?? process.env;
  const out = io.out ?? ((line: string) => {
    process.stdout.write(line + "\n");
  });
  const err = io.err ?? ((line: string) => {
    process.stderr.write(line + "\n");
  });

  const parsed = parseRunArgs(argv);
  if (!parsed.ok) {
    err(`dirness run: ${parsed.error}`);
    return 2;
  }

  try {
    const home = resolveDirnessHome(env);
    const loaded = loadConfig({ home, env });
    const { store } = loadSecrets(home, env);
    const paths = resolvePaths(home, loaded.config.agent.workspace, loaded.config.extensions.dir);
    await ensureHomeDirs(paths);
    const db = openDatabase(paths.dbFile, loaded.config.storage);
    try {
      const provider = createProviderForAgent(loaded.config, store);
      const logger = createLogger({ level: loaded.config.log.level });
      const reviewProvider = reviewProviderFor(loaded.config, store, provider, logger);
      const modelLimits = resolveListedModelLimits(
        loaded.config.agent.provider,
        loaded.config.agent.model,
        await listAgentModels(loaded.config, store),
      );
      return await runOneShot({
        db,
        config: loaded.config,
        paths,
        logger,
        provider,
        ask: cliAsk,
        modelLimits,
        session: parsed.value.session,
        newSession: parsed.value.newSession,
        yolo: parsed.value.yolo,
        prompt: parsed.value.prompt,
        out,
        err,
        reviewProvider,
        secretValues: secretValuesFor(loaded.config, store),
      });
    } finally {
      closeDatabase(db);
    }
  } catch (error) {
    if (error instanceof ConfigError || error instanceof SecretsError || error instanceof ModelLimitsError) {
      err(`dirness run: ${error.message}`);
      return 2;
    }
    err(`dirness run: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
