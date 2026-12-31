import type { HomePaths } from "../config/home.ts";
import type { Config } from "../config/types.ts";
import type { ExtensionHost } from "../extensions/loader.ts";
import { loadExtensions } from "../extensions/loader.ts";
import type { CommandContext } from "../gateways/commands.ts";
import type { TurnEventSink } from "../loop/events.ts";
import { TurnRunner, type TurnResult } from "../loop/run-turn.ts";
import type { Logger } from "../platform/log.ts";
import type { Db } from "../platform/sqlite.ts";
import type { Provider } from "../providers/types.ts";
import { lookupModelLimits, type ModelLimits } from "../providers/model-limits.ts";
import type { ProviderModelList } from "../providers/network.ts";
import { getBinding, getSession, resolveBinding } from "../sessions/store.ts";
import type { ApprovalAsk } from "../tools/approvals.ts";

export interface ChatRuntimeOptions {
  db: Db;
  config: Config;
  paths: HomePaths;
  logger: Logger;
  provider: Provider;
  ask: ApprovalAsk;
  /** Binding name under `cli:<session>`; defaults to `chat`. */
  session?: string;
  reviewProvider?: Provider;
  secretValues?: string[];
  extensions?: ExtensionHost;
  yolo?: boolean;
  /** Provider-reported limits for the active model. */
  modelLimits?: ModelLimits;
  /** Lazy limits lookup when boot did not fetch them (line REPL). */
  resolveModelLimits?: () => Promise<ModelLimits>;
  /** Lists models from the active provider for the TUI `/model` picker. */
  listModels?: () => Promise<ProviderModelList>;
}

export interface ChatCommandOverrides {
  stopActiveTurn: () => boolean;
  turnActiveFor?: (sessionId: string) => boolean;
  turnInfo?: () => { active: boolean; queueLength: number };
  onConfigChanged?: (key: string) => Promise<void> | void;
}

export interface ChatTurnInput {
  text: string;
  signal: AbortSignal;
  emit?: TurnEventSink;
  forceReview?: boolean;
}

/**
 * Shared local-chat wiring: one TurnRunner for the process, the `cli:<id>`
 * binding, slash-command context, and a turn call that also runs the combined
 * post-turn review. The line REPL and the TUI both build on this.
 */
export class ChatRuntime {
  readonly runner: TurnRunner;
  readonly bindingKey: string;
  readonly sessionName: string;
  readonly db: Db;
  readonly config: Config;
  readonly paths: HomePaths;
  readonly logger: Logger;
  readonly listModels?: () => Promise<ProviderModelList>;

  constructor(options: ChatRuntimeOptions, extensions: ExtensionHost) {
    this.db = options.db;
    this.config = options.config;
    this.paths = options.paths;
    this.logger = options.logger;
    this.listModels = options.listModels;
    this.sessionName = options.session ?? "chat";
    this.bindingKey = `cli:${this.sessionName}`;
    this.runner = new TurnRunner({
      db: options.db,
      config: options.config,
      paths: options.paths,
      logger: options.logger,
      provider: options.provider,
      ask: options.ask,
      secretValues: options.secretValues,
      reviewProvider: options.reviewProvider,
      extensions,
      ...(options.modelLimits === undefined ? {} : { modelLimits: options.modelLimits }),
      ...(options.resolveModelLimits === undefined ? {} : { resolveModelLimits: options.resolveModelLimits }),
      ...(options.yolo === true ? { yolo: true } : {}),
    });
  }

  /** Live YOLO state; `/yolo` toggles this without restarting. */
  get yolo(): boolean {
    return this.runner.yoloEnabled();
  }

  currentSessionId(): string | undefined {
    const bound = getBinding(this.db, this.bindingKey);
    if (bound === undefined) return undefined;
    return getSession(this.db, bound)?.id;
  }

  commandContext(overrides: ChatCommandOverrides): CommandContext {
    return {
      db: this.db,
      config: this.config,
      bindingKey: this.bindingKey,
      ...(this.currentSessionId() === undefined ? {} : { sessionId: this.currentSessionId() }),
      skills: this.runner.skills,
      stopActiveTurn: overrides.stopActiveTurn,
      compactNow: async (sessionId) => this.runner.compactNow(sessionId, new AbortController().signal),
      extensionCommands: this.runner.extensionCommands,
      ...(overrides.turnActiveFor === undefined ? {} : { turnActiveFor: overrides.turnActiveFor }),
      ...(overrides.turnInfo === undefined ? {} : { turnInfo: overrides.turnInfo }),
      endSession: async (sessionId) => this.runner.emitSessionEnd(sessionId),
      configFile: this.paths.configFile,
      ...(overrides.onConfigChanged === undefined ? {} : { onConfigChanged: overrides.onConfigChanged }),
      ...(this.listModels === undefined
        ? {}
        : {
            resolveModelLimits: (model: string) =>
              lookupModelLimits(this.config.agent.provider, model, this.listModels as () => Promise<ProviderModelList>),
            setModelLimits: (limits: ModelLimits) => {
              this.runner.setModelLimits(limits);
            },
          }),
      yoloEnabled: () => this.runner.yoloEnabled(),
      setYolo: (enabled) => {
        this.runner.setYolo(enabled);
        return this.runner.yoloEnabled();
      },
    };
  }

  /** Run one turn on this binding, then the combined review when due. */
  async runTurn(input: ChatTurnInput): Promise<TurnResult> {
    const { session } = resolveBinding(this.db, this.bindingKey, "cli", {
      model: this.config.agent.model,
      provider: this.config.agent.provider,
    });
    const result = await this.runner.run({
      sessionId: session.id,
      text: input.text,
      signal: input.signal,
      ...(input.emit === undefined ? {} : { emit: input.emit }),
      forceReview: input.forceReview === true,
    });
    if (result.stopReason !== "error" && result.stopReason !== "aborted") {
      try {
        await this.runner.reviewIfDue(session.id, input.signal, input.forceReview === true ? { force: true } : {});
      } catch (error) {
        this.logger.warn("review_failed", {
          session: session.id,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return result;
  }
}

/** Build a ChatRuntime, loading extensions from the configured directory when not supplied. */
export async function createChatRuntime(options: ChatRuntimeOptions): Promise<ChatRuntime> {
  const extensions =
    options.extensions ??
    (await loadExtensions({
      dir: options.paths.extensionsDir,
      enabled: options.config.extensions.enabled,
      settings: options.config.extensions.settings,
      logger: options.logger,
    }));
  return new ChatRuntime(options, extensions);
}
