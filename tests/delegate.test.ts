import { describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import type { Provider, ProviderEvent, StreamRequest } from "../src/providers/types.ts";
import { loadEntries } from "../src/sessions/store.ts";
import type { ApprovalAsk, PendingApproval } from "../src/tools/approvals.ts";
import type { ApprovalDecision, AssistantMessage, StoredMessage, ToolResultMessage } from "../src/types.ts";
import { FakeProvider } from "./fake-provider.ts";
import { bindCliSession, makeHarness, newRunner } from "./harness.ts";

/** Wraps FakeProvider, tracks overlapping streams, and adds a small delay per event. */
class OverlapProvider implements Provider {
  inFlight = 0;
  maxInFlight = 0;
  requests: StreamRequest[] = [];
  constructor(
    private readonly inner: FakeProvider,
    private readonly delayMs = 8,
  ) {}

  async *stream(request: StreamRequest, signal: AbortSignal): AsyncIterable<ProviderEvent> {
    this.requests.push(request);
    this.inFlight += 1;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      for await (const event of this.inner.stream(request, signal)) {
        await new Promise((resolve) => setTimeout(resolve, this.delayMs));
        yield event;
      }
    } finally {
      this.inFlight -= 1;
    }
  }
}

function toolResults(db: Parameters<typeof loadEntries>[0], sessionId: string): ToolResultMessage[] {
  return loadEntries(db, sessionId)
    .filter((entry) => entry.type === "message" && (entry.data as StoredMessage).role === "toolResult")
    .map((entry) => entry.data as ToolResultMessage);
}

