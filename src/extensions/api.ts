import type { Config } from "../config/types.ts";
import type { Db } from "../platform/sqlite.ts";
import type { ProviderKindFactory } from "../providers/registry.ts";
import type { Tool } from "../types.ts";

export type HookName =
  | "sessionStart"
  | "sessionEnd"
  | "beforeModelCall"
  | "afterModelCall"
  | "beforeToolCall"
  | "afterToolCall"
  | "turnEnd";

export const HOOK_NAMES: readonly HookName[] = [
  "sessionStart",
  "sessionEnd",
  "beforeModelCall",
  "afterModelCall",
  "beforeToolCall",
  "afterToolCall",
  "turnEnd",
];

export interface HookContext {
  extensionName: string;
}

export interface BeforeToolCallPayload {
  sessionId: string;
  turnId: string;
  toolCallId: string;
  tool: string;
  args: Record<string, unknown>;
}

export interface BeforeToolCallBlock {
  block: true;
  reason?: string;
}

export interface AfterToolCallPayload extends BeforeToolCallPayload {
  result: { content: string; isError: boolean };
}

export interface AfterToolCallOverride {
  content?: string;
  isError?: boolean;
}

// Hook payloads vary by event; extensions are user code and inspect them dynamically.
export type HookHandler = (payload: any, ctx: HookContext) => unknown | Promise<unknown>;

export interface ExtCommandContext {
  /** Text after the command name, trimmed. */
  args: string;
  /** Full slash line as typed. */
  raw: string;
  bindingKey?: string;
  sessionId?: string;
  db: Db;
  config: Config;
}

export interface ExtCommand {
  name: string;
  description: string;
  handler: (ctx: ExtCommandContext) => Promise<string | void> | string | void;
}

export interface ExtApi {
  registerTool(tool: Tool): void;
  registerCommand(command: ExtCommand): void;
  on(event: HookName, handler: HookHandler): void;
  registerProvider(kind: string, factory: ProviderKindFactory): void;
  /** `[extensions.<name>]` table for this extension, read-only. */
  readonly config: Readonly<Record<string, unknown>>;
}
