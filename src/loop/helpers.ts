import type { HomePaths } from "../config/home.ts";
import type { Config } from "../config/types.ts";
import type { Logger } from "../platform/log.ts";
import { isPathInside, joinPath, realPathOrNull, realPathSync, pathRelative } from "../platform/fs.ts";
import type { Db } from "../platform/sqlite.ts";
import type { ModelLimits } from "../providers/model-limits.ts";
import type { Provider } from "../providers/types.ts";
import { appendMessage, createSession, getActiveBranch, getSession } from "../sessions/store.ts";
import type { ApprovalGate } from "../tools/approvals.ts";
import type { DelegateHelperResult } from "../tools/delegate.ts";
import type { ReadTracker } from "../tools/read-tracker.ts";
import type { ToolRegistry } from "../tools/registry.ts";
import { runTool, type RunToolOptions } from "../tools/run-tool.ts";
import type { StopReason, StreamUsage, ToolContext, ToolResult } from "../types.ts";
import { buildHelperSystemPrompt, buildRequest } from "./request.ts";
import { streamAssistant } from "./stream.ts";

export interface HelperRunDeps {
  db: Db;
  config: Config;
  modelLimits: ModelLimits;
  paths: HomePaths;
  logger: Logger;
  provider: Provider;
  approvals: ApprovalGate;
  reads: ReadTracker;
  helperRegistry: ToolRegistry;
  clock: () => number;
  /** Records one helper provider call under the parent session and shared turn id. */
  recordUsage: (received: StreamUsage | undefined) => void;
  /** Optional skill-read usage hook (helpers can read skill files). */
  onRead?: (sessionId: string, realPath: string) => void;
  /** Extension tool hooks (before/afterToolCall) apply to helper tool calls too. */
  toolHooks?: Pick<RunToolOptions, "beforeToolCall" | "afterToolCall">;
}

