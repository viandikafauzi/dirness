import type { HomePaths } from "../config/home.ts";
import type { Config } from "../config/types.ts";
import { nowMs } from "../platform/clock.ts";
import { isPathInside, joinPath, pathRelative, realPathOrNull, realPathSync } from "../platform/fs.ts";
import type { Logger } from "../platform/log.ts";
import { newId } from "../platform/random.ts";
import type { Db } from "../platform/sqlite.ts";
import { ModelLimitsError, type ModelLimits } from "../providers/model-limits.ts";
import type { Provider, StreamRequest } from "../providers/types.ts";
import { appendMessage, getActiveBranch, getSession } from "../sessions/store.ts";
import { insertUsageRows, recordUsageRows, type UsageRecord } from "../sessions/usage.ts";
import { MemoryStore, renderMemoryContext } from "../memory/files.ts";
import { SkillDeltaLog } from "../skills/deltas.ts";
import { renderSkillsBlock, SkillLibrary } from "../skills/store.ts";
import { applySkillUsageEvents, SkillUsageTracker } from "../skills/usage.ts";
import { runCombinedReview, type ReviewOutcome } from "../skills/review.ts";
import { prepareRequest, compactSession } from "./compact.ts";
import { runHelpers, type HelperRunDeps } from "./helpers.ts";
import { contextBudgetTokens, estimateRequestTokens, TokenScale } from "./tokens.ts";
import { ApprovalGate, type ApprovalAsk } from "../tools/approvals.ts";
import { createCoreTools } from "../tools/core.ts";
import { ReadTracker } from "../tools/read-tracker.ts";
import { createToolRegistry, type ToolRegistry } from "../tools/registry.ts";
import { runTool, type RunToolOptions } from "../tools/run-tool.ts";
import type { ExtCommand, HookName } from "../extensions/api.ts";
import type { ExtensionHost } from "../extensions/loader.ts";
import type {
  AssistantMessage,
  StopReason,
  StreamUsage,
  Tool,
  ToolContext,
  ToolResult,
  ToolSchema,
  UserMessage,
} from "../types.ts";
import type { TurnEventSink } from "./events.ts";
import { buildRequest, buildSystemPrompt } from "./request.ts";
import { streamAssistant } from "./stream.ts";

export interface TurnRunnerOptions {
  db: Db;
  config: Config;
  paths: HomePaths;
  logger: Logger;
  provider: Provider;
  ask: ApprovalAsk;
  /** Extra tools; defaults to the core tools for the built phases. */
  tools?: Tool[];
  /** Resolved secret values refused in skill/memory content (phase 4+). */
  secretValues?: string[];
  /** Provider used when review.provider names another profile; defaults to `provider`. */
  reviewProvider?: Provider;
  /** Called when schedule creates/removes a job (serve re-arms its scheduler). */
  onJobsChanged?: () => void;
  /** Tools, commands, hooks, and provider kinds registered by loaded extensions. */
  extensions?: ExtensionHost;
  /** Provider-reported limits for the active model; derived, not config. */
  modelLimits?: ModelLimits;
  /** Resolve limits on first use when boot did not fetch them eagerly (line REPL). */
  resolveModelLimits?: () => Promise<ModelLimits>;
  /** Auto-approve every gated tool call (CLI --yolo); no pending rows or grants. */
  yolo?: boolean;
  clock?: () => number;
  newId?: (prefix?: string) => string;
}

export interface RunTurnInput {
  sessionId: string;
  text: string;
  signal: AbortSignal;
  emit?: TurnEventSink;
  /** Force the combined review due after this turn (/learn). */
  forceReview?: boolean;
  /** Originating chat binding key (approvals, schedules, gateways). */
  chatKey?: string;
}

export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface ContextUsage {
  /** Scaled estimate of the next request's prompt tokens (system + tools + active branch). */
  usedTokens: number;
  /** Auto-compaction threshold: floor(context_window * max_context_ratio) - max_output_tokens. */
  budgetTokens: number;
  contextWindow: number;
}

export interface TurnResult {
  turnId: string;
  sessionId: string;
  stopReason: StopReason;
  /** Final assistant text (the last assistant message's prose). */
  text: string;
  usage: TurnUsage;
  /** Wall time spent in provider streaming calls that produced output (ms). */
  generationMs: number;
  /** Context estimate at turn end, when the session exists. */
  context?: ContextUsage;
  error?: string;
}

