import { formatTimestamp, resolvedTimeZone } from "../platform/clock.ts";
import type { ProviderMessage, StreamRequest } from "../providers/types.ts";
import type {
  Session,
  SessionEntry,
  SessionSource,
  StoredMessage,
  ThinkingLevel,
  ToolSchema,
  UserMessage,
} from "../types.ts";

export interface SystemPromptInput {
  workspace: string;
  home: string;
  /** Rendered `## Skills` section (phase 4); omitted when skills are disabled. */
  skillsBlock?: string;
  /** Adds the memory tool rule line (phase 5). */
  memoryEnabled?: boolean;
  /** Adds the delegate tool rule line (phase 6). */
  delegateEnabled?: boolean;
  /** Adds the schedule tool rule line (phase 7). */
  scheduleEnabled?: boolean;
}

/** The short frozen system prompt for a delegate helper (SPEC 8.8). */
export function buildHelperSystemPrompt(workspace: string): string {
  return [
    "You are a helper agent for dirness. You have a fresh conversation with only the task below.",
    `Workspace: ${workspace}. You share it with the parent agent.`,
    "Tools: read, write, edit, bash. Complete the task and reply with a concise final result. No chatter, no questions.",
  ].join("\n");
}

/** The frozen base system prompt (SPEC 10.1). No memory, date, or clock. */
export function buildSystemPrompt(input: SystemPromptInput): string {
  const sections = [
    "You are dirness, Dika's personal agent running on a Raspberry Pi 4B.",
    "Tone: direct, concise, no filler. Answer in the user's language.",
    [
      "Environment:",
      `- Linux aarch64 (arm64). Workspace: ${input.workspace}. Runtime home: ${input.home}.`,
      "- One process on the Pi. The workspace is the working directory for bash and the root for file tools.",
    ].join("\n"),
    [
      "How to work:",
      "- Read a file before changing it. Use read to inspect, write to create or replace, edit to change one exact occurrence.",
      "- Use bash for everything else. Every bash command is approved outside the model; a denied command returns an error and you should adapt.",
      "- File writes are confined to the workspace. Skills and memory directories are readable only.",
      ...(input.skillsBlock !== undefined
        ? [
            "- Create and fix skills with skill_manage. The skill list below is the index; read a skill before following or patching it.",
          ]
        : []),
      ...(input.memoryEnabled === true
        ? [
            "- Use memory for durable facts about Dika and the environment; memory search finds past messages. Memory writes are visible on your next message, not this turn.",
          ]
        : []),
      ...(input.delegateEnabled === true
        ? [
            "- Use delegate for messy side work that would flood this conversation. Helpers share the workspace but not your conversation, and only have read, write, edit, and bash.",
          ]
        : []),
      ...(input.scheduleEnabled === true
        ? [
            "- Use schedule for repeated work: create, list, or remove cron jobs. Creating a job asks for approval once, then it runs unattended and posts its output to the chat.",
          ]
        : []),
      "- Do not claim work you did not run; report command failures honestly.",
    ].join("\n"),
  ];
  if (input.skillsBlock !== undefined && input.skillsBlock.trim() !== "") sections.push(input.skillsBlock);
  return sections.join("\n\n");
}

/** Render a stored user message the deterministic way SPEC 10.2 defines. */
export function renderUserText(message: UserMessage, source: SessionSource, timezone?: string): string {
  const zone = resolvedTimeZone(timezone);
  const stamp = `[${formatTimestamp(message.ts, timezone)} ${zone}, ${source}]`;
  const parts = [stamp];
  if (message.context !== undefined && message.context.trim() !== "") parts.push(message.context);
  parts.push(message.text);
  return parts.join("\n\n");
}

export function toProviderMessages(
  entries: SessionEntry[],
  source: SessionSource,
  timezone?: string,
): ProviderMessage[] {
  const messages: ProviderMessage[] = [];
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = entry.data as StoredMessage;
    if (message.role === "user") {
      messages.push({ role: "user", text: renderUserText(message, source, timezone) });
    } else if (message.role === "assistant") {
      if (message.text === "" && message.toolCalls.length === 0) continue;
      const assistant: ProviderMessage = {
        role: "assistant",
        text: message.text,
        toolCalls: message.toolCalls.map((call) => ({
          id: call.id,
          name: call.name,
          arguments: call.rawArguments ?? JSON.stringify(call.arguments),
        })),
      };
      if (message.thinking !== undefined && message.thinking !== "") {
        assistant.thinking = message.thinking;
        if (message.thinkingSignature !== undefined && message.thinkingSignature !== "") {
          assistant.thinkingSignature = message.thinkingSignature;
        }
      }
      messages.push(assistant);
    } else {
      messages.push({
        role: "toolResult",
        toolCallId: message.toolCallId,
        toolName: message.toolName,
        content: message.content,
        isError: message.isError,
      });
    }
  }
  return messages;
}

/** Render provider-neutral messages as plain text (compaction input, review transcript). */
export function renderTranscriptText(messages: readonly ProviderMessage[]): string {
  const parts: string[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      parts.push(`[user]\n${message.text}`);
    } else if (message.role === "assistant") {
      let part = `[assistant]\n${message.text}`;
      for (const call of message.toolCalls) part += `\n[tool call: ${call.name}] ${call.arguments}`;
      parts.push(part);
    } else {
      parts.push(`[tool result: ${message.toolName}${message.isError ? " (error)" : ""}]\n${message.content}`);
    }
  }
  return parts.join("\n\n");
}

export interface BuildRequestInput {
  session: Session;
  entries: SessionEntry[];
  systemPrompt: string;
  tools: readonly ToolSchema[];
  model: string;
  maxOutputTokens: number;
  thinking?: ThinkingLevel;
  timezone?: string;
  compactionSummary?: string;
}

export function buildRequest(input: BuildRequestInput): StreamRequest {
  let system = input.systemPrompt;
  if (input.compactionSummary !== undefined && input.compactionSummary !== "") {
    system += `\n\n## Earlier conversation summary\n\n${input.compactionSummary}`;
  }
  const request: StreamRequest = {
    model: input.model,
    system,
    messages: toProviderMessages(input.entries, input.session.source, input.timezone),
    tools: input.tools,
    maxOutputTokens: input.maxOutputTokens,
    sessionId: input.session.id,
  };
  if (input.thinking !== undefined && input.thinking !== "off") request.thinking = input.thinking;
  return request;
}