async function runOneHelper(
  index: number,
  task: string,
  parentCtx: ToolContext,
  deps: HelperRunDeps,
): Promise<DelegateHelperResult> {
  const parentSession = getSession(deps.db, parentCtx.sessionId);
  if (parentSession === undefined) {
    return { index, text: `parent session not found: ${parentCtx.sessionId}`, isError: true };
  }
  const session = createSession(deps.db, {
    kind: "helper",
    parentSessionId: parentSession.id,
    source: parentSession.source,
    model: deps.config.agent.model,
    provider: deps.config.agent.provider,
  });
  appendMessage(deps.db, session.id, { role: "user", text: task, ts: deps.clock() });

  const helperToolOutputDir = joinPath(deps.paths.toolOutputDir, session.id);
  const readRoots = await Promise.all(
    [deps.paths.workspaceDir, deps.paths.skillsDir, deps.paths.memoryDir, helperToolOutputDir].map(
      async (candidate) => (await realPathOrNull(candidate)) ?? candidate,
    ),
  );
  const reads = deps.reads.forSession(session.id);
  const systemPrompt = buildHelperSystemPrompt(parentCtx.workspace);

  const helperCtx: ToolContext = {
    sessionId: session.id,
    turnId: parentCtx.turnId,
    toolCallId: "helper",
    workspace: parentCtx.workspace,
    readRoots,
    toolOutputDir: helperToolOutputDir,
    chatKey: parentCtx.chatKey,
    signal: parentCtx.signal,
    reads,
    approve: (approval) =>
      deps.approvals.request(
        {
          sessionId: session.id,
          turnId: parentCtx.turnId,
          tool: approval.tool,
          args: approval.args,
          scope: parentCtx.workspace,
          grantPayload: approval.grantPayload,
          label: "helper",
          chatKey: parentCtx.chatKey,
        },
        parentCtx.signal,
      ),
    onRead: deps.onRead === undefined ? undefined : (path) => deps.onRead?.(session.id, path),
  };

  let iterations = 0;
  let lastStop: StopReason = "end_turn";
  let finalText = "";
  let lastError: string | undefined;

  try {
    while (true) {
      if (parentCtx.signal.aborted) {
        lastStop = "aborted";
        finalText = "";
        appendMessage(deps.db, session.id, {
          role: "assistant",
          text: "",
          toolCalls: [],
          stopReason: "aborted",
          ts: deps.clock(),
        });
        break;
      }
      const branch = getActiveBranch(deps.db, session.id);
      const request = buildRequest({
        session,
        entries: branch.entries,
        systemPrompt,
        tools: deps.helperRegistry.schemas(),
        model: deps.config.agent.model,
        maxOutputTokens: deps.modelLimits.maxOutputTokens,
        timezone: deps.config.agent.timezone,
      });
      const assistant = await streamAssistant(deps.provider, request, parentCtx.signal);
      deps.recordUsage(assistant.usage);
      appendMessage(deps.db, session.id, assistant);
      lastStop = assistant.stopReason;
      finalText = assistant.text;
      if (assistant.errorMessage !== undefined) lastError = assistant.errorMessage;

      if (assistant.stopReason === "error" || assistant.stopReason === "aborted") break;
      const calls = assistant.toolCalls;
      if (calls.length === 0) break;

      if (assistant.stopReason === "length") {
        for (const call of calls) {
          appendMessage(deps.db, session.id, {
            role: "toolResult",
            toolCallId: call.id,
            toolName: call.name,
            content: "response hit the output limit; re-issue with full arguments",
            isError: true,
            ts: deps.clock(),
          });
        }
        iterations += 1;
        continue;
      }

      if (iterations >= deps.config.delegate.max_tool_iterations) {
        for (const call of calls) {
          appendMessage(deps.db, session.id, {
            role: "toolResult",
            toolCallId: call.id,
            toolName: call.name,
            content: `tool call not run: helper max_tool_iterations (${deps.config.delegate.max_tool_iterations}) reached`,
            isError: true,
            ts: deps.clock(),
          });
        }
        lastError = `helper max_tool_iterations (${deps.config.delegate.max_tool_iterations}) reached`;
        break;
      }

      for (const call of calls) {
        let result: ToolResult;
        if (call.rawArguments !== undefined) {
          result = { content: `invalid arguments for ${call.name}: not valid JSON`, isError: true };
        } else {
          result = await runTool(
            call,
            { ...helperCtx, toolCallId: call.id },
            {
              registry: deps.helperRegistry,
              logger: deps.logger,
              inlineChars: deps.config.context.tool_result_inline_chars,
              ...(deps.toolHooks ?? {}),
            },
          );
        }
        appendMessage(deps.db, session.id, {
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          content: result.content,
          isError: result.isError === true,
          ts: deps.clock(),
        });
      }
      iterations += 1;
    }
  } catch (error) {
    return {
      index,
      sessionId: session.id,
      text: `helper failed: ${error instanceof Error ? error.message : String(error)}`,
      isError: true,
    };
  }

  let text = finalText.trim();
  let isError = false;
  if (lastStop === "aborted") {
    text = text === "" ? "helper aborted" : text;
    isError = true;
  } else if (lastStop === "error") {
    text = lastError !== undefined ? `helper error: ${lastError}` : "helper error";
    isError = true;
  } else if (lastError !== undefined && text === "") {
    text = lastError;
    isError = true;
  } else if (text === "") {
    text = "(no output)";
  }
  return { index, sessionId: session.id, text, isError };
}

/**
 * Run up to `maxConcurrent` helpers at once; results come back in task order.
 * Helpers share the parent's approval gate/grants and abort signal.
 */
export async function runHelpers(
  tasks: string[],
  parentCtx: ToolContext,
  deps: HelperRunDeps,
): Promise<DelegateHelperResult[]> {
  const results: DelegateHelperResult[] = new Array(tasks.length);
  const concurrency = Math.max(1, Math.min(deps.config.delegate.max_concurrent, tasks.length));
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= tasks.length) return;
      results[index] = await runOneHelper(index + 1, tasks[index] as string, parentCtx, deps);
    }
  };
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  return results;
}