const NO_COMMANDS: ReadonlyMap<string, ExtCommand> = new Map();

export class TurnRunner {
  readonly registry: ToolRegistry;
  readonly approvals: ApprovalGate;
  readonly reads: ReadTracker;
  readonly systemPrompt: string;
  readonly skills: SkillLibrary;
  readonly memory: MemoryStore;
  readonly skillDeltas: SkillDeltaLog;
  readonly skillUsage: SkillUsageTracker;
  private readonly helperRegistry: ToolRegistry;
  private readonly extensions: ExtensionHost | null;
  private readonly hooks: ExtensionHost["hooks"] | null;
  private readonly seenSessions = new Set<string>();
  private readonly db: Db;
  private readonly config: Config;
  private readonly paths: HomePaths;
  private readonly logger: Logger;
  private readonly provider: Provider;
  private readonly clock: () => number;
  private readonly makeId: (prefix?: string) => string;
  private readonly tokenScale = new TokenScale();
  private readonly secretValues: string[];
  private readonly reviewProvider: Provider;
  private readonly reviewCounters = new Map<string, number>();
  private readonly reviewForced = new Set<string>();
  private readonly resolveLimits: (() => Promise<ModelLimits>) | undefined;
  private activeLimits: ModelLimits | null;
  /** Current main turn's usage sink, so helpers can join its batched metadata write. */
  private activeTurnUsage: {
    sessionId: string;
    turnId: string;
    usageRows: UsageRecord[];
    usage: TurnUsage;
  } | null = null;

  constructor(options: TurnRunnerOptions) {
    this.db = options.db;
    this.config = options.config;
    this.paths = options.paths;
    this.logger = options.logger;
    this.provider = options.provider;
    this.resolveLimits = options.resolveModelLimits;
    this.activeLimits = options.modelLimits ?? null;
    if (this.activeLimits === null && this.resolveLimits === undefined) {
      throw new ModelLimitsError("model limits are required (pass modelLimits or resolveModelLimits)");
    }
    this.clock = options.clock ?? nowMs;
    this.makeId = options.newId ?? newId;
    this.secretValues = options.secretValues ?? [];
    this.extensions = options.extensions ?? null;
    this.hooks = this.extensions?.hooks ?? null;
    this.memory = new MemoryStore({
      memoryDir: options.paths.memoryDir,
      maxCharsMemory: options.config.memory.max_chars_memory,
      maxCharsUser: options.config.memory.max_chars_user,
    });
    this.skills = new SkillLibrary({
      skillsDir: options.paths.skillsDir,
      maxDescriptionChars: options.config.skills.description_max_chars,
      logger: options.logger,
      clock: this.clock,
    });
    this.skillDeltas = new SkillDeltaLog();
    this.skillUsage = new SkillUsageTracker(this.clock);
    const skillsEnabled = options.config.skills.enabled;
    // Helpers always get exactly the four core working tools (SPEC 8.8), never extensions.
    this.helperRegistry = createToolRegistry(
      createCoreTools(options.config).filter((tool) =>
        ["read", "write", "edit", "bash"].includes(tool.name),
      ),
    );
    const helperDeps = (): HelperRunDeps => ({
      db: this.db,
      config: this.config,
      modelLimits: this.modelLimits,
      paths: this.paths,
      logger: this.logger,
      provider: this.provider,
      approvals: this.approvals,
      reads: this.reads,
      helperRegistry: this.helperRegistry,
      clock: this.clock,
      recordUsage: (received) => this.recordTurnUsage(received),
      onRead: (sessionId, path) => {
        void sessionId;
        this.noteSkillRead(sessionId, path);
      },
      toolHooks: this.toolHookCallbacks(),
    });
    const baseTools =
      options.tools ??
      createCoreTools(options.config, {
          memory: {
            store: this.memory,
            db: options.db,
            timezone: options.config.agent.timezone,
            secretValues: this.secretValues,
          },
          skills: skillsEnabled
            ? {
                library: this.skills,
                deltas: this.skillDeltas,
                usage: this.skillUsage,
                secretValues: this.secretValues,
              }
            : undefined,
          delegate: {
            maxConcurrent: options.config.delegate.max_concurrent,
            run: (tasks, ctx) => runHelpers(tasks, ctx, helperDeps()),
          },
          schedule: {
            db: options.db,
            config: options.config,
            timezone: options.config.agent.timezone,
            clock: this.clock,
            newId: this.makeId,
            ...(options.onJobsChanged === undefined ? {} : { onJobsChanged: options.onJobsChanged }),
          },
        });
    this.registry = createToolRegistry([...baseTools, ...(this.extensions?.tools ?? [])]);
    this.approvals = new ApprovalGate({
      db: options.db,
      timeoutMs: options.config.tools.approval_timeout_seconds * 1000,
      ask: options.ask,
      ...(options.yolo === true ? { yolo: true } : {}),
      clock: this.clock,
      newId: this.makeId,
    });
    this.reads = new ReadTracker();
    this.reviewProvider = options.reviewProvider ?? options.provider;
    this.systemPrompt = buildSystemPrompt({
      workspace: options.paths.workspaceDir,
      home: options.paths.home,
      skillsBlock: skillsEnabled ? renderSkillsBlock(this.skills.list()) : undefined,
      memoryEnabled: true,
      delegateEnabled: true,
      scheduleEnabled: true,
    });
  }

