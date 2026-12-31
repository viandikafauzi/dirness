import { joinPath, writeTextFileAtomic } from "../platform/fs.ts";
import type { Logger } from "../platform/log.ts";
import type { ToolCall, ToolContext, ToolResult } from "../types.ts";
import type { ToolRegistry } from "./registry.ts";
import { safeFileName, spillSummary } from "./spill.ts";
import { validateArguments } from "./validate.ts";

export interface RunToolOptions {
  registry: ToolRegistry;
  logger: Logger;
  /** context.tool_result_inline_chars: results longer than this spill to a file. */
  inlineChars: number;
  beforeToolCall?: (payload: {
    sessionId: string;
    turnId: string;
    toolCallId: string;
    tool: string;
    args: Record<string, unknown>;
  }) => { block: true; reason?: string } | null | undefined | Promise<{ block: true; reason?: string } | null | undefined>;
  afterToolCall?: (payload: {
    sessionId: string;
    turnId: string;
    toolCallId: string;
    tool: string;
    args: Record<string, unknown>;
    result: { content: string; isError: boolean };
  }) => { content?: string; isError?: boolean } | null | undefined | Promise<{ content?: string; isError?: boolean } | null | undefined>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * One tool call: lookup -> validate -> approval gate -> execute -> cap/spill.
 * Errors become ToolResult values; this function never throws for tool faults.
 */
export async function runTool(call: ToolCall, ctx: ToolContext, options: RunToolOptions): Promise<ToolResult> {
  if (call.rawArguments !== undefined) {
    return { content: `invalid arguments for ${call.name}: not valid JSON`, isError: true };
  }
  const tool = options.registry.get(call.name);
  if (tool === undefined) {
    return { content: `unknown tool "${call.name}"`, isError: true };
  }
  const validationError = validateArguments(tool.parameters, call.arguments);
  if (validationError !== null) {
    return { content: `invalid arguments for ${tool.name}: ${validationError}`, isError: true };
  }

  if (options.beforeToolCall !== undefined) {
    try {
      const blocked = await options.beforeToolCall({
        sessionId: ctx.sessionId,
        turnId: ctx.turnId,
        toolCallId: ctx.toolCallId,
        tool: tool.name,
        args: call.arguments,
      });
      if (blocked !== null && blocked !== undefined && blocked.block === true) {
        return {
          content: blocked.reason !== undefined && blocked.reason !== "" ? blocked.reason : `${tool.name}: blocked by extension hook`,
          isError: true,
        };
      }
    } catch (error) {
      options.logger.warn("hook_failed", { event: "beforeToolCall", tool: tool.name, error: errorMessage(error) });
    }
  }

  if (tool.requiresApproval !== undefined) {
    let needs = true;
    try {
      needs = await tool.requiresApproval(call.arguments);
    } catch {
      needs = true;
    }
    if (needs) {
      let grantPayload: string | undefined;
      try {
        grantPayload = tool.approvalPayload?.(call.arguments);
      } catch {
        grantPayload = undefined;
      }
      const decision = await ctx.approve({ tool: tool.name, args: call.arguments, grantPayload });
      if (decision === "deny") {
        return { content: `${tool.name}: approval denied`, isError: true };
      }
    }
  }

  let result: ToolResult;
  try {
    result = await tool.execute(call.arguments, ctx);
  } catch (error) {
    result = { content: `${tool.name} failed: ${errorMessage(error)}`, isError: true };
  }
  let content = typeof result.content === "string" ? result.content : String(result.content);
  let isError = result.isError === true;

  if (options.afterToolCall !== undefined) {
    try {
      const override = await options.afterToolCall({
        sessionId: ctx.sessionId,
        turnId: ctx.turnId,
        toolCallId: ctx.toolCallId,
        tool: tool.name,
        args: call.arguments,
        result: { content, isError },
      });
      if (override !== null && override !== undefined) {
        if (typeof override.content === "string") content = override.content;
        if (typeof override.isError === "boolean") isError = override.isError;
      }
    } catch (error) {
      options.logger.warn("hook_failed", { event: "afterToolCall", tool: tool.name, error: errorMessage(error) });
    }
  }

  if (content.length > options.inlineChars) {
    const spillPath = joinPath(ctx.toolOutputDir, `${safeFileName(ctx.toolCallId)}.txt`);
    try {
      await writeTextFileAtomic(spillPath, content);
      return { content: spillSummary(content, spillPath), isError, details: result.details };
    } catch (error) {
      options.logger.warn("tool_spill_failed", { tool: tool.name, error: errorMessage(error) });
      return {
        content: spillSummary(content, `${spillPath} (write failed: ${errorMessage(error)})`),
        isError,
        details: result.details,
      };
    }
  }
  return { content, isError, details: result.details };
}
