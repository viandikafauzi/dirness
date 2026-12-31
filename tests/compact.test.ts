import { describe, expect, test } from "bun:test";
import { stat } from "node:fs/promises";
import * as path from "node:path";
import { estimateRequestTokens } from "../src/loop/tokens.ts";
import { loadEntries } from "../src/sessions/store.ts";
import { appendMessage } from "../src/sessions/store.ts";
import type { StoredMessage, ToolResultMessage } from "../src/types.ts";
import { bindCliSession, makeHarness, newRunner, type TestHarness } from "./harness.ts";

const COMPACT_CONFIG = ["[context]", "keep_recent_tokens = 100"].join("\n");
const COMPACT_LIMITS = { contextWindow: 6000, maxOutputTokens: 200 };

function compactRows(h: TestHarness, sessionId: string): number {
  const row = h.db
    .query("SELECT count(*) AS n FROM entries WHERE session_id = ? AND type = 'compaction'")
    .get(sessionId) as { n: number };
  return row.n;
}

async function seedLongHistory(h: TestHarness, sessionId: string): Promise<void> {
  appendMessage(h.db, sessionId, { role: "user", text: `u1 ${"a".repeat(6000)}`, ts: 1000 });
  appendMessage(h.db, sessionId, {
    role: "assistant",
    text: `a1 ${"b".repeat(6000)}`,
    toolCalls: [],
    stopReason: "end_turn",
    ts: 1001,
  });
  appendMessage(h.db, sessionId, { role: "user", text: `u2 ${"c".repeat(6000)}`, ts: 1002 });
}

