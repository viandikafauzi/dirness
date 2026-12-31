import type { HomePaths } from "../config/home.ts";
import { ensureHomeDirs, resolveDirnessHome, resolvePaths } from "../config/home.ts";
import { ConfigError, loadConfig } from "../config/load.ts";
import { loadSecrets, SecretsError } from "../config/secrets.ts";
import type { Config } from "../config/types.ts";
import { executeSlashCommand, parseSlashInput } from "../gateways/commands.ts";
import type { TurnEvent } from "../loop/events.ts";
import { loadExtensions, type ExtensionHost } from "../extensions/loader.ts";
import { createLogger } from "../platform/log.ts";
import { closeDatabase, openDatabase, type Db } from "../platform/sqlite.ts";
import { createLineReader, type LineReader } from "../platform/stdio.ts";
import { isInteractiveTerminal } from "../platform/terminal.ts";
import { createProviderForAgent } from "../providers/registry.ts";
import { listAgentModels, type ProviderModelList } from "../providers/network.ts";
import { ModelLimitsError, resolveListedModelLimits, type ModelLimits } from "../providers/model-limits.ts";
import type { Provider } from "../providers/types.ts";
import type { ApprovalAsk } from "../tools/approvals.ts";
import type { CliIo } from "./io.ts";
import { approvalPromptText, parseApprovalAnswer } from "./run.ts";
import { reviewProviderFor, secretValuesFor } from "./runtime.ts";
import { createChatRuntime } from "./chat-runtime.ts";
import { runTui } from "./tui.ts";

export interface ParsedChatArgs {
  session: string;
  yolo?: boolean;
}

export function parseChatArgs(argv: string[]): { ok: true; value: ParsedChatArgs } | { ok: false; error: string } {
  let session = "chat";
  let yolo = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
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
    if (arg.startsWith("--")) return { ok: false, error: `unknown option ${arg}` };
    return { ok: false, error: `unexpected argument ${arg}` };
  }
  return { ok: true, value: { session, ...(yolo ? { yolo: true } : {}) } };
}

export interface ChatOptions {
  db: Db;
  config: Config;
  paths: HomePaths;
  logger: ReturnType<typeof createLogger>;
  provider: Provider;
  ask: ApprovalAsk;
  /** Read one line; `prompt` is shown to the user. Resolves null on EOF. */
  readLine: (prompt: string) => Promise<string | null>;
  /** Line writer for command output and non-streamed text. */
  out: (line: string) => void;
  /** Raw writer for streamed assistant text. */
  raw: (text: string) => void;
  err: (line: string) => void;
  /** Binding name under `cli:<session>`; defaults to `chat`. */
  session?: string;
  reviewProvider?: Provider;
  secretValues?: string[];
  /** Loaded extensions; when omitted, runChat loads them from the extensions dir. */
  extensions?: ExtensionHost;
  /** Skip every approval prompt (--yolo). */
  yolo?: boolean;
  /** Provider-reported limits for the active model. */
  modelLimits?: ModelLimits;
  /** Lazy limits lookup when boot did not fetch them. */
  resolveModelLimits?: () => Promise<ModelLimits>;
  /** Lists provider models (enables /model resolution). */
  listModels?: () => Promise<ProviderModelList>;
}

/**
 * Minimal line REPL over the same turn loop: plain lines run turns, lines
 * starting with `/` go through the shared built-in commands. One TurnRunner
 * lives for the whole chat process (frozen prompt, token scale, skills index).
 */
