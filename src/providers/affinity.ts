// Conversation-affinity headers for relays that route by a session id.
// OpenCode (opencode.ai/zen/go) rejects requests without x-opencode-session.

import { newId } from "../platform/random.ts";

export function isOpencodeBaseUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "opencode.ai" || host.endsWith(".opencode.ai");
  } catch {
    return false;
  }
}

export function affinityHeaders(baseUrl: string, sessionId: string | undefined): Record<string, string> {
  if (!isOpencodeBaseUrl(baseUrl)) return {};
  const value = sessionId !== undefined && sessionId !== "" ? sessionId : newId("oneshot");
  return { "x-opencode-session": value };
}
