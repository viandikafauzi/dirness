import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import type { TurnEvent } from "../src/loop/events.ts";
import { loadEntries } from "../src/sessions/store.ts";
import type { AssistantMessage, StoredMessage, ToolResultMessage } from "../src/types.ts";
import { bindCliSession, makeHarness, type TestHarness } from "./harness.ts";

function toolResults(h: TestHarness, sessionId: string): ToolResultMessage[] {
  return loadEntries(h.db, sessionId)
    .filter((entry) => entry.type === "message" && (entry.data as StoredMessage).role === "toolResult")
    .map((entry) => entry.data as ToolResultMessage);
}

describe("runTurn loop", () => {
  test("scripted write -> read -> final writes the file and stores ordered entries; next run resumes", async () => {
    const h = await makeHarness();
    try {
      const sessionId = bindCliSession(h);
      h.provider
        .enqueueToolCalls([{ name: "write", arguments: { path: "notes.txt", content: "hello\nworld\n" } }])
        .enqueueToolCalls([{ name: "read", arguments: { path: "notes.txt" } }])
        .enqueueText("done");

      const result = await h.runner.run({
        sessionId,
        text: "write then read",
        signal: new AbortController().signal,
      });
      expect(result.stopReason).toBe("end_turn");
      expect(result.text).toBe("done");
      expect(await readFile(path.join(h.paths.workspaceDir, "notes.txt"), "utf8")).toBe("hello\nworld\n");

      const entries = loadEntries(h.db, sessionId);
      expect(entries.map((entry) => (entry.data as StoredMessage).role)).toEqual([
        "user",
        "assistant",
        "toolResult",
        "assistant",
        "toolResult",
        "assistant",
      ]);
      expect(entries.map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5, 6]);
      for (let i = 1; i < entries.length; i += 1) {
        expect(entries[i]?.parentId).toBe(entries[i - 1]?.id);
      }
      const readResult = entries[4]?.data as ToolResultMessage;
      expect(readResult.content).toContain("1|hello");
      expect(readResult.content).toContain("2|world");

      expect(h.provider.requests).toHaveLength(3);
      const first = h.provider.requests[0] as (typeof h.provider.requests)[number];
      expect(first.system).toContain("You are dirness");
      expect(first.tools.map((tool) => tool.name)).toEqual(["read", "write", "edit", "bash"]);
      // Tool schemas and system prompt are identical every request.
      expect(h.provider.requests[1]?.tools).toEqual(first.tools);
      expect(h.provider.requests[1]?.system).toBe(first.system);
      const firstUser = first.messages[0];
      if (firstUser?.role !== "user") throw new Error("expected a user message first");
      expect(firstUser.text).toMatch(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2} .+, cli\]\n\nwrite then read$/);

      h.provider.enqueueText("second");
      const second = await h.runner.run({ sessionId, text: "again", signal: new AbortController().signal });
      expect(second.text).toBe("second");
      const resume = h.provider.requests[3] as (typeof h.provider.requests)[number];
      expect(resume.messages).toHaveLength(7);
      expect(resume.messages.some((message) => message.role === "assistant" && message.text === "done")).toBe(true);
      const lastMessage = resume.messages.at(-1);
      if (lastMessage?.role !== "user") throw new Error("expected a user message last");
      expect(lastMessage.text).toContain("again");
      expect(lastMessage.text).toMatch(/^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2} .+, cli\]/);
    } finally {
      await h.cleanup();
    }
  });

  test("a length stop fails every tool call without running it", async () => {
    const h = await makeHarness();
    try {
      const sessionId = bindCliSession(h);
      h.provider
        .enqueue({
          toolCalls: [{ name: "write", arguments: { path: "should-not-exist.txt", content: "x" } }],
          stopReason: "length",
        })
        .enqueueText("recovered");
      const result = await h.runner.run({ sessionId, text: "go", signal: new AbortController().signal });
      expect(result.text).toBe("recovered");
      await expect(readFile(path.join(h.paths.workspaceDir, "should-not-exist.txt"), "utf8")).rejects.toThrow();
      const results = toolResults(h, sessionId);
      expect(results).toHaveLength(1);
      expect(results[0]?.isError).toBe(true);
      expect(results[0]?.content).toContain("output limit");
      expect(h.provider.requests).toHaveLength(2);
    } finally {
      await h.cleanup();
    }
  });

  test("max_tool_iterations stops new calls and makes one final tools-off request", async () => {
    const h = await makeHarness({ configText: "[agent]\nmax_tool_iterations = 2\n" });
    try {
      const sessionId = bindCliSession(h);
      h.provider
        .enqueueToolCalls([{ name: "bash", arguments: { command: "echo a" } }])
        .enqueueToolCalls([{ name: "bash", arguments: { command: "echo b" } }])
        .enqueueToolCalls([{ name: "bash", arguments: { command: "echo c" } }])
        .enqueueText("status final");

      const result = await h.runner.run({ sessionId, text: "loop", signal: new AbortController().signal });
      expect(result.text).toBe("status final");
      expect(result.stopReason).toBe("end_turn");
      expect(h.provider.requests).toHaveLength(4);
      const finalRequest = h.provider.requests[3] as (typeof h.provider.requests)[number];
      expect(finalRequest.tools).toHaveLength(0);
      expect(finalRequest.system).toContain("Tool iteration limit reached");

      const results = toolResults(h, sessionId);
      expect(results).toHaveLength(3);
      expect(results[0]?.content).toContain("a");
      expect(results[1]?.content).toContain("b");
      expect(results[2]?.isError).toBe(true);
      expect(results[2]?.content).toContain("max_tool_iterations");
    } finally {
      await h.cleanup();
    }
  });

  test("abort mid-stream stores the partial assistant text as aborted", async () => {
    const h = await makeHarness();
    try {
      const sessionId = bindCliSession(h);
      h.provider.enqueue({ textChunks: ["partial ", "rest"] });
      const controller = new AbortController();
      const events: TurnEvent[] = [];
      const result = await h.runner.run({
        sessionId,
        text: "hi",
        signal: controller.signal,
        emit: (event) => {
          events.push(event);
          if (event.type === "text_delta" && !controller.signal.aborted) controller.abort();
        },
      });
      expect(result.stopReason).toBe("aborted");
      expect(result.text).toBe("partial ");
      const entries = loadEntries(h.db, sessionId);
      const assistant = entries.at(-1)?.data as AssistantMessage;
      expect(assistant.role).toBe("assistant");
      expect(assistant.stopReason).toBe("aborted");
      expect(assistant.text).toBe("partial ");
      expect(events.some((event) => event.type === "turn_end" && event.stopReason === "aborted")).toBe(true);
      expect(events.some((event) => event.type === "turn_start")).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  test("a provider error is stored, emitted, and ends the turn", async () => {
    const h = await makeHarness();
    try {
      const sessionId = bindCliSession(h);
      h.provider.enqueue({ errorMessage: "boom from fake" });
      const events: TurnEvent[] = [];
      const result = await h.runner.run({
        sessionId,
        text: "fail",
        signal: new AbortController().signal,
        emit: (event) => events.push(event),
      });
      expect(result.stopReason).toBe("error");
      expect(result.error).toBe("boom from fake");
      const entries = loadEntries(h.db, sessionId);
      const assistant = entries.at(-1)?.data as AssistantMessage;
      expect(assistant.stopReason).toBe("error");
      expect(assistant.errorMessage).toBe("boom from fake");
      expect(events.some((event) => event.type === "error" && event.message === "boom from fake")).toBe(true);
      expect(events.at(-1)?.type).toBe("turn_end");
    } finally {
      await h.cleanup();
    }
  });
});
