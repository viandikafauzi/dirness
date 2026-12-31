import type { HomePaths } from "../config/home.ts";
import type { Config } from "../config/types.ts";
import { nowMs } from "../platform/clock.ts";
import { joinPath, realPathOrNull } from "../platform/fs.ts";
import type { Logger } from "../platform/log.ts";
import { newId } from "../platform/random.ts";
import type { Db } from "../platform/sqlite.ts";
import type { Provider, StreamRequest } from "../providers/types.ts";
import { appendMessage, getActiveBranch, getSession, type ActiveBranch } from "../sessions/store.ts";
import { recordUsageRows, type UsageRecord } from "../sessions/usage.ts";
import { ApprovalGate, type ApprovalAsk } from "../tools/approvals.ts";
import { createCoreTools } from "../tools/core.ts";
import { ReadTracker } from "../tools/read-tracker.ts";
import { createToolRegistry, type ToolRegistry } from "../tools/registry.ts";
import { runTool } from "../tools/run-tool.ts";
import type {
  AssistantMessage,
  StopReason,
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
  /** Extra tools; defaults to the four core tools of this phase. */
  tools?: Tool[];
  clock?: () => number;
  newId?: (prefix?: string) => string;
}

export interface RunTurnInput {
  sessionId: string;
  text: string;
  signal: AbortSignal;
  emit?: TurnEventSink;
}

export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface TurnResult {
  turnId: string;
  sessionId: string;
  stopReason: StopReason;
  /** Final assistant text (the last assistant message's prose). */
  text: string;
  usage: TurnUsage;
  error?: string;
}

export class TurnRunner {
  readonly registry: ToolRegistry;
  readonly approvals: ApprovalGate;
  readonly reads: ReadTracker;
  readonly systemPrompt: string;
  private readonly db: Db;
  private readonly config: Config;
  private readonly paths: HomePaths;
  private readonly logger: Logger;
  private readonly provider: Provider;
  private readonly clock: () => number;
  private readonly makeId: (prefix?: string) => string;

  constructor(options: TurnRunnerOptions) {
    this.db = options.db;
    this.config = options.config;
    this.paths = options.paths;
    this.logger = options.logger;
    this.provider = options.provider;
    this.clock = options.clock ?? nowMs;
    this.makeId = options.newId ?? newId;
    this.registry = createToolRegistry(options.tools ?? createCoreTools(options.config));
    this.approvals = new ApprovalGate({
      db: options.db,
      timeoutMs: options.config.tools.approval_timeout_seconds * 1000,
      ask: options.ask,
      clock: this.clock,
      newId: this.makeId,
    });
    this.reads = new ReadTracker();
    this.systemPrompt = buildSystemPrompt({ workspace: options.paths.workspaceDir, home: options.paths.home });
  }

  async run(input: RunTurnInput): Promise<TurnResult> {
    const session = getSession(this.db, input.sessionId);
    if (session === undefined) throw new Error(`session not found: ${input.sessionId}`);
    const emit: TurnEventSink = input.emit ?? (() => undefined);
    const signal = input.signal;
    const turnId = this.makeId("turn");

    const userMessage: UserMessage = { role: "user", text: input.text, ts: this.clock() };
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
    const usage: TurnUsage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    const usageRows: UsageRecord[] = [];

    const requestFor = (
      branch: ActiveBranch,
      tools: readonly ToolSchema[],
      systemPrompt: string,
    ): StreamRequest =>
      buildRequest({
        session,
        entries: branch.entries,
        systemPrompt,
        tools,
        model: this.config.agent.model,
        maxOutputTokens: this.config.agent.max_output_tokens,
        timezone: this.config.agent.timezone,
        compactionSummary: branch.compaction?.data.summary,
      });

    const send = async (request: StreamRequest): Promise<AssistantMessage> => {
      const assistant = await streamAssistant(this.provider, request, signal, emit);
      if (assistant.usage !== undefined) {
        usage.inputTokens += assistant.usage.inputTokens ?? 0;
        usage.outputTokens += assistant.usage.outputTokens ?? 0;
        usage.cacheReadTokens += assistant.usage.cacheReadTokens ?? 0;
        usage.cacheWriteTokens += assistant.usage.cacheWriteTokens ?? 0;
      }
      usageRows.push({
        sessionId: session.id,
        turnId,
        provider: this.config.agent.provider,
        model: this.config.agent.model,
        inputTokens: assistant.usage?.inputTokens,
        outputTokens: assistant.usage?.outputTokens,
        cacheReadTokens: assistant.usage?.cacheReadTokens,
        cacheWriteTokens: assistant.usage?.cacheWriteTokens,
        createdAt: this.clock(),
      });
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
        break;
      }
      const branch = getActiveBranch(this.db, session.id);
      const assistant = await send(requestFor(branch, this.registry.schemas(), this.systemPrompt));
      lastStop = assistant.stopReason;
      finalText = assistant.text;

      if (assistant.stopReason === "error" || assistant.stopReason === "aborted") break;
      const calls = assistant.toolCalls;
      if (calls.length === 0) break;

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
        const cappedBranch = getActiveBranch(this.db, session.id);
        const cappedSystem = `${this.systemPrompt}\n\nTool iteration limit reached. Reply with a short status and no tool calls.`;
        const finalAssistant = await send(requestFor(cappedBranch, [], cappedSystem));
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
            signal,
            reads,
            approve: (approval) =>
              this.approvals.request(
                {
                  sessionId: session.id,
                  turnId,
                  tool: approval.tool,
                  args: approval.args,
                  grantPayload: approval.grantPayload,
                },
                signal,
              ),
          };
          result = await runTool(call, ctx, {
            registry: this.registry,
            logger: this.logger,
            inlineChars: this.config.context.tool_result_inline_chars,
          });
        }
        const isError = result.isError === true;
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

    recordUsageRows(this.db, usageRows);
    emit({
      type: "turn_end",
      stopReason: lastStop,
      usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens },
    });
    const result: TurnResult = {
      turnId,
      sessionId: session.id,
      stopReason: lastStop,
      text: finalText,
      usage,
    };
    if (lastError !== undefined) result.error = lastError;
    return result;
  }
}