  /** Current model limits; throws when no limits were loaded yet. */
  get modelLimits(): ModelLimits {
    if (this.activeLimits === null) {
      throw new ModelLimitsError("model limits have not been loaded yet");
    }
    return this.activeLimits;
  }

  /** Apply limits for the newly selected model. */
  setModelLimits(limits: ModelLimits): void {
    this.activeLimits = limits;
  }

  /** Resolve limits once when boot deferred the lookup (line REPL). */
  async ensureModelLimits(): Promise<ModelLimits> {
    if (this.activeLimits === null) {
      if (this.resolveLimits === undefined) {
        throw new ModelLimitsError("model limits are not available");
      }
      this.activeLimits = await this.resolveLimits();
    }
    return this.activeLimits;
  }

  /** Commands registered by extensions (name without slash -> command). */
  get extensionCommands(): ReadonlyMap<string, ExtCommand> {
    return this.extensions?.commands ?? NO_COMMANDS;
  }

  /** Live YOLO toggle state (approval bypass for this process). */
  yoloEnabled(): boolean {
    return this.approvals.yolo;
  }

  setYolo(enabled: boolean): void {
    this.approvals.setYolo(enabled);
  }

  toggleYolo(): boolean {
    return this.approvals.toggleYolo();
  }

  private toolHookCallbacks(): Pick<RunToolOptions, "beforeToolCall" | "afterToolCall"> {
    const hooks = this.hooks;
    if (hooks === null) return {};
    return {
      beforeToolCall: (payload) => hooks.runBeforeToolCall(payload),
      afterToolCall: (payload) => hooks.runAfterToolCall(payload),
    };
  }

  private async notifyHook(event: HookName, payload: Record<string, unknown>): Promise<void> {
    if (this.hooks !== null) await this.hooks.notify(event, payload);
  }

  /** Emit sessionEnd for a session that is ending (/new, delete hooks). */
  async emitSessionEnd(sessionId: string): Promise<void> {
    await this.notifyHook("sessionEnd", { sessionId });
  }

  /** Record one provider call's usage into the active turn's batched metadata (or directly). */
  private recordTurnUsage(received: StreamUsage | undefined): void {
    const state = this.activeTurnUsage;
    if (state === null) return;
    state.usageRows.push({
      sessionId: state.sessionId,
      turnId: state.turnId,
      provider: this.config.agent.provider,
      model: this.config.agent.model,
      inputTokens: received?.inputTokens,
      outputTokens: received?.outputTokens,
      cacheReadTokens: received?.cacheReadTokens,
      cacheWriteTokens: received?.cacheWriteTokens,
      createdAt: this.clock(),
    });
    state.usage.inputTokens += received?.inputTokens ?? 0;
    state.usage.outputTokens += received?.outputTokens ?? 0;
    state.usage.cacheReadTokens += received?.cacheReadTokens ?? 0;
    state.usage.cacheWriteTokens += received?.cacheWriteTokens ?? 0;
  }

  /** Bump skill usage when `read` loads a file inside a skill directory. */
  private noteSkillRead(sessionId: string, realPath: string): void {
    const root = realPathSync(this.paths.skillsDir) ?? this.paths.skillsDir;
    if (!isPathInside(root, realPath)) return;
    const relative = pathRelative(root, realPath);
    if (relative === "") return;
    const first = relative.split(/[\\/]/)[0];
    if (first === undefined || first === "" || first === relative) return;
    if (this.skills.get(first) === undefined) return;
    this.skillUsage.noteUse(first);
  }

