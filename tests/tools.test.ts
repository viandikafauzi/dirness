import { describe, expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { mkdir, readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import { loadEntries } from "../src/sessions/store.ts";
import type { ApprovalAsk } from "../src/tools/approvals.ts";
import type { ApprovalDecision, StoredMessage, ToolResultMessage } from "../src/types.ts";
import { bindCliSession, makeHarness, newRunner, type TestHarness } from "./harness.ts";
import { writeFileAt } from "./helpers.ts";

function toolResults(h: TestHarness, sessionId: string): ToolResultMessage[] {
  return loadEntries(h.db, sessionId)
    .filter((entry) => entry.type === "message" && (entry.data as StoredMessage).role === "toolResult")
    .map((entry) => entry.data as ToolResultMessage);
}

describe("core tools", () => {
  test("read/write/edit enforce the jail and read-before-write", async () => {
    const h = await makeHarness();
    try {
      const sessionId = bindCliSession(h);
      await writeFileAt(path.join(h.paths.home, "outside.txt"), "outside content");
      await writeFileAt(path.join(h.paths.workspaceDir, "existing.txt"), "keep me");
      await writeFileAt(path.join(h.paths.workspaceDir, "doc.txt"), "a b a b");

      h.provider
        .enqueueToolCalls([
          { name: "read", arguments: { path: "../outside.txt" } },
          { name: "write", arguments: { path: "existing.txt", content: "clobbered" } },
          { name: "write", arguments: { path: "../escape.txt", content: "x" } },
        ])
        .enqueueToolCalls([{ name: "read", arguments: { path: "doc.txt" } }])
        .enqueueToolCalls([
          { name: "edit", arguments: { path: "doc.txt", oldString: "zzz", newString: "y" } },
          { name: "edit", arguments: { path: "doc.txt", oldString: "a b", newString: "y" } },
          { name: "edit", arguments: { path: "doc.txt", oldString: "a b a b", newString: "ok" } },
        ])
        .enqueueText("done");

      await h.runner.run({ sessionId, text: "files", signal: new AbortController().signal });
      const results = toolResults(h, sessionId);
      expect(results).toHaveLength(7);
      expect(results[0]?.isError).toBe(true);
      expect(results[0]?.content).toContain("outside the allowed roots");
      expect(results[1]?.isError).toBe(true);
      expect(results[1]?.content).toContain("read it first");
      expect(results[2]?.isError).toBe(true);
      expect(results[2]?.content).toContain("outside the workspace");
      expect(results[3]?.isError).toBe(false);
      expect(results[3]?.content).toContain("1|a b a b");
      expect(results[4]?.isError).toBe(true);
      expect(results[4]?.content).toContain("not found");
      expect(results[5]?.isError).toBe(true);
      expect(results[5]?.content).toContain("occurs 2 times");
      expect(results[6]?.isError).toBe(false);
      expect(results[6]?.content).toContain("edited doc.txt");

      expect(await readFile(path.join(h.paths.workspaceDir, "doc.txt"), "utf8")).toBe("ok");
      expect(await readFile(path.join(h.paths.workspaceDir, "existing.txt"), "utf8")).toBe("keep me");
      await expect(readFile(path.join(h.paths.home, "escape.txt"), "utf8")).rejects.toThrow();
    } finally {
      await h.cleanup();
    }
  });

  test("read honours offset/limit and names the next offset", async () => {
    const h = await makeHarness();
    try {
      const sessionId = bindCliSession(h);
      await writeFileAt(path.join(h.paths.workspaceDir, "lines.txt"), ["l1", "l2", "l3", "l4", "l5"].join("\n"));
      h.provider
        .enqueueToolCalls([{ name: "read", arguments: { path: "lines.txt", offset: 2, limit: 2 } }])
        .enqueueText("done");
      await h.runner.run({ sessionId, text: "offset", signal: new AbortController().signal });
      const result = toolResults(h, sessionId)[0];
      expect(result?.content).toContain("2|l2");
      expect(result?.content).toContain("3|l3");
      expect(result?.content).not.toContain("4|l4");
      expect(result?.content).toContain("next offset 4");
    } finally {
      await h.cleanup();
    }
  });

  test("bash runs with the allowlisted environment and workspace HOME", async () => {
    const previous = process.env.DIRNESS_SECRET_TEST_SECRET;
    process.env.DIRNESS_SECRET_TEST_SECRET = "leak-me-please";
    process.env.DIRNESS_HOME = "/should/not/leak";
    const h = await makeHarness();
    try {
      const sessionId = bindCliSession(h);
      const command =
        'printf "HOME=%s\\nSECRET=%s\\nDH=%s\\n" "$HOME" "${DIRNESS_SECRET_TEST_SECRET:-unset}" "${DIRNESS_HOME:-unset}"';
      h.provider.enqueueToolCalls([{ name: "bash", arguments: { command } }]).enqueueText("done");
      await h.runner.run({ sessionId, text: "env", signal: new AbortController().signal });
      const result = toolResults(h, sessionId)[0];
      expect(result?.isError).toBe(false);
      expect(result?.content).toContain(`HOME=${realpathSync(h.paths.workspaceDir)}`);
      const secretLine = (result?.content.split("\n") ?? []).find((line) => line.startsWith("SEC" + "RET="));
      expect(secretLine).toBeDefined();
      expect(secretLine ?? "").toContain("unset");
      expect(result?.content).toContain("DH=unset");
    } finally {
      await h.cleanup();
      if (previous === undefined) delete process.env.DIRNESS_SECRET_TEST_SECRET;
      else process.env.DIRNESS_SECRET_TEST_SECRET = previous;
      delete process.env.DIRNESS_HOME;
    }
  });

  test("bash timeout kills the whole process group", async () => {
    const h = await makeHarness();
    try {
      const sessionId = bindCliSession(h);
      h.provider
        .enqueueToolCalls([{ name: "bash", arguments: { command: "sleep 30 & echo $! > child.pid; wait", timeoutSeconds: 1 } }])
        .enqueueText("after");
      const started = Date.now();
      const result = await h.runner.run({ sessionId, text: "timeout", signal: new AbortController().signal });
      expect(Date.now() - started).toBeLessThan(8000);
      expect(result.text).toBe("after");

      const toolResult = toolResults(h, sessionId)[0];
      expect(toolResult?.isError).toBe(true);
      expect(toolResult?.content).toContain("timed out after 1s");

      const pidText = await readFile(path.join(h.paths.workspaceDir, "child.pid"), "utf8");
      const pid = Number(pidText.trim());
      expect(Number.isInteger(pid) && pid > 0).toBe(true);
      let alive = true;
      for (let i = 0; i < 30; i += 1) {
        try {
          process.kill(pid, 0);
        } catch {
          alive = false;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(alive).toBe(false);
    } finally {
      await h.cleanup();
    }
  }, 15000);

  test("bash approval: deny errors the call; an always grant allows bash in this dir and asks again in another dir", async () => {
    const asked: string[] = [];
    const decisions: ApprovalDecision[] = ["deny", "always", "allow_once"];
    const ask: ApprovalAsk = async (request) => {
      asked.push(String(request.args.command));
      return decisions.shift() ?? "deny";
    };
    const h = await makeHarness({ ask });
    try {
      const sessionId = bindCliSession(h);
      h.provider
        .enqueueToolCalls([{ name: "bash", arguments: { command: "echo denied > denied.txt" } }])
        .enqueueText("after deny")
        .enqueueToolCalls([{ name: "bash", arguments: { command: "echo one" } }])
        .enqueueText("done one")
        .enqueueToolCalls([{ name: "bash", arguments: { command: "echo two" } }])
        .enqueueText("done two");

      const signal = new AbortController().signal;
      let result = await h.runner.run({ sessionId, text: "t1", signal });
      expect(result.text).toBe("after deny");
      await expect(readFile(path.join(h.paths.workspaceDir, "denied.txt"), "utf8")).rejects.toThrow();
      expect(toolResults(h, sessionId)[0]?.content).toContain("approval denied");

      result = await h.runner.run({ sessionId, text: "t2", signal });
      expect(result.text).toBe("done one");
      // Same directory: the "always" grant covers any bash command, so no prompt.
      result = await h.runner.run({ sessionId, text: "t3", signal });
      expect(result.text).toBe("done two");
      expect(asked).toEqual(["echo denied > denied.txt", "echo one"]);

      const grants = h.db.query("SELECT tool, payload FROM grants").all() as { tool: string; payload: string }[];
      expect(grants).toContainEqual({ tool: "bash", payload: realpathSync(h.paths.workspaceDir) });

      // A different workspace directory asks again.
      const otherDir = path.join(h.tmp.dir, "other-workspace");
      await mkdir(otherDir);
      const otherRunner = newRunner(h, { ask, paths: { ...h.paths, workspaceDir: otherDir } });
      h.provider
        .enqueueToolCalls([{ name: "bash", arguments: { command: "echo three" } }])
        .enqueueText("done three");
      result = await otherRunner.run({ sessionId, text: "t4", signal });
      expect(result.text).toBe("done three");
      expect(asked).toEqual(["echo denied > denied.txt", "echo one", "echo three"]);

      const approvals = h.db
        .query("SELECT status, decision FROM approvals ORDER BY rowid")
        .all() as { status: string; decision: string }[];
      expect(approvals).toEqual([
        { status: "denied", decision: "deny" },
        { status: "approved", decision: "always" },
        { status: "approved", decision: "allow_once" },
      ]);
    } finally {
      await h.cleanup();
    }
  });

  test("yolo skips gated tools with no prompts, approval rows, or grants", async () => {
    const asked: string[] = [];
    const ask: ApprovalAsk = async (request) => {
      asked.push(String(request.args.command));
      return "deny";
    };
    const h = await makeHarness({ ask });
    try {
      const sessionId = bindCliSession(h);
      const yoloRunner = newRunner(h, { ask, yolo: true });
      h.provider
        .enqueueToolCalls([
          { name: "bash", arguments: { command: "echo yolo > yolo.txt" } },
          {
            name: "schedule",
            arguments: { action: "create", name: "yolo-job", cron: "0 9 * * *", kind: "prompt", payload: "hi", chat: "tg:42" },
          },
        ])
        .enqueueText("done yolo");
      const result = await yoloRunner.run({ sessionId, text: "go", signal: new AbortController().signal });
      expect(result.text).toBe("done yolo");
      expect(asked).toEqual([]);
      expect(await readFile(path.join(h.paths.workspaceDir, "yolo.txt"), "utf8")).toContain("yolo");
      const approvals = h.db.query("SELECT count(*) AS n FROM approvals").get() as { n: number };
      expect(approvals.n).toBe(0);
      const grants = h.db.query("SELECT count(*) AS n FROM grants").get() as { n: number };
      expect(grants.n).toBe(0);
      const jobs = h.db.query("SELECT count(*) AS n FROM cron_jobs").get() as { n: number };
      expect(jobs.n).toBe(1);
    } finally {
      await h.cleanup();
    }
  });

  test("large bash output spills to a tool-output file with a head/tail summary", async () => {
    const h = await makeHarness();
    try {
      const sessionId = bindCliSession(h);
      const command = "seq 1 20000 | sed 's/$/ xxxxxxxxxx/'";
      h.provider.enqueueToolCalls([{ name: "bash", arguments: { command } }]).enqueueText("done");
      await h.runner.run({ sessionId, text: "big", signal: new AbortController().signal });
      const result = toolResults(h, sessionId)[0];
      expect(result?.isError).toBe(false);
      expect(result?.content).toContain("output too large to inline");
      expect(result?.content).toContain("middle omitted");
      const match = result?.content.match(/full output: ([^\]]+)\]/);
      expect(match).not.toBeNull();
      const spillPath = match?.[1] ?? "";
      expect(spillPath).toContain(path.join("tool-output", sessionId));
      const spilled = await stat(spillPath);
      expect(spilled.size).toBeGreaterThan(64 * 1024);
    } finally {
      await h.cleanup();
    }
  });
});
