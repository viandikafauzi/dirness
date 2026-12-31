import type { Tool, ToolContext, ToolResult } from "../types.ts";

export interface DelegateHelperResult {
  /** 1-based helper number for the label (`helper 1`, `helper 2`). */
  index: number;
  sessionId?: string;
  text: string;
  isError?: boolean;
}

export interface DelegateRuntime {
  maxConcurrent: number;
  /** Run each task as a blank in-process helper and return results in task order. */
  run(tasks: string[], ctx: ToolContext): Promise<DelegateHelperResult[]>;
}

export function createDelegateTool(runtime: DelegateRuntime): Tool {
  return {
    name: "delegate",
    description:
      "Run 1-2 blank helper agents in parallel on separate tasks. Each helper gets a fresh conversation, the workspace, and only read/write/edit/bash; helpers cannot delegate or touch memory, skills, or schedules. Returns each helper's final text labelled helper 1 / helper 2. Bash calls from helpers still need approval.",
    parameters: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          items: { type: "string", minLength: 1 },
          minItems: 1,
          maxItems: 2,
          description: "One or two self-contained task descriptions.",
        },
      },
      required: ["tasks"],
      additionalProperties: false,
    },
    async execute(rawArgs, ctx): Promise<ToolResult> {
      const args = rawArgs as { tasks: string[] };
      const tasks = args.tasks.map((task) => task.trim());
      if (tasks.some((task) => task === "")) {
        return { content: "delegate: every task must be a non-empty string", isError: true };
      }
      const results = await runtime.run(tasks, ctx);
      const parts = results.map(
        (result) => `helper ${result.index}${result.isError === true ? " (error)" : ""}:\n${result.text}`,
      );
      const allErrored = results.length > 0 && results.every((result) => result.isError === true);
      return { content: parts.join("\n\n"), isError: allErrored };
    },
  };
}