  async run(input: RunTurnInput): Promise<TurnResult> {
    const session = getSession(this.db, input.sessionId);
    if (session === undefined) throw new Error(`session not found: ${input.sessionId}`);
    await this.ensureModelLimits();
    if (!this.seenSessions.has(session.id)) {
      this.seenSessions.add(session.id);
      await this.notifyHook("sessionStart", { sessionId: session.id, source: session.source });
    }
    const emit: TurnEventSink = input.emit ?? (() => undefined);
    const signal = input.signal;
    const turnId = this.makeId("turn");
    this.skillUsage.beginTurn();
    if (input.forceReview === true) this.reviewForced.add(session.id);

    const contextParts: string[] = [];
    const memoryContext = renderMemoryContext(this.memory.snapshot());
    if (memoryContext !== null) contextParts.push(memoryContext);
    const deltaNote = this.skillDeltas.pendingFor(session.id);
    if (deltaNote !== null) contextParts.push(deltaNote);
    const userMessage: UserMessage = { role: "user", text: input.text, ts: this.clock() };
    if (contextParts.length > 0) userMessage.context = contextParts.join("\n\n");
    appendMessage(this.db, session.id, userMessage);
    emit({ type: "turn_start", turnId, sessionId: session.id });

    const workspaceReal = (await realPathOrNull(this.paths.workspaceDir)) ?? this.paths.workspaceDir;
    const toolOutputDir = joinPath(this.paths.toolOutputDir, session.id);
    const readRoots = await Promise.all(
      [this.paths.workspaceDir, this.paths.skillsDir, this.paths.memoryDir, toolOutputDir].map(
        async (candidate) => (await realPathOrNull(candidate)) ?? candidate,
      ),
    );
    const reads = this.reads.forSession(session.id);

    let iterations = 0;
    let lastStop: StopReason = "end_turn";
    let finalText = "";
    let lastError: string | undefined;
    let generationMs = 0;
    const usage: TurnUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const usageRows: UsageRecord[] = [];
    this.activeTurnUsage = { sessionId: session.id, turnId, usageRows, usage };

    const usageRecord = (received: StreamUsage | undefined): UsageRecord => ({
      sessionId: session.id,
      turnId,
      provider: this.config.agent.provider,
      model: this.config.agent.model,
      inputTokens: received?.inputTokens,
      outputTokens: received?.outputTokens,
      cacheReadTokens: received?.cacheReadTokens,
      cacheWriteTokens: received?.cacheWriteTokens,
      createdAt: this.clock(),
    });

    const prepare = async (
      tools: readonly ToolSchema[],
      systemPrompt: string,
    ): Promise<StreamRequest> => {
      const prepared = await prepareRequest({
        db: this.db,
        session,
        config: this.config,
        limits: this.modelLimits,
        provider: this.provider,
        signal,
        logger: this.logger,
        systemPrompt,
        tools,
        scale: this.tokenScale.scaleFor(session.id),
        clock: this.clock,
      });
      if (prepared.summaryUsage !== undefined) {
        usageRows.push(usageRecord(prepared.summaryUsage));
      }
      return prepared.request;
    };

    const send = async (request: StreamRequest): Promise<AssistantMessage> => {
      await this.notifyHook("beforeModelCall", {
        sessionId: session.id,
        turnId,
        model: request.model,
        messageCount: request.messages.length,
      });
      const startedAt = this.clock();
      const assistant = await streamAssistant(this.provider, request, signal, emit);
      const elapsedMs = Math.max(0, this.clock() - startedAt);
      await this.notifyHook("afterModelCall", {
        sessionId: session.id,
        turnId,
        model: request.model,
        stopReason: assistant.stopReason,
        usage: assistant.usage,
      });
      this.tokenScale.update(session.id, estimateRequestTokens(request), assistant.usage?.inputTokens);
      if (assistant.usage !== undefined) {
        usage.inputTokens += assistant.usage.inputTokens ?? 0;
        usage.outputTokens += assistant.usage.outputTokens ?? 0;
        usage.cacheReadTokens += assistant.usage.cacheReadTokens ?? 0;
        usage.cacheWriteTokens += assistant.usage.cacheWriteTokens ?? 0;
        if ((assistant.usage.outputTokens ?? 0) > 0 && elapsedMs > 0) generationMs += elapsedMs;
      }
      usageRows.push(usageRecord(assistant.usage));
      appendMessage(this.db, session.id, assistant);
      if (assistant.errorMessage !== undefined) {
        lastError = assistant.errorMessage;
        emit({ type: "error", message: assistant.errorMessage });
      }
      return assistant;
    };

    while (true) {
      if (signal.aborted) {
        lastStop = "aborted";
        finalText = "";
        appendMessage(this.db, session.id, {
          role: "assistant",
          text: "",
          toolCalls: [],
          stopReason: "aborted",
          ts: this.clock(),
        });
        break;
      }
      const request = await prepare(this.registry.schemas(), this.systemPrompt);
      const assistant = await send(request);
      lastStop = assistant.stopReason;
      finalText = assistant.text;

      if (assistant.stopReason === "error" || assistant.stopReason === "aborted") break;
      const calls = assistant.toolCalls;
      if (calls.length === 0) break;
      this.reviewCounters.set(session.id, (this.reviewCounters.get(session.id) ?? 0) + 1);

      if (assistant.stopReason === "length") {
        for (const call of calls) {
          appendMessage(this.db, session.id, {
            role: "toolResult",
            toolCallId: call.id,
            toolName: call.name,
            content: "response hit the output limit; re-issue with full arguments",
            isError: true,
            ts: this.clock(),
          });
        }
        iterations += 1;
        continue;
      }

      if (iterations >= this.config.agent.max_tool_iterations) {
        for (const call of calls) {
          appendMessage(this.db, session.id, {
            role: "toolResult",
            toolCallId: call.id,
            toolName: call.name,
            content: `tool call not run: max_tool_iterations (${this.config.agent.max_tool_iterations}) reached`,
            isError: true,
            ts: this.clock(),
          });
        }
        const cappedSystem = `${this.systemPrompt}\n\nTool iteration limit reached. Reply with a short status and no tool calls.`;
        const cappedRequest = await prepare([], cappedSystem);
        const finalAssistant = await send(cappedRequest);
        lastStop = finalAssistant.stopReason;
        finalText = finalAssistant.text;
        break;
      }

      for (const call of calls) {
        const started = this.clock();
        emit({ type: "tool_start", toolCallId: call.id, tool: call.name, args: call.arguments });
        let result: ToolResult;
        if (call.rawArguments !== undefined) {
          result = { content: `invalid arguments for ${call.name}: not valid JSON`, isError: true };
        } else {
          const ctx: ToolContext = {
            sessionId: session.id,
            turnId,
            toolCallId: call.id,
            workspace: workspaceReal,
            readRoots,
            toolOutputDir,
            chatKey: input.chatKey,
            signal,
            reads,
            onRead: (path) => this.noteSkillRead(session.id, path),
            approve: (approval) =>
              this.approvals.request(
                {
                  sessionId: session.id,
                  turnId,
                  tool: approval.tool,
                  args: approval.args,
                  scope: workspaceReal,
                  grantPayload: approval.grantPayload,
                  chatKey: input.chatKey,
                },
                signal,
              ),
          };
          result = await runTool(call, ctx, {
            registry: this.registry,
            logger: this.logger,
            inlineChars: this.config.context.tool_result_inline_chars,
            ...this.toolHookCallbacks(),
          });
        }
        const isError = result.isError === true;
        if (call.name === "skill_manage" && !isError) this.reviewCounters.set(session.id, 0);
        appendMessage(this.db, session.id, {
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          content: result.content,
          isError,
          ts: this.clock(),
        });
        emit({ type: "tool_end", toolCallId: call.id, isError, durationMs: Math.max(0, this.clock() - started) });
      }
      iterations += 1;
    }
    this.activeTurnUsage = null;

    const skillEvents = this.skillUsage.takeEvents();
    if (usageRows.length > 0 || skillEvents.length > 0) {
      const writeMetadata = this.db.transaction(() => {
        insertUsageRows(this.db, usageRows);
        applySkillUsageEvents(this.db, skillEvents);
      });
      writeMetadata();
    }
    await this.notifyHook("turnEnd", {
      sessionId: session.id,
      turnId,
      stopReason: lastStop,
      usage,
    });
    const context = this.contextUsage(session.id);
    emit({
      type: "turn_end",
      stopReason: lastStop,
      usage: {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        cacheReadTokens: usage.cacheReadTokens,
      },
      generationMs,
      ...(context === null ? {} : { context }),
    });
    const result: TurnResult = {
      turnId,
      sessionId: session.id,
      stopReason: lastStop,
      text: finalText,
      usage,
      generationMs,
      ...(context === null ? {} : { context }),
    };
    if (lastError !== undefined) result.error = lastError;
    return result;
  }

