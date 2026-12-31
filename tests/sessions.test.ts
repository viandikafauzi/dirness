import { describe, expect, test } from "bun:test";
import {
  appendCompaction,
  appendMessage,
  createSession,
  deleteBinding,
  deleteSession,
  getActiveBranch,
  getBinding,
  getSession,
  loadEntries,
  resolveBinding,
  setBinding,
} from "../src/sessions/store.ts";
import { makeHarness } from "./harness.ts";

describe("session store", () => {
  test("appends entries with seq, parent chain, title, and FTS rows", async () => {
    const h = await makeHarness();
    try {
      const session = createSession(h.db, { source: "cli" });
      expect(session.kind).toBe("chat");
      const user = appendMessage(h.db, session.id, { role: "user", text: "First line\nsecond line", ts: 1000 });
      const assistant = appendMessage(h.db, session.id, {
        role: "assistant",
        text: "hello there",
        toolCalls: [],
        stopReason: "end_turn",
        ts: 1001,
      });
      const toolResult = appendMessage(h.db, session.id, {
        role: "toolResult",
        toolCallId: "call_1",
        toolName: "read",
        content: "tool output is not indexed",
        isError: false,
        ts: 1002,
      });

      expect([user.seq, assistant.seq, toolResult.seq]).toEqual([1, 2, 3]);
      expect(user.parentId).toBeNull();
      expect(assistant.parentId).toBe(user.id);
      expect(toolResult.parentId).toBe(assistant.id);
      expect(getSession(h.db, session.id)?.title).toBe("First line");

      const searchRows = h.db.query("SELECT entry_id FROM message_search ORDER BY entry_id").all() as { entry_id: string }[];
      expect(searchRows.map((row) => row.entry_id).sort()).toEqual([user.id, assistant.id].sort());
      expect(loadEntries(h.db, session.id)).toHaveLength(3);
    } finally {
      await h.cleanup();
    }
  });

  test("active branch starts at firstKeptEntryId after a compaction", async () => {
    const h = await makeHarness();
    try {
      const session = createSession(h.db, { source: "cli" });
      appendMessage(h.db, session.id, { role: "user", text: "u1", ts: 1 });
      appendMessage(h.db, session.id, { role: "assistant", text: "a1", toolCalls: [], stopReason: "end_turn", ts: 2 });
      const kept = appendMessage(h.db, session.id, { role: "user", text: "u2", ts: 3 });
      appendMessage(h.db, session.id, { role: "assistant", text: "a2", toolCalls: [], stopReason: "end_turn", ts: 4 });
      appendMessage(h.db, session.id, { role: "user", text: "u3", ts: 5 });
      appendCompaction(h.db, session.id, { summary: "summary text", firstKeptEntryId: kept.id, tokensBefore: 999 });
      appendMessage(h.db, session.id, { role: "assistant", text: "a3", toolCalls: [], stopReason: "end_turn", ts: 6 });

      const branch = getActiveBranch(h.db, session.id);
      expect(branch.compaction?.data.summary).toBe("summary text");
      const texts = branch.entries.map((entry) => {
        const message = entry.data as { role: string; text?: string };
        return `${message.role}:${message.text}`;
      });
      expect(texts).toEqual(["user:u2", "assistant:a2", "user:u3", "assistant:a3"]);
    } finally {
      await h.cleanup();
    }
  });

  test("bindings resolve, /new semantics create a fresh session, and deleteSession cleans up", async () => {
    const h = await makeHarness();
    try {
      const first = resolveBinding(h.db, "cli:default", "cli");
      expect(first.created).toBe(true);
      const again = resolveBinding(h.db, "cli:default", "cli");
      expect(again.created).toBe(false);
      expect(again.session.id).toBe(first.session.id);
      expect(getBinding(h.db, "cli:default")).toBe(first.session.id);

      setBinding(h.db, "cli:other", first.session.id);
      expect(getBinding(h.db, "cli:other")).toBe(first.session.id);

      deleteBinding(h.db, "cli:default");
      const fresh = resolveBinding(h.db, "cli:default", "cli");
      expect(fresh.created).toBe(true);
      expect(fresh.session.id).not.toBe(first.session.id);
      expect(getSession(h.db, first.session.id)).toBeDefined();

      appendMessage(h.db, first.session.id, { role: "user", text: "indexed text", ts: 10 });
      h.db
        .query(
          "INSERT INTO usage (session_id, turn_id, provider, model, input_tokens, output_tokens, created_at) VALUES (?,?,?,?,?,?,?)",
        )
        .run(first.session.id, "turn_x", "openai", "m", 1, 2, 11);

      expect(deleteSession(h.db, first.session.id)).toBe(true);
      expect(getSession(h.db, first.session.id)).toBeUndefined();
      const fts = h.db.query("SELECT count(*) AS n FROM message_search WHERE session_id = ?").get(first.session.id) as {
        n: number;
      };
      expect(fts.n).toBe(0);
      expect(getBinding(h.db, "cli:other")).toBeUndefined();
      const usage = h.db.query("SELECT count(*) AS n FROM usage WHERE session_id = ?").get(first.session.id) as {
        n: number;
      };
      expect(usage.n).toBe(1);
      expect(deleteSession(h.db, first.session.id)).toBe(false);
    } finally {
      await h.cleanup();
    }
  });
});
