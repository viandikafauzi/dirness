import { describe, expect, test } from "bun:test";
import { readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import { runCli } from "../src/main.ts";
import { loadEntries } from "../src/sessions/store.ts";
import type { ApprovalAsk } from "../src/tools/approvals.ts";
import type { StoredMessage, ToolResultMessage, UserMessage } from "../src/types.ts";
import { bindCliSession, makeHarness, newRunner, type TestHarness } from "./harness.ts";

function toolResults(h: TestHarness, sessionId: string): ToolResultMessage[] {
  return loadEntries(h.db, sessionId)
    .filter((entry) => entry.type === "message" && (entry.data as StoredMessage).role === "toolResult")
    .map((entry) => entry.data as ToolResultMessage);
}

function skillFile(h: TestHarness, name: string): string {
  return path.join(h.paths.skillsDir, name, "SKILL.md");
}

const CREATE_REVIEW = {
  action: "create",
  name: "code-review",
  description: "Review a diff for bugs and style issues.",
  body: "# Code review\n\nRead the diff and check for bugs.\n",
};

describe("skills store and skill_manage", () => {
  test("create writes frontmatter, the next process prompt lists it (not the body), and read loads the body", async () => {
    const h = await makeHarness();
    try {
      const sessionId = bindCliSession(h);
      h.provider
        .enqueueToolCalls([{ name: "skill_manage", arguments: CREATE_REVIEW }])
        .enqueueText("created the skill");
      const signal = new AbortController().signal;
      const result = await h.runner.run({ sessionId, text: "make a skill", signal });
      expect(result.text).toBe("created the skill");
      expect(toolResults(h, sessionId)[0]?.isError).toBe(false);

      const raw = await readFile(skillFile(h, "code-review"), "utf8");
      expect(raw).toContain("name: code-review");
      expect(raw).toContain("description: Review a diff for bugs and style issues.");
      expect(raw).toContain("created_by: agent");
      expect(raw).toMatch(/created_at: \d{4}-\d{2}-\d{2}T/);
      expect(raw).toContain("Read the diff and check for bugs.");

      // A fresh process builds its prompt after the skill exists.
      const next = newRunner(h);
      expect(next.systemPrompt).toContain("- code-review: Review a diff for bugs and style issues.");
      expect(next.systemPrompt).toContain(skillFile(h, "code-review"));
      expect(next.systemPrompt).not.toContain("Read the diff and check for bugs.");
      expect(next.systemPrompt).toContain("<available_skills>");

      // The body loads through read; the read bumps use_count once per turn.
      h.provider
        .enqueueToolCalls([
          { name: "read", arguments: { path: skillFile(h, "code-review") } },
          { name: "read", arguments: { path: skillFile(h, "code-review") } },
        ])
        .enqueueText("loaded");
      const second = await next.run({ sessionId, text: "use the skill", signal });
      expect(second.text).toBe("loaded");
      const results = toolResults(h, sessionId);
      expect(results[1]?.isError).toBe(false);
      expect(results[1]?.content).toContain("Read the diff and check for bugs.");

      const usage = h.db
        .query("SELECT created_by, use_count, patch_count, last_used_at FROM skill_usage WHERE name = ?")
        .get("code-review") as {
        created_by: string | null;
        use_count: number;
        patch_count: number;
        last_used_at: number | null;
      };
      expect(usage.created_by).toBe("agent");
      expect(usage.use_count).toBe(1);
      expect(usage.patch_count).toBe(0);
      expect(typeof usage.last_used_at).toBe("number");
    } finally {
      await h.cleanup();
    }
  });

  test("patch needs a prior read; after read it applies; bad descriptions, duplicate create, invalid names fail", async () => {
    const h = await makeHarness();
    try {
      const sessionA = bindCliSession(h, "a");
      const sessionB = bindCliSession(h, "b");
      const signal = new AbortController().signal;

      h.provider.enqueueToolCalls([{ name: "skill_manage", arguments: CREATE_REVIEW }]).enqueueText("ok");
      await h.runner.run({ sessionId: sessionA, text: "create", signal });

      // Session B has not read the skill: patch is refused.
      h.provider
        .enqueueToolCalls([
          {
            name: "skill_manage",
            arguments: { action: "patch", name: "code-review", oldString: "Read the diff", newString: "Check the diff" },
          },
        ])
        .enqueueText("refused");
      await h.runner.run({ sessionId: sessionB, text: "patch without read", signal });
      let results = toolResults(h, sessionB);
      expect(results[0]?.isError).toBe(true);
      expect(results[0]?.content).toContain("has not been read in this session");

      // Read, then patch in the same session: accepted.
      h.provider
        .enqueueToolCalls([
          { name: "read", arguments: { path: skillFile(h, "code-review") } },
          {
            name: "skill_manage",
            arguments: { action: "patch", name: "code-review", oldString: "Read the diff", newString: "Check the diff" },
          },
        ])
        .enqueueText("patched");
      await h.runner.run({ sessionId: sessionB, text: "read then patch", signal });
      results = toolResults(h, sessionB);
      expect(results[2]?.isError).toBe(false);
      expect(results[2]?.content).toContain("patched skill code-review");
      const raw = await readFile(skillFile(h, "code-review"), "utf8");
      expect(raw).toContain("Check the diff and check for bugs.");
      const usage = h.db
        .query("SELECT use_count, patch_count FROM skill_usage WHERE name = ?")
        .get("code-review") as { use_count: number; patch_count: number };
      expect(usage.use_count).toBe(1);
      expect(usage.patch_count).toBe(1);

      // Validation failures in session A (which created the skill).
      h.provider
        .enqueueToolCalls([
          { name: "skill_manage", arguments: { ...CREATE_REVIEW, name: "Bad Name" } },
          {
            name: "skill_manage",
            arguments: { ...CREATE_REVIEW, name: "long-desc", description: "x".repeat(70) + "." },
          },
          { name: "skill_manage", arguments: { ...CREATE_REVIEW, name: "no-period", description: "No period here" } },
          { name: "skill_manage", arguments: { ...CREATE_REVIEW, body: "   " } },
          { name: "skill_manage", arguments: CREATE_REVIEW },
          {
            name: "skill_manage",
            arguments: { action: "patch", name: "code-review", oldString: "not there", newString: "x" },
          },
        ])
        .enqueueText("validated");
      await h.runner.run({ sessionId: sessionA, text: "bad attempts", signal });
      results = toolResults(h, sessionA);
      expect(results[1]?.isError).toBe(true);
      expect(results[1]?.content).toContain("invalid skill name");
      expect(results[2]?.isError).toBe(true);
      expect(results[2]?.content).toContain("description is too long");
      expect(results[3]?.isError).toBe(true);
      expect(results[3]?.content).toContain("must end with a period");
      expect(results[4]?.isError).toBe(true);
      expect(results[4]?.content).toContain("body is empty");
      expect(results[5]?.isError).toBe(true);
      expect(results[5]?.content).toContain("skill already exists: code-review");
      expect(results[6]?.isError).toBe(true);
      expect(results[6]?.content).toContain("oldString not found in code-review");
      await expect(stat(path.join(h.paths.skillsDir, "Bad Name"))).rejects.toThrow();
    } finally {
      await h.cleanup();
    }
  });

  test("delete asks for approval; denial keeps the skill, approval removes it", async () => {
    const asked: Array<{ tool: string; action: unknown; name: unknown }> = [];
    const decisions: Array<"deny" | "allow_once"> = ["deny", "allow_once"];
    const ask: ApprovalAsk = async (request) => {
      asked.push({ tool: request.tool, action: request.args.action, name: request.args.name });
      return decisions.shift() ?? "deny";
    };
    const h = await makeHarness({ ask });
    try {
      const sessionId = bindCliSession(h);
      await h.runner.skills.create({ name: "temp-skill", description: "Temporary skill.", body: "Body." });
      const signal = new AbortController().signal;

      h.provider
        .enqueueToolCalls([{ name: "skill_manage", arguments: { action: "delete", name: "temp-skill" } }])
        .enqueueText("denied");
      await h.runner.run({ sessionId, text: "delete it", signal });
      expect(toolResults(h, sessionId)[0]?.isError).toBe(true);
      expect(toolResults(h, sessionId)[0]?.content).toContain("approval denied");
      expect((await stat(skillFile(h, "temp-skill"))).isFile()).toBe(true);

      h.provider
        .enqueueToolCalls([{ name: "skill_manage", arguments: { action: "delete", name: "temp-skill" } }])
        .enqueueText("deleted");
      await h.runner.run({ sessionId, text: "delete it again", signal });
      expect(toolResults(h, sessionId)[1]?.isError).toBe(false);
      expect(toolResults(h, sessionId)[1]?.content).toContain("deleted skill temp-skill");
      await expect(stat(path.join(h.paths.skillsDir, "temp-skill"))).rejects.toThrow();
      expect(asked).toEqual([
        { tool: "skill_manage", action: "delete", name: "temp-skill" },
        { tool: "skill_manage", action: "delete", name: "temp-skill" },
      ]);
    } finally {
      await h.cleanup();
    }
  });

  test("a mid-session create queues a delta note on the next user entry and leaves the prompt frozen", async () => {
    const h = await makeHarness();
    try {
      const sessionId = bindCliSession(h);
      const signal = new AbortController().signal;
      h.provider.enqueueToolCalls([{ name: "skill_manage", arguments: CREATE_REVIEW }]).enqueueText("done");
      await h.runner.run({ sessionId, text: "create", signal });
      const frozenSystem = h.provider.requests[0]?.system ?? "";
      expect(frozenSystem).not.toContain("code-review: Review");

      h.provider.enqueueText("second answer");
      await h.runner.run({ sessionId, text: "next message", signal });
      const secondRequest = h.provider.requests.at(-1);
      expect(secondRequest?.system).toBe(frozenSystem);
      const lastMessage = secondRequest?.messages.at(-1);
      if (lastMessage?.role !== "user") throw new Error("expected user message last");
      expect(lastMessage.text).toContain("[skills index changed: +code-review]");
      expect(lastMessage.text).toContain("next message");

      const entries = loadEntries(h.db, sessionId);
      const users = entries
        .filter((entry) => entry.type === "message" && (entry.data as StoredMessage).role === "user")
        .map((entry) => entry.data as UserMessage);
      expect(users[0]?.context).toBeUndefined();
      expect(users[1]?.context).toBe("[skills index changed: +code-review]");

      // The note is delivered once per session.
      h.provider.enqueueText("third answer");
      await h.runner.run({ sessionId, text: "third message", signal });
      const thirdMessage = h.provider.requests.at(-1)?.messages.at(-1);
      if (thirdMessage?.role !== "user") throw new Error("expected user message last");
      expect(thirdMessage.text).not.toContain("skills index changed");
      expect(h.provider.requests.every((request) => request.system === frozenSystem)).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  test("CLI skills list and show read the store and usage rows", async () => {
    const h = await makeHarness();
    try {
      await h.runner.skills.create({
        name: "code-review",
        description: "Review a diff for bugs and style issues.",
        body: "# Code review\n\nCheck every hunk.\n",
      });
      const out: string[] = [];
      const err: string[] = [];
      let code = await runCli(["skills", "list"], {
        env: { DIRNESS_HOME: h.home },
        out: (line) => out.push(line),
        err: (line) => err.push(line),
      });
      expect(code).toBe(0);
      expect(out.join("\n")).toContain("- code-review: Review a diff for bugs and style issues.");
      expect(out.join("\n")).toContain("uses=0");

      const showOut: string[] = [];
      code = await runCli(["skills", "show", "code-review"], {
        env: { DIRNESS_HOME: h.home },
        out: (line) => showOut.push(line),
        err: (line) => err.push(line),
      });
      expect(code).toBe(0);
      expect(showOut.join("\n")).toContain("name: code-review");
      expect(showOut.join("\n")).toContain("Check every hunk.");

      const missingOut: string[] = [];
      code = await runCli(["skills", "show", "nope"], {
        env: { DIRNESS_HOME: h.home },
        out: (line) => missingOut.push(line),
        err: (line) => missingOut.push(line),
      });
      expect(code).toBe(1);
      expect(missingOut.join("\n")).toContain("skill not found: nope");
    } finally {
      await h.cleanup();
    }
  });
});