  /** Empty-session baseline for status views before any session exists. */
  baseContextUsage(): ContextUsage {
    const limits = this.modelLimits;
    return {
      usedTokens: 0,
      budgetTokens: contextBudgetTokens(this.config, limits),
      contextWindow: limits.contextWindow,
    };
  }

  /** Estimated prompt tokens of the active branch (scaled like prepareRequest) vs the compaction budget. */
  contextUsage(sessionId: string): ContextUsage | null {
    const session = getSession(this.db, sessionId);
    if (session === undefined) return null;
    const limits = this.modelLimits;
    const branch = getActiveBranch(this.db, session.id);
    const request = buildRequest({
      session,
      entries: branch.entries,
      systemPrompt: this.systemPrompt,
      tools: this.registry.schemas(),
      model: this.config.agent.model,
      maxOutputTokens: limits.maxOutputTokens,
      thinking: this.config.agent.thinking,
      timezone: this.config.agent.timezone,
      ...(branch.compaction?.data.summary === undefined
        ? {}
        : { compactionSummary: branch.compaction.data.summary }),
    });
    const usedTokens = Math.round(estimateRequestTokens(request) * this.tokenScale.scaleFor(session.id));
    return {
      usedTokens,
      budgetTokens: contextBudgetTokens(this.config, limits),
      contextWindow: limits.contextWindow,
    };
  }

