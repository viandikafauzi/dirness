// Core data shapes shared across modules (SPEC / ARCHITECTURE § 3).

export type StopReason = "end_turn" | "tool_calls" | "length" | "content_filter" | "error" | "aborted";

/** Reasoning effort requested from the provider (`agent.thinking`). */
export type ThinkingLevel = "off" | "low" | "medium" | "high";

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  /** Present when the provider sent arguments that are not valid JSON. */
  rawArguments?: string;
}

export interface StreamUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface UserMessage {
  role: "user";
  text: string;
  /** Memory snapshot + skill delta rendered for this turn; absent when empty. */
  context?: string;
  ts: number;
}

export interface AssistantMessage {
  role: "assistant";
  text: string;
  thinking?: string;
  /** Anthropic signed thinking block signature; replayed with `thinking` when present. */
  thinkingSignature?: string;
  toolCalls: ToolCall[];
  stopReason: StopReason;
  usage?: StreamUsage;
  /** Provider error text when stopReason is "error". */
  errorMessage?: string;
  ts: number;
}

export interface ToolResultMessage {
  role: "toolResult";
  toolCallId: string;
  toolName: string;
  content: string;
  isError: boolean;
  ts: number;
}

export type StoredMessage = UserMessage | AssistantMessage | ToolResultMessage;

export interface CompactionData {
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  /** Wall-clock time the compaction entry was created (SPEC 10.4). */
  createdAt?: number;
}

export type EntryType = "message" | "compaction";

export interface SessionEntry {
  id: string;
  sessionId: string;
  parentId: string | null;
  seq: number;
  ts: number;
  type: EntryType;
  data: StoredMessage | CompactionData;
}

export type SessionKind = "chat" | "helper";
export type SessionSource = "telegram" | "web" | "cli" | "cron";

export interface Session {
  id: string;
  kind: SessionKind;
  parentSessionId: string | null;
  source: SessionSource;
  createdAt: number;
  model: string | null;
  provider: string | null;
  title: string | null;
}

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ToolResult {
  content: string;
  isError?: boolean;
  details?: unknown;
}

export type ApprovalDecision = "allow_once" | "always" | "deny";

export interface ApprovalInput {
  tool: string;
  args: Record<string, unknown>;
  /** Exact payload used for grants; defaults to the stable JSON of args. */
  grantPayload?: string;
}

/** Per-session set of real paths that `read` has loaded this session. */
export interface SessionReads {
  has(realPath: string): boolean;
  mark(realPath: string): void;
}

export interface ToolContext {
  sessionId: string;
  turnId: string;
  toolCallId: string;
  workspace: string;
  /** Real paths the read tool may reach: workspace, skills, memory, this session's tool-output. */
  readRoots: string[];
  /** Directory for this session's spilled tool output. */
  toolOutputDir: string;
  /** Originating chat binding key, when known (approvals, schedules). */
  chatKey?: string;
  signal: AbortSignal;
  reads: SessionReads;
  approve(input: ApprovalInput): Promise<ApprovalDecision>;
  /** Called by `read` after a successful read (skill usage bumps ride this). */
  onRead?(realPath: string): void;
  onUpdate?(partial: string): void;
}

export interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(args: unknown, ctx: ToolContext): Promise<ToolResult>;
  requiresApproval?(args: unknown): boolean | Promise<boolean>;
  /** Exact payload for an "always" grant; defaults to stableJson(args). */
  approvalPayload?(args: unknown): string;
}