describe("delegate tool", () => {
  test("runs two helpers concurrently, isolated from parent history, and returns both results", async () => {
    const h = await makeHarness();
    try {
      const counting = new OverlapProvider(h.provider);
      const runner = newRunner(h, { provider: counting });
      const sessionId = bindCliSession(h);
      const usage = { inputTokens: 10, outputTokens: 2 };
      h.provider
        .enqueueToolCalls([{ name: "delegate", arguments: { tasks: ["task A", "task B"] } }], { usage })
        .enqueueText("helper final", { usage })
        .enqueueText("helper final", { usage })
        .enqueueText("parent done", { usage });

      const result = await runner.run({
        sessionId,
        text: "delegate now",
        signal: new AbortController().signal,
      });
      expect(result.text).toBe("parent done");
      expect(result.usage.inputTokens).toBe(40);
      expect(counting.maxInFlight).toBeGreaterThanOrEqual(2);

      const helperRequests = counting.requests.filter((request) => request.tools.length === 4);
      expect(helperRequests).toHaveLength(2);
      for (const request of helperRequests) {
        expect(request.tools.map((tool) => tool.name)).toEqual(["read", "write", "edit", "bash"]);
        expect(request.messages).toHaveLength(1);
        const first = request.messages[0];
        if (first?.role !== "user") throw new Error("expected helper user message");
        expect(first.text).toMatch(/\[user\]|\[task A\]|\[task B\]|, cli\]|task A|task B/);
        expect(first.text.includes("task A") !== first.text.includes("task B")).toBe(true);
        expect(first.text).not.toContain("delegate now");
        expect(request.system).toContain("helper agent for dirness");
        expect(request.system).toContain(h.paths.workspaceDir);
      }

      const parentFirst = counting.requests[0];
      expect(parentFirst?.tools.map((tool) => tool.name)).toEqual([
        "read",
        "write",
        "edit",
        "bash",
        "memory",
        "skill_manage",
        "delegate",
        "schedule",
      ]);
      const parentResult = toolResults(h.db, sessionId)[0];
      expect(parentResult?.isError).toBe(false);
      expect(parentResult?.content).toContain("helper 1:\nhelper final");
      expect(parentResult?.content).toContain("helper 2:\nhelper final");

      const helpers = h.db
        .query("SELECT id, kind, parent_session_id, source FROM sessions WHERE kind = 'helper' ORDER BY id")
        .all() as Array<{ id: string; kind: string; parent_session_id: string; source: string }>;
      expect(helpers).toHaveLength(2);
      for (const helper of helpers) {
        expect(helper.parent_session_id).toBe(sessionId);
        expect(helper.source).toBe("cli");
        const bound = h.db.query("SELECT key FROM bindings WHERE session_id = ?").all(helper.id);
        expect(bound).toHaveLength(0);
        const entries = loadEntries(h.db, helper.id);
        const firstUser = entries[0]?.data as StoredMessage;
        expect(firstUser.role).toBe("user");
        expect(["task A", "task B"]).toContain((firstUser as { text: string }).text);
      }

      const usageRows = h.db
        .query("SELECT session_id, turn_id FROM usage ORDER BY id")
        .all() as Array<{ session_id: string; turn_id: string }>;
      expect(usageRows).toHaveLength(4);
      for (const row of usageRows) {
        expect(row.session_id).toBe(sessionId);
        expect(row.turn_id).toBe(result.turnId);
      }
    } finally {
      await h.cleanup();
    }
  });

  test("helpers cannot use memory, skill_manage, delegate, or schedule", async () => {
    const h = await makeHarness();
    try {
      const sessionId = bindCliSession(h);
      h.provider
        .enqueueToolCalls([{ name: "delegate", arguments: { tasks: ["try memory"] } }])
        .enqueueToolCalls([{ name: "memory", arguments: { action: "search", query: "x" } }])
        .enqueueText("after unknown")
        .enqueueText("parent done");

      const result = await h.runner.run({ sessionId, text: "go", signal: new AbortController().signal });
      expect(result.text).toBe("parent done");
      const helper = h.db.query("SELECT id FROM sessions WHERE kind = 'helper'").get() as { id: string };
      const helperRequests = h.provider.requests.filter((request) => request.tools.length === 4);
      expect(helperRequests).toHaveLength(2);
      for (const request of helperRequests) {
        expect(request.tools.map((tool) => tool.name)).toEqual(["read", "write", "edit", "bash"]);
      }
      const resultEntry = toolResults(h.db, helper.id)[0];
      expect(resultEntry?.isError).toBe(true);
      expect(resultEntry?.content).toContain('unknown tool "memory"');
      const parentResult = toolResults(h.db, sessionId)[0];
      expect(parentResult?.content).toContain("after unknown");
    } finally {
      await h.cleanup();
    }
  });

  test("helper bash asks approval labelled helper with the parent chat key; deny errors only the helper", async () => {
    const asked: PendingApproval[] = [];
    const ask: ApprovalAsk = async (request): Promise<ApprovalDecision> => {
      asked.push(request);
      return "deny";
    };
    const h = await makeHarness({ ask });
    try {
      const sessionId = bindCliSession(h);
      h.provider
        .enqueueToolCalls([{ name: "delegate", arguments: { tasks: ["touch a file"] } }])
        .enqueueToolCalls([{ name: "bash", arguments: { command: "touch denied.txt" } }])
        .enqueueText("helper handled denial")
        .enqueueText("parent done");

      const result = await h.runner.run({
        sessionId,
        text: "go",
        signal: new AbortController().signal,
        chatKey: "cli:default",
      });
      expect(result.text).toBe("parent done");
      expect(asked).toHaveLength(1);
      expect(asked[0]?.tool).toBe("bash");
      expect(asked[0]?.label).toBe("helper");
      expect(asked[0]?.chatKey).toBe("cli:default");
      expect(asked[0]?.scope).toBe(realpathSync(h.paths.workspaceDir));
      expect(asked[0]?.args.command).toBe("touch denied.txt");

      const helper = h.db.query("SELECT id FROM sessions WHERE kind = 'helper'").get() as { id: string };
      const helperResult = toolResults(h.db, helper.id)[0];
      expect(helperResult?.isError).toBe(true);
      expect(helperResult?.content).toContain("approval denied");
      await expect(readFile(path.join(h.paths.workspaceDir, "denied.txt"), "utf8")).rejects.toThrow();

      const parentResult = toolResults(h.db, sessionId)[0];
      expect(parentResult?.isError).toBe(false);
      expect(parentResult?.content).toContain("helper handled denial");
    } finally {
      await h.cleanup();
    }
  });

  test("parent abort aborts both helpers and stores an aborted assistant message", async () => {
    let controllerRef: AbortController | null = null;
    let askCount = 0;
    const ask: ApprovalAsk = async () => {
      askCount += 1;
      if (askCount === 1) {
        setTimeout(() => controllerRef?.abort(), 60);
      }
      return "allow_once";
    };
    const h = await makeHarness({ ask });
    try {
      const sessionId = bindCliSession(h);
      h.provider
        .enqueueToolCalls([{ name: "delegate", arguments: { tasks: ["sleep A", "sleep B"] } }])
        .enqueueToolCalls([{ name: "bash", arguments: { command: "sleep 30" } }])
        .enqueueToolCalls([{ name: "bash", arguments: { command: "sleep 30" } }]);

      const controller = new AbortController();
      controllerRef = controller;
      const started = Date.now();
      const result = await h.runner.run({
        sessionId,
        text: "go",
        signal: controller.signal,
      });
      expect(Date.now() - started).toBeLessThan(5000);
      expect(result.stopReason).toBe("aborted");

      const entries = loadEntries(h.db, sessionId);
      const last = entries.at(-1)?.data as AssistantMessage;
      expect(last.role).toBe("assistant");
      expect(last.stopReason).toBe("aborted");

      const helpers = h.db.query("SELECT id FROM sessions WHERE kind = 'helper'").all() as Array<{ id: string }>;
      expect(helpers).toHaveLength(2);
      for (const helper of helpers) {
        const helperEntries = loadEntries(h.db, helper.id);
        expect(helperEntries.length).toBeGreaterThan(0);
      }
    } finally {
      await h.cleanup();
    }
  }, 15000);
});