  /**
   * `/compact`: summarize older history now, regardless of the budget.
   * The provider call gets its own usage row under a fresh turn id.
   */
  async compactNow(sessionId: string, signal: AbortSignal): Promise<string> {
    const session = getSession(this.db, sessionId);
    if (session === undefined) throw new Error(`session not found: ${sessionId}`);
    const limits = await this.ensureModelLimits();
    const outcome = await compactSession({
      db: this.db,
      session,
      config: this.config,
      limits,
      provider: this.provider,
      signal,
      logger: this.logger,
      clock: this.clock,
    });
    if (outcome.usage !== undefined) {
      recordUsageRows(this.db, [
        {
          sessionId,
          turnId: this.makeId("turn"),
          provider: this.config.agent.provider,
          model: this.config.agent.model,
          inputTokens: outcome.usage.inputTokens,
          outputTokens: outcome.usage.outputTokens,
          cacheReadTokens: outcome.usage.cacheReadTokens,
          cacheWriteTokens: outcome.usage.cacheWriteTokens,
          createdAt: this.clock(),
        },
      ]);
    }
    if (outcome.compacted) {
      return `compacted ${outcome.summarizedEntries ?? 0} entries into a summary (kept ${outcome.keptEntries ?? 0})`;
    }
    return `nothing to compact: ${outcome.reason}`;
  }

  /**
   * Run the combined post-turn review when the per-session tool-iteration
   * counter reached the threshold (or the turn forced it). Called by the
   * interface after the reply is delivered; resets the counter either way.
   */
  async reviewIfDue(
    sessionId: string,
    signal: AbortSignal,
    options: { force?: boolean } = {},
  ): Promise<ReviewOutcome | null> {
    const session = getSession(this.db, sessionId);
    if (session === undefined) return null;
    const counter = this.reviewCounters.get(sessionId) ?? 0;
    const forced = options.force === true || this.reviewForced.has(sessionId);
    const due = forced || (this.config.review.enabled && counter >= this.config.review.after_tool_iterations);
    if (!due) return null;
    this.reviewForced.delete(sessionId);
    const limits = await this.ensureModelLimits();
    // Read model/provider from the live config so /config model changes apply.
    const reviewModel =
      this.config.review.model.trim() !== "" ? this.config.review.model.trim() : this.config.agent.model;
    const reviewProviderName =
      this.config.review.provider.trim() !== "" ? this.config.review.provider.trim() : this.config.agent.provider;
    const outcome = await runCombinedReview({
      db: this.db,
      session,
      config: this.config,
      maxOutputTokens: limits.maxOutputTokens,
      provider: this.reviewProvider,
      reviewModel,
      reviewProviderName,
      skills: this.skills,
      memory: this.memory,
      deltas: this.skillDeltas,
      secretValues: this.secretValues,
      logger: this.logger,
      signal,
      clock: this.clock,
    });
    this.reviewCounters.set(sessionId, 0);
    return outcome;
  }
}