export async function runChat(options: ChatOptions): Promise<number> {
  const { db, config, paths, logger } = options;
  const runtime = await createChatRuntime({
    db,
    config,
    paths,
    logger,
    provider: options.provider,
    ask: options.ask,
    ...(options.session === undefined ? {} : { session: options.session }),
    ...(options.reviewProvider === undefined ? {} : { reviewProvider: options.reviewProvider }),
    ...(options.secretValues === undefined ? {} : { secretValues: options.secretValues }),
    ...(options.extensions === undefined ? {} : { extensions: options.extensions }),
    ...(options.modelLimits === undefined ? {} : { modelLimits: options.modelLimits }),
    ...(options.resolveModelLimits === undefined ? {} : { resolveModelLimits: options.resolveModelLimits }),
    ...(options.listModels === undefined ? {} : { listModels: options.listModels }),
    ...(options.yolo === true ? { yolo: true } : {}),
  });

  let activeController: AbortController | null = null;
  const commandContext = () =>
    runtime.commandContext({
      stopActiveTurn: () => {
        if (activeController === null || activeController.signal.aborted) return false;
        activeController.abort();
        return true;
      },
      turnActiveFor: (sessionId) => activeController !== null && runtime.currentSessionId() === sessionId,
      turnInfo: () => ({ active: activeController !== null, queueLength: 0 }),
    });

  options.err(
    `dirness chat · session ${runtime.bindingKey} · /help for commands · /exit or Ctrl+D to quit`,
  );

  const runTurn = async (text: string, forceReview: boolean): Promise<number> => {
    const controller = new AbortController();
    activeController = controller;
    let sawDelta = false;
    let streamedText = "";
    const toolNames = new Map<string, string>();

    const emit = (event: TurnEvent): void => {
      if (event.type === "text_delta") {
        sawDelta = true;
        streamedText += event.delta;
        options.raw(event.delta);
      } else if (event.type === "tool_start") {
        toolNames.set(event.toolCallId, event.tool);
        const argsText = JSON.stringify(event.args);
        const preview = argsText.length > 160 ? `${argsText.slice(0, 157)}...` : argsText;
        if (sawDelta && !streamedText.endsWith("\n")) options.raw("\n");
        options.err(`[tool] ${event.tool} ${preview}`);
      } else if (event.type === "tool_end" && event.isError) {
        options.err(`[tool] ${toolNames.get(event.toolCallId) ?? "tool"} failed`);
      }
    };

    try {
      const result = await runtime.runTurn({ text, signal: controller.signal, emit, forceReview });
      if (!sawDelta && result.text !== "") options.out(result.text);
      if (sawDelta && !streamedText.endsWith("\n")) options.raw("\n");
      if (result.error !== undefined) options.err(`dirness: ${result.error}`);
      return result.stopReason === "error" || result.stopReason === "aborted" ? 1 : 0;
    } finally {
      activeController = null;
    }
  };

  for (;;) {
    const line = await options.readLine("dirness> ");
    if (line === null) break;
    const trimmed = line.trim();
    if (trimmed === "") continue;
    if (trimmed === "/exit" || trimmed === "/quit") break;

    if (trimmed.startsWith("/")) {
      const { name } = parseSlashInput(trimmed);
      if (name === "/exit" || name === "/quit") break;
      const result = await executeSlashCommand(trimmed, commandContext());
      for (const row of result.output) options.out(row);
      if (result.run !== undefined) {
        await runTurn(result.run.text, result.run.learn === true);
      }
      continue;
    }
    await runTurn(trimmed, false);
  }
  return 0;
}

export async function cmdChat(argv: string[], io: CliIo = {}): Promise<number> {
  const env = io.env ?? process.env;
  const out = io.out ?? ((line: string) => {
    process.stdout.write(line + "\n");
  });
  const err = io.err ?? ((line: string) => {
    process.stderr.write(line + "\n");
  });
  const raw = io.raw ?? ((text: string) => {
    process.stdout.write(text);
  });

  const parsed = parseChatArgs(argv);
  if (!parsed.ok) {
    err(`dirness chat: ${parsed.error}`);
    return 2;
  }

  const readerRef: { reader: LineReader | null } = { reader: null };
  const readLine = io.readLine ?? ((prompt: string): Promise<string | null> => {
    readerRef.reader = readerRef.reader ?? createLineReader();
    return readerRef.reader.nextLine(prompt);
  });

  try {
    const home = resolveDirnessHome(env);
    const loaded = loadConfig({ home, env });
    const { store } = loadSecrets(home, env);
    const config = loaded.config;
    const paths = resolvePaths(home, config.agent.workspace, config.extensions.dir);
    await ensureHomeDirs(paths);
    const db = openDatabase(paths.dbFile, config.storage);
    try {
      const provider = createProviderForAgent(config, store);
      const logger = createLogger({ level: config.log.level });
      const reviewProvider = reviewProviderFor(config, store, provider, logger);
      const listModels = (): Promise<ProviderModelList> => listAgentModels(config, store);
      const resolveLimits = async (): Promise<ModelLimits> =>
        resolveListedModelLimits(config.agent.provider, config.agent.model, await listModels());
      const interactive = io.readLine === undefined && isInteractiveTerminal();
      if (interactive) {
        const modelLimits = await resolveLimits();
        return await runTui({
          db,
          config,
          paths,
          logger,
          provider,
          session: parsed.value.session,
          reviewProvider,
          secretValues: secretValuesFor(config, store),
          listModels,
          modelLimits,
          ...(parsed.value.yolo === true ? { yolo: true } : {}),
        });
      }
      const ask: ApprovalAsk = async (request) =>
        parseApprovalAnswer(await readLine(approvalPromptText(request)));
      return await runChat({
        db,
        config,
        paths,
        logger,
        provider,
        ask,
        readLine,
        out,
        raw,
        err,
        session: parsed.value.session,
        reviewProvider,
        secretValues: secretValuesFor(config, store),
        listModels,
        resolveModelLimits: resolveLimits,
        ...(parsed.value.yolo === true ? { yolo: true } : {}),
      });
    } finally {
      closeDatabase(db);
    }
  } catch (error) {
    if (error instanceof ConfigError || error instanceof SecretsError || error instanceof ModelLimitsError) {
      err(`dirness chat: ${error.message}`);
      return 2;
    }
    err(`dirness chat: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  } finally {
    readerRef.reader?.close();
  }
}
