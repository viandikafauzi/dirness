import { realPathOrNull } from "../platform/fs.ts";
import type { SkillDeltaLog } from "../skills/deltas.ts";
import type { SkillLibrary } from "../skills/store.ts";
import type { SkillUsageTracker } from "../skills/usage.ts";
import type { Tool, ToolResult } from "../types.ts";
import { containsSecretValue } from "../util/secret-scan.ts";
import { stableJson } from "../util/stable-json.ts";

export interface SkillRuntime {
  library: SkillLibrary;
  deltas: SkillDeltaLog;
  usage: SkillUsageTracker;
  /** Resolved secret values (>= 8 chars) refused in skill content. */
  secretValues: string[];
}

export function createSkillManageTool(runtime: SkillRuntime): Tool {
  return {
    name: "skill_manage",
    description:
      "Create, patch, or delete a skill in the skills directory. create needs name, description (one line, at most 60 chars, ends with a period) and body. patch replaces one exact occurrence in SKILL.md and requires the skill to have been read in this session. delete asks for approval.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["create", "patch", "delete"] },
        name: { type: "string", minLength: 1 },
        description: { type: "string" },
        body: { type: "string" },
        oldString: { type: "string" },
        newString: { type: "string" },
      },
      required: ["action", "name"],
      additionalProperties: false,
    },
    requiresApproval: (args) => (args as { action?: string }).action === "delete",
    approvalPayload: (args) => {
      const value = args as { action?: string; name?: string };
      return stableJson({ action: value.action ?? "delete", name: value.name ?? "" });
    },
    async execute(rawArgs, ctx): Promise<ToolResult> {
      const args = rawArgs as {
        action: string;
        name: string;
        description?: string;
        body?: string;
        oldString?: string;
        newString?: string;
      };
      if (args.action === "create") {
        if (typeof args.description !== "string" || typeof args.body !== "string") {
          return { content: "skill_manage create needs description and body", isError: true };
        }
        if (containsSecretValue(`${args.description}\n${args.body}`, runtime.secretValues)) {
          return { content: "refused: skill content contains a secret value", isError: true };
        }
        const result = await runtime.library.create({
          name: args.name,
          description: args.description,
          body: args.body,
          createdBy: "agent",
        });
        if (!result.ok || result.meta === undefined) {
          return { content: result.error ?? "skill create failed", isError: true };
        }
        runtime.deltas.record("+", args.name);
        runtime.usage.noteCreate(args.name, "agent");
        ctx.reads.mark((await realPathOrNull(result.meta.path)) ?? result.meta.path);
        return { content: `created skill ${args.name} at ${result.meta.path}` };
      }
      if (args.action === "patch") {
        if (typeof args.oldString !== "string" || typeof args.newString !== "string") {
          return { content: "skill_manage patch needs oldString and newString", isError: true };
        }
        const meta = runtime.library.get(args.name);
        if (meta === undefined) return { content: `skill not found: ${args.name}`, isError: true };
        const realPath = (await realPathOrNull(meta.path)) ?? meta.path;
        if (!ctx.reads.has(realPath)) {
          return { content: `skill has not been read in this session; read it first: ${args.name}`, isError: true };
        }
        if (containsSecretValue(args.newString, runtime.secretValues)) {
          return { content: "refused: skill content contains a secret value", isError: true };
        }
        const result = await runtime.library.patch({
          name: args.name,
          oldString: args.oldString,
          newString: args.newString,
        });
        if (!result.ok) return { content: result.error ?? "skill patch failed", isError: true };
        runtime.deltas.record("~", args.name);
        runtime.usage.notePatch(args.name);
        return { content: `patched skill ${args.name}` };
      }
      if (args.action === "delete") {
        const result = await runtime.library.remove(args.name);
        if (!result.ok) return { content: result.error ?? "skill delete failed", isError: true };
        runtime.deltas.record("-", args.name);
        return { content: `deleted skill ${args.name}` };
      }
      return { content: `invalid skill_manage action: ${args.action}`, isError: true };
    },
  };
}