describe("context budget and compaction", () => {
  test("over-budget history compacts once; next request starts with summary then kept tail; originals untouched", async () => {
    const h = await makeHarness({ configText: COMPACT_CONFIG, modelLimits: COMPACT_LIMITS });
    try {
      const sessionId = bindCliSession(h);
      await seedLongHistory(h, sessionId);
      const seeded = loadEntries(h.db, sessionId);
      expect(seeded).toHaveLength(3);

      h.provider.enqueueText("short summary of earlier work").enqueueText("final answer");
      const controller = new AbortController();
      const first = await h.runner.run({ sessionId, text: "go", signal: controller.signal });
      expect(first.stopReason).toBe("end_turn");
      expect(first.text).toBe("final answer");

      expect(compactRows(h, sessionId)).toBe(1);
      const entries = loadEntries(h.db, sessionId);
      const compaction = entries.find((entry) => entry.type === "compaction");
      expect(compaction).toBeDefined();
      const data = compaction?.data as {
        summary: string;
        firstKeptEntryId: string;
        tokensBefore: number;
        createdAt?: number;
      };
      expect(data.summary).toBe("short summary of earlier work");
      expect(data.tokensBefore).toBeGreaterThan(0);
      expect(typeof data.createdAt).toBe("number");
      const keptEntry = entries.find((entry) => entry.id === data.firstKeptEntryId);
      if (keptEntry === undefined) throw new Error("firstKeptEntryId not found");
      expect((keptEntry.data as { role: string }).role).toBe("user");
      expect((keptEntry.data as { text: string }).text).toBe("go");

      // Original rows are untouched.
      const all = loadEntries(h.db, sessionId);
      const seededTexts = seeded.map((entry) => {
        const message = entry.data as { text?: string };
        return message.text ?? "";
      });
      expect(all.slice(0, 3).map((entry) => (entry.data as { text?: string }).text ?? "")).toEqual(seededTexts);

      // Request 0 is the summary call; request 1 is the compacted main request.
      expect(h.provider.requests).toHaveLength(2);
      const summaryRequest = h.provider.requests[0];
      expect(summaryRequest?.tools).toHaveLength(0);
      expect(summaryRequest?.system).toContain("summarize");
      const mainRequest = h.provider.requests[1];
      expect(mainRequest?.system).toContain("## Earlier conversation summary");
      expect(mainRequest?.system).toContain("short summary of earlier work");
      expect(mainRequest?.messages).toHaveLength(1);
      const firstMessage = mainRequest?.messages[0];
      if (firstMessage?.role !== "user") throw new Error("expected a single user message");
      expect(firstMessage.text).toContain("go");
      expect(firstMessage.text).not.toContain("u1 aaa");

      // The next turn reuses the summary and does not summarize again.
      h.provider.enqueueText("again");
      const second = await h.runner.run({ sessionId, text: "more", signal: controller.signal });
      expect(second.text).toBe("again");
      expect(compactRows(h, sessionId)).toBe(1);
      expect(h.provider.requests).toHaveLength(3);
      const nextRequest = h.provider.requests[2];
      expect(nextRequest?.system).toContain("short summary of earlier work");
      expect(nextRequest?.messages).toHaveLength(3);
      const roles = nextRequest?.messages.map((message) => message.role);
      expect(roles).toEqual(["user", "assistant", "user"]);
    } finally {
      await h.cleanup();
    }
  });

  test("a failed summary call still sends the turn with the oldest messages dropped, and logs", async () => {
    const h = await makeHarness({ configText: COMPACT_CONFIG, modelLimits: COMPACT_LIMITS });
    try {
      const sessionId = bindCliSession(h);
      await seedLongHistory(h, sessionId);

      h.provider.enqueue({ errorMessage: "summary exploded" }).enqueueText("answered anyway");
      const result = await h.runner.run({
        sessionId,
        text: "go",
        signal: new AbortController().signal,
      });
      expect(result.text).toBe("answered anyway");
      expect(compactRows(h, sessionId)).toBe(0);

      const mainRequest = h.provider.requests[1];
      expect(mainRequest?.messages.length).toBeLessThan(4);
      expect(mainRequest?.messages[0]?.role).toBe("user");
      const firstMessage = mainRequest?.messages[0];
      if (firstMessage?.role !== "user") throw new Error("expected a user message first");
      expect(firstMessage.text).toContain("u2");
      expect(h.logs.some((line) => line.includes("compaction_failed"))).toBe(true);
      expect(h.logs.some((line) => line.includes("context_dropped_messages"))).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  test("reported input tokens twice the estimate double the effective budget; restart resets the scale", async () => {
    const configText = ["[context]", "keep_recent_tokens = 100"].join("\n");
    const modelLimits = { contextWindow: 6000, maxOutputTokens: 100 };
    const longText = "x".repeat(6000);

    // Scale 2: turn 1 reports twice the estimate; turn 2 then triggers compaction.
    {
      const h = await makeHarness({ configText, modelLimits });
      try {
        const sessionId = bindCliSession(h);
        h.provider.enqueueText("hi", {
          usage: (request) => ({ inputTokens: estimateRequestTokens(request) * 2, outputTokens: 1 }),
        });
        await h.runner.run({ sessionId, text: "hello", signal: new AbortController().signal });
        const probe = estimateRequestTokens({
          system: "",
          messages: [{ role: "user", text: "probe" }],
          tools: [],
        });
        // ceil(5/4) + 8 framing + ceil("[]".length/4) tool schemas
        expect(probe).toBe(11);

        h.provider.enqueueText("short summary").enqueueText("answer");
        await h.runner.run({ sessionId, text: longText, signal: new AbortController().signal });
        expect(compactRows(h, sessionId)).toBe(1);
        expect(h.provider.requests[1]?.tools).toHaveLength(0);
        expect(h.provider.requests[2]?.system).toContain("short summary");
      } finally {
        await h.cleanup();
      }
    }

    // Restart: the same history and message on a fresh runner stays under budget at scale 1.
    {
      const h = await makeHarness({ configText, modelLimits });
      try {
        const sessionId = bindCliSession(h);
        const runner1 = newRunner(h);
        h.provider.enqueueText("hi", {
          usage: (request) => ({ inputTokens: estimateRequestTokens(request) * 2, outputTokens: 1 }),
        });
        await runner1.run({ sessionId, text: "hello", signal: new AbortController().signal });

        const runner2 = newRunner(h);
        h.provider.enqueueText("after restart");
        await runner2.run({ sessionId, text: longText, signal: new AbortController().signal });
        expect(compactRows(h, sessionId)).toBe(0);
        expect(h.provider.requests).toHaveLength(2);
        expect(h.provider.requests[1]?.messages).toHaveLength(3);
      } finally {
        await h.cleanup();
      }
    }
  });

  test("a bash result over the inline cap spills with head/tail, size, path; read of the path works", async () => {
    const h = await makeHarness();
    try {
      const sessionId = bindCliSession(h);
      const spillPath = path.join(h.paths.toolOutputDir, sessionId, "call_1.txt");
      h.provider
        .enqueueToolCalls([{ name: "bash", arguments: { command: "seq 1 10000" } }])
        .enqueueToolCalls([{ name: "read", arguments: { path: spillPath } }])
        .enqueueText("done");
      await h.runner.run({ sessionId, text: "big", signal: new AbortController().signal });

      const results = loadEntries(h.db, sessionId)
        .filter((entry) => entry.type === "message" && (entry.data as StoredMessage).role === "toolResult")
        .map((entry) => entry.data as ToolResultMessage);
      expect(results).toHaveLength(2);
      expect(results[0]?.isError).toBe(false);
      const marker = results[0]?.content.match(/output too large to inline: (\d+) bytes, (\d+) lines/);
      expect(marker).not.toBeNull();
      expect(Number(marker?.[1])).toBeGreaterThan(20000);
      expect(results[0]?.content).toContain(`full output: ${spillPath}`);
      expect(results[0]?.content).toContain("middle omitted");
      expect(results[0]?.content).not.toBe("");

      const spilled = await stat(spillPath);
      expect(spilled.size).toBe(Number(marker?.[1]));

      expect(results[1]?.isError).toBe(false);
      expect(results[1]?.content).toContain("1|1\n2|2");
      expect(results[1]?.content).toContain("next offset 2001");
    } finally {
      await h.cleanup();
    }
  });

  test("trim only touches the request view, keeps the newest two tool results, and never edits rows", async () => {
    const { trimOldToolResults } = await import("../src/loop/compact.ts");
    const h = await makeHarness({ configText: COMPACT_CONFIG, modelLimits: COMPACT_LIMITS });
    try {
      const sessionId = bindCliSession(h);
      const entries = [
        appendMessage(h.db, sessionId, { role: "user", text: "u", ts: 1 }),
        appendMessage(h.db, sessionId, {
          role: "toolResult",
          toolCallId: "c1",
          toolName: "bash",
          content: "[output too large to inline: 100 bytes, 2 lines; full output: /tmp/spilled-one.txt]\nhead",
          isError: false,
          ts: 2,
        }),
        appendMessage(h.db, sessionId, {
          role: "toolResult",
          toolCallId: "c2",
          toolName: "bash",
          content: "short output",
          isError: false,
          ts: 3,
        }),
        appendMessage(h.db, sessionId, {
          role: "toolResult",
          toolCallId: "c3",
          toolName: "read",
          content: "newest output",
          isError: false,
          ts: 4,
        }),
      ];
      const trimmed = trimOldToolResults(entries, 2);
      expect((trimmed[1]?.data as ToolResultMessage).content).toBe(
        "[old tool output trimmed: /tmp/spilled-one.txt]",
      );
      expect((trimmed[2]?.data as ToolResultMessage).content).toBe("short output");
      expect((trimmed[3]?.data as ToolResultMessage).content).toBe("newest output");
      // Stored rows did not change.
      const stored = loadEntries(h.db, sessionId);
      expect((stored[1]?.data as ToolResultMessage).content).toContain("full output: /tmp/spilled-one.txt");
      // A non-spilled old result gets the "not spilled" marker.
      const second = trimOldToolResults(entries, 1);
      expect((second[2]?.data as ToolResultMessage).content).toBe("[old tool output trimmed: not spilled]");
    } finally {
      await h.cleanup();
    }
  });
});
