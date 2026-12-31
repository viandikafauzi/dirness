import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import * as path from "node:path";
import { runCli } from "../src/main.ts";
import { appendMessage, createSession, deleteSession, loadEntries } from "../src/sessions/store.ts";
import type { StoredMessage, ToolResultMessage, UserMessage } from "../src/types.ts";
import { bindCliSession, makeHarness, type TestHarness } from "./harness.ts";
import { writeFileAt } from "./helpers.ts";

function toolResults(h: TestHarness, sessionId: string): ToolResultMessage[] {
  return loadEntries(h.db, sessionId)
    .filter((entry) => entry.type === "message" && (entry.data as StoredMessage).role === "toolResult")
    .map((entry) => entry.data as ToolResultMessage);
}

function userMessages(h: TestHarness, sessionId: string): UserMessage[] {
  return loadEntries(h.db, sessionId)
    .filter((entry) => entry.type === "message" && (entry.data as StoredMessage).role === "user")
    .map((entry) => entry.data as UserMessage);
}

describe("memory files, tool, search, and review", () => {
  test("user entries carry a MEMORY.md/USER.md snapshot; a mid-turn add appears next turn; older renders stay stable", async () => {
    const h = await makeHarness();
    try {
      await writeFileAt(path.join(h.paths.memoryDir, "MEMORY.md"), "The Pi workspace is /home/pi/workspace.\n");
      await writeFileAt(path.join(h.paths.memoryDir, "USER.md"), "Dika prefers plain text.\n");
      const sessionId = bindCliSession(h);
      const signal = new AbortController().signal;

      h.provider
        .enqueueToolCalls([
          {
            name: "memory",
            arguments: { action: "add", file: "memory", content: "Dika runs opencode-go as the provider." },
          },
        ])
        .enqueueText("noted");
      await h.runner.run({ sessionId, text: "turn one", signal });
      const firstRequest = h.provider.requests[0];
      const firstUser = firstRequest?.messages[0];
      if (firstUser?.role !== "user") throw new Error("expected the first message to be user");
      expect(firstUser.text).toContain("## MEMORY.md\nThe Pi workspace is /home/pi/workspace.");
      expect(firstUser.text).toContain("## USER.md\nDika prefers plain text.");
      expect(firstUser.text).not.toContain("Dika runs opencode-go");
      expect(firstUser.text).toContain("turn one");

      const file = await readFile(path.join(h.paths.memoryDir, "MEMORY.md"), "utf8");
      expect(file).toBe("The Pi workspace is /home/pi/workspace.\n\nDika runs opencode-go as the provider.\n");

      h.provider.enqueueText("second");
      await h.runner.run({ sessionId, text: "turn two", signal });
      const secondRequest = h.provider.requests.at(-1);
      const firstUserAgain = secondRequest?.messages[0];
      if (firstUserAgain?.role !== "user") throw new Error("expected the first message to be user");
      // Older stored message rendering did not change (prefix stays stable).
      expect(firstUserAgain.text).toBe(firstUser.text);
      const lastUser = secondRequest?.messages.at(-1);
      if (lastUser?.role !== "user") throw new Error("expected user message last");
      expect(lastUser.text).toContain("Dika runs opencode-go as the provider.");
      expect(lastUser.text).toContain("## USER.md\nDika prefers plain text.");

      const users = userMessages(h, sessionId);
      expect(users[0]?.context).toContain("## MEMORY.md");
      expect(users[0]?.context).not.toContain("Dika runs opencode-go");
      expect(users[1]?.context).toContain("Dika runs opencode-go as the provider.");
    } finally {
      await h.cleanup();
    }
  });

  test("memory add past the cap, replace zero/two matches, and remove exactly once", async () => {
    const configText = ["[memory]", "max_chars_memory = 60", "max_chars_user = 60"].join("\n");
    const h = await makeHarness({ configText });
    try {
      const sessionId = bindCliSession(h);
      const signal = new AbortController().signal;
      h.provider
        .enqueueToolCalls([
          { name: "memory", arguments: { action: "add", file: "memory", content: "alpha" } },
          { name: "memory", arguments: { action: "add", file: "memory", content: "beta" } },
          { name: "memory", arguments: { action: "add", file: "memory", content: "x".repeat(60) } },
          { name: "memory", arguments: { action: "add", file: "memory", content: "dup" } },
          { name: "memory", arguments: { action: "add", file: "memory", content: "dup" } },
          { name: "memory", arguments: { action: "replace", file: "memory", oldText: "dup", newText: "once" } },
          { name: "memory", arguments: { action: "replace", file: "memory", oldText: "nope", newText: "y" } },
          { name: "memory", arguments: { action: "replace", file: "memory", oldText: "beta", newText: "gamma" } },
          { name: "memory", arguments: { action: "remove", file: "memory", oldText: "dup" } },
        ])
        .enqueueText("batch one");
      await h.runner.run({ sessionId, text: "memory ops", signal });
      let results = toolResults(h, sessionId);
      expect(results[0]?.isError).toBe(false);
      expect(results[1]?.isError).toBe(false);
      expect(results[2]?.isError).toBe(true);
      expect(results[2]?.content).toContain("cap");
      expect(results[2]?.content).toContain("> 60");
      expect(results[2]?.content).toContain("(current 12 chars)");
      expect(results[5]?.isError).toBe(true);
      expect(results[5]?.content).toContain("occurs 2 times");
      expect(results[6]?.isError).toBe(true);
      expect(results[6]?.content).toContain("not found");
      expect(results[7]?.isError).toBe(false);
      expect(results[8]?.isError).toBe(true);
      expect(results[8]?.content).toContain("occurs 2 times");

      h.provider
        .enqueueToolCalls([
          { name: "memory", arguments: { action: "remove", file: "memory", oldText: "dup\n\ndup" } },
          { name: "memory", arguments: { action: "remove", file: "memory", oldText: "alpha" } },
        ])
        .enqueueText("batch two");
      await h.runner.run({ sessionId, text: "more memory ops", signal });
      results = toolResults(h, sessionId);
      expect(results[9]?.isError).toBe(false);
      expect(results[10]?.isError).toBe(false);
      expect(await readFile(path.join(h.paths.memoryDir, "MEMORY.md"), "utf8")).toBe("gamma\n");
    } finally {
      await h.cleanup();
    }
  });

  test("secret values are refused in memory and skill writes", async () => {
    const secret = "sk-test-secret-value-123";
    const h = await makeHarness({ secretValues: [secret] });
    try {
      const sessionId = bindCliSession(h);
      const signal = new AbortController().signal;
      h.provider
        .enqueueToolCalls([
          { name: "memory", arguments: { action: "add", file: "user", content: `my key is ${secret}` } },
          {
            name: "skill_manage",
            arguments: {
              action: "create",
              name: "leaky",
              description: "A skill that leaks a key.",
              body: `Use ${secret}`,
            },
          },
        ])
        .enqueueText("refused");
      await h.runner.run({ sessionId, text: "store secrets", signal });
      const results = toolResults(h, sessionId);
      expect(results[0]?.isError).toBe(true);
      expect(results[0]?.content).toContain("secret value");
      expect(results[0]?.content).not.toContain(secret);
      expect(results[1]?.isError).toBe(true);
      expect(results[1]?.content).toContain("secret value");
      await expect(readFile(path.join(h.paths.memoryDir, "USER.md"), "utf8")).rejects.toThrow();
      await expect(readFile(path.join(h.paths.skillsDir, "leaky", "SKILL.md"), "utf8")).rejects.toThrow();
    } finally {
      await h.cleanup();
    }
  });

  test("memory search finds past messages with a snippet and session id, skips tool results, and respects deletion", async () => {
    const h = await makeHarness();
    try {
      const past = createSession(h.db, { source: "cli" });
      appendMessage(h.db, past.id, { role: "user", text: "The capital of France is Paris", ts: 1000 });
      appendMessage(h.db, past.id, {
        role: "assistant",
        text: "Noted: Paris is the capital.",
        toolCalls: [],
        stopReason: "end_turn",
        ts: 1001,
      });
      appendMessage(h.db, past.id, {
        role: "toolResult",
        toolCallId: "c1",
        toolName: "bash",
        content: "forbiddenword appears only in a tool result",
        isError: false,
        ts: 1002,
      });

      const sessionId = bindCliSession(h);
      const signal = new AbortController().signal;
      h.provider
        .enqueueToolCalls([{ name: "memory", arguments: { action: "search", query: "Paris" } }])
        .enqueueText("searched");
      await h.runner.run({ sessionId, text: "lookup capital", signal });
      const result = toolResults(h, sessionId)[0];
      expect(result?.isError).toBe(false);
      expect(result?.content).toContain(`session=${past.id}`);
      expect(result?.content).toContain("role=user");
      expect(result?.content).toContain("role=assistant");
      expect(result?.content).toContain("[Paris]");
      expect(result?.content).not.toContain("toolResult");

      h.provider
        .enqueueToolCalls([{ name: "memory", arguments: { action: "search", query: "forbiddenword" } }])
        .enqueueText("tool result check");
      await h.runner.run({ sessionId, text: "search tool-only word", signal });
      const second = toolResults(h, sessionId)[1];
      expect(second?.content).toContain("no matches for: forbiddenword");

      expect(deleteSession(h.db, past.id)).toBe(true);
      h.provider
        .enqueueToolCalls([{ name: "memory", arguments: { action: "search", query: "Paris" } }])
        .enqueueText("after delete");
      await h.runner.run({ sessionId, text: "search again", signal });
      const third = toolResults(h, sessionId)[2];
      expect(third?.content).toContain("no matches for: Paris");
    } finally {
      await h.cleanup();
    }
  });

  test("combined review applies valid skill and memory ops, caps ops, and resets the counter", async () => {
    const configText = [
      "[review]",
      "after_tool_iterations = 1",
      "[memory]",
      "max_chars_memory = 40",
      "max_chars_user = 60",
    ].join("\n");
    const h = await makeHarness({ configText });
    try {
      const sessionId = bindCliSession(h);
      const signal = new AbortController().signal;
      h.provider
        .enqueueToolCalls([{ name: "write", arguments: { path: "a.txt", content: "x" } }])
        .enqueueText("done");
      await h.runner.run({ sessionId, text: "write a file", signal });

      const reviewReply = JSON.stringify({
        skills: [
          {
            action: "create",
            name: "file-edit",
            description: "Edit files with the standard workflow.",
            body: "# File edit\n\nRead then edit.",
          },
        ],
        memory: [{ action: "add", file: "user", content: "Dika likes small diffs." }],
      });
      h.provider.enqueueText(reviewReply);
      const outcome = await h.runner.reviewIfDue(sessionId, signal);
      expect(outcome?.ran).toBe(true);
      expect(outcome?.applied).toBe(2);
      expect(outcome?.skillOps).toBe(1);
      expect(outcome?.memoryOps).toBe(1);

      const skillRaw = await readFile(path.join(h.paths.skillsDir, "file-edit", "SKILL.md"), "utf8");
      expect(skillRaw).toContain("created_by: review");
      expect(await readFile(path.join(h.paths.memoryDir, "USER.md"), "utf8")).toBe("Dika likes small diffs.\n");

      const reviewRequest = h.provider.requests.at(-1);
      expect(reviewRequest?.tools).toHaveLength(0);
      expect(reviewRequest?.system).toContain("## Current skill index");
      expect(reviewRequest?.system).toContain("## Current memory");
      const usage = h.db
        .query("SELECT turn_id, provider, model FROM usage WHERE turn_id = 'review'")
        .all() as Array<{ turn_id: string; provider: string }>;
      expect(usage).toHaveLength(1);

      // Counter reset: a second call with no new tool activity does nothing.
      const requestCount = h.provider.requests.length;
      expect(await h.runner.reviewIfDue(sessionId, signal)).toBeNull();
      expect(h.provider.requests.length).toBe(requestCount);
      // The skill index delta is delivered on the next user entry.
      h.provider.enqueueText("next");
      await h.runner.run({ sessionId, text: "after review", signal });
      expect(h.provider.requests.at(-1)?.system).not.toContain("file-edit: Edit files");
      const lastUser = userMessages(h, sessionId).at(-1);
      expect(lastUser?.context).toContain("[skills index changed: +file-edit]");

      // Over-cap op and over-4 ops are logged and skipped; the valid ones apply.
      h.provider.enqueueText(
        JSON.stringify({
          skills: [
            {
              action: "create",
              name: "second-skill",
              description: "Second useful skill.",
              body: "Body.",
            },
          ],
          memory: [
            { action: "add", file: "memory", content: "m".repeat(50) },
            { action: "add", file: "memory", content: "first fact" },
            { action: "add", file: "memory", content: "second fact" },
            { action: "add", file: "memory", content: "fifth op skipped" },
          ],
        }),
      );
      const capped = await h.runner.reviewIfDue(sessionId, signal, { force: true });
      expect(capped?.ran).toBe(true);
      expect(capped?.applied).toBe(3);
      expect(await readFile(path.join(h.paths.memoryDir, "MEMORY.md"), "utf8")).toBe("first fact\n\nsecond fact\n");
      expect(h.logs.some((line) => line.includes("review_op_skipped"))).toBe(true);
      expect(h.logs.some((line) => line.includes("review_op_skipped") && line.includes("more than 4"))).toBe(true);

      // Invalid JSON logs and applies nothing.
      h.provider.enqueueText("not json at all");
      const invalid = await h.runner.reviewIfDue(sessionId, signal, { force: true });
      expect(invalid?.ran).toBe(true);
      expect(invalid?.applied).toBe(0);
      expect(h.logs.some((line) => line.includes("review_invalid_json"))).toBe(true);
    } finally {
      await h.cleanup();
    }
  });

  test("a successful skill_manage resets the review counter", async () => {
    const configText = "[review]\nafter_tool_iterations = 2\n";
    const h = await makeHarness({ configText });
    try {
      const sessionId = bindCliSession(h);
      const signal = new AbortController().signal;
      h.provider
        .enqueueToolCalls([{ name: "memory", arguments: { action: "add", file: "memory", content: "fact" } }])
        .enqueueToolCalls([
          {
            name: "skill_manage",
            arguments: {
              action: "create",
              name: "tiny-skill",
              description: "A tiny skill for tests.",
              body: "Body text.",
            },
          },
        ])
        .enqueueText("done");
      await h.runner.run({ sessionId, text: "two iterations", signal });
      // Counter would be 2 (threshold) but the successful skill_manage reset it.
      const requests = h.provider.requests.length;
      expect(await h.runner.reviewIfDue(sessionId, signal)).toBeNull();
      expect(h.provider.requests.length).toBe(requests);
    } finally {
      await h.cleanup();
    }
  });

  test("review skips patching user-created and pinned skills unless allowed", async () => {
    const configText = "[review]\nafter_tool_iterations = 1\n";
    const h = await makeHarness({ configText });
    try {
      const writeSkill = async (name: string, createdLine: string, body: string): Promise<void> => {
        await writeFileAt(
          path.join(h.paths.skillsDir, name, "SKILL.md"),
          `---\nname: ${name}\ndescription: A test skill for ${name}.\n${createdLine}---\n${body}\n`,
        );
      };
      await writeSkill("agent-skill", "created_by: agent\n", "Original agent body.");
      await writeSkill("user-skill", "", "Original user body.");
      await writeSkill("pinned-skill", "created_by: agent\npin: true\n", "Original pinned body.");
      h.runner.skills.scan();
      const sessionId = bindCliSession(h);
      appendMessage(h.db, sessionId, { role: "user", text: "review my work", ts: 1 });
      const signal = new AbortController().signal;

      h.provider.enqueueText(
        JSON.stringify({
          skills: [
            { action: "patch", name: "agent-skill", oldString: "Original agent", newString: "Patched agent" },
            { action: "patch", name: "user-skill", oldString: "Original user", newString: "Patched user" },
            { action: "patch", name: "pinned-skill", oldString: "Original pinned", newString: "Patched pinned" },
          ],
        }),
      );
      const outcome = await h.runner.reviewIfDue(sessionId, signal, { force: true });
      expect(outcome?.applied).toBe(1);
      expect(await readFile(path.join(h.paths.skillsDir, "agent-skill", "SKILL.md"), "utf8")).toContain("Patched agent body.");
      expect(await readFile(path.join(h.paths.skillsDir, "user-skill", "SKILL.md"), "utf8")).toContain("Original user body.");
      expect(await readFile(path.join(h.paths.skillsDir, "pinned-skill", "SKILL.md"), "utf8")).toContain("Original pinned body.");
      expect(h.logs.some((line) => line.includes("created by the user"))).toBe(true);
      expect(h.logs.some((line) => line.includes("pinned"))).toBe(true);

      // With allow_patch_user_skills, the user skill patches; pinned still does not.
      h.config.review.allow_patch_user_skills = true;
      h.provider.enqueueText(
        JSON.stringify({
          skills: [
            { action: "patch", name: "user-skill", oldString: "Original user", newString: "Patched user" },
            { action: "patch", name: "pinned-skill", oldString: "Original pinned", newString: "Patched pinned" },
            { action: "delete", name: "agent-skill" },
          ],
        }),
      );
      const second = await h.runner.reviewIfDue(sessionId, signal, { force: true });
      expect(second?.applied).toBe(1);
      expect(await readFile(path.join(h.paths.skillsDir, "user-skill", "SKILL.md"), "utf8")).toContain("Patched user body.");
      expect(await readFile(path.join(h.paths.skillsDir, "pinned-skill", "SKILL.md"), "utf8")).toContain("Original pinned body.");
      expect(await readFile(path.join(h.paths.skillsDir, "agent-skill", "SKILL.md"), "utf8")).toContain("Patched agent body.");
    } finally {
      await h.cleanup();
    }
  });

  test("CLI memory show prints both files with their counts and caps", async () => {
    const h = await makeHarness();
    try {
      await writeFileAt(path.join(h.paths.memoryDir, "MEMORY.md"), "Memory line.\n");
      await writeFileAt(path.join(h.paths.memoryDir, "USER.md"), "User line.\n");
      const out: string[] = [];
      const code = await runCli(["memory", "show"], {
        env: { DIRNESS_HOME: h.home },
        out: (line) => out.push(line),
        err: (line) => out.push(line),
      });
      expect(code).toBe(0);
      const text = out.join("\n");
      expect(text).toContain("## MEMORY.md (13/2200 chars)");
      expect(text).toContain("Memory line.");
      expect(text).toContain("## USER.md (11/1375 chars)");
      expect(text).toContain("User line.");
    } finally {
      await h.cleanup();
    }
  });
});
