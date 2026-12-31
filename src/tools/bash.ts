import type { Config } from "../config/types.ts";
import { homedir, joinPath, writeTextFileAtomic } from "../platform/fs.ts";
import { runProcess } from "../platform/spawn.ts";
import { utf8ByteLength } from "../platform/text.ts";
import type { Tool } from "../types.ts";
import { safeFileName, spillSummary } from "./spill.ts";

const BASH_SPILL_THRESHOLD_BYTES = 64 * 1024;

function toolPath(): string {
  const dirs = [
    "/usr/local/sbin",
    "/usr/local/bin",
    "/usr/sbin",
    "/usr/bin",
    "/sbin",
    "/bin",
    joinPath(homedir(), ".local/bin"),
  ];
  return dirs.join(":");
}

export function createBashTool(config: Config): Tool {
  const bash = config.tools.bash;
  return {
    name: "bash",
    description:
      "Run a shell command with /bin/bash -lc in the workspace. Fails on non-zero exit; output over 64 KiB is spilled to a file. Every call needs Dika's approval unless a grant exists.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", minLength: 1, description: "The shell command to run." },
        timeoutSeconds: {
          type: "integer",
          minimum: 1,
          description: `Timeout in seconds (default ${bash.timeout_seconds}, max ${bash.max_timeout_seconds}).`,
        },
      },
      required: ["command"],
      additionalProperties: false,
    },
    requiresApproval: () => bash.approval !== "never",
    approvalPayload: (args) => (args as { command?: string }).command ?? "",
    async execute(rawArgs, ctx) {
      const args = rawArgs as { command: string; timeoutSeconds?: number };
      const requested = args.timeoutSeconds ?? bash.timeout_seconds;
      const timeoutSeconds = Math.min(requested, bash.max_timeout_seconds);
      const env = {
        PATH: toolPath(),
        HOME: ctx.workspace,
        LANG: process.env.LANG ?? "C.UTF-8",
      };

      const result = await runProcess({
        command: "/bin/bash",
        args: ["-lc", args.command],
        cwd: ctx.workspace,
        env,
        timeoutMs: timeoutSeconds * 1000,
        maxOutputBytes: bash.max_output_bytes,
        signal: ctx.signal,
      });

      const notes: string[] = [];
      let isError = false;
      if (result.spawnError !== undefined) {
        notes.push(`failed to start: ${result.spawnError}`);
        isError = true;
      }
      if (result.timedOut) {
        notes.push(`command timed out after ${timeoutSeconds}s`);
        isError = true;
      }
      if (result.aborted) {
        notes.push("command aborted");
        isError = true;
      }
      if (!result.timedOut && !result.aborted && result.spawnError === undefined && result.exitCode !== 0) {
        notes.push(`exit code ${result.exitCode ?? result.exitSignal ?? "unknown"}`);
        isError = true;
      }
      if (result.capped) notes.push(`output capped at ${bash.max_output_bytes} bytes`);

      let output = result.output;
      if (utf8ByteLength(output) > BASH_SPILL_THRESHOLD_BYTES) {
        const spillPath = joinPath(ctx.toolOutputDir, `${safeFileName(ctx.toolCallId)}.txt`);
        const diskText = output + (result.capped ? `\n[output capped at ${bash.max_output_bytes} bytes]\n` : "");
        try {
          await writeTextFileAtomic(spillPath, diskText);
          output = spillSummary(output, spillPath);
        } catch (error) {
          output = spillSummary(output, `${spillPath} (write failed: ${error instanceof Error ? error.message : String(error)})`);
        }
      }
      if (output === "") output = "(no output)";
      const suffix = notes.length > 0 ? `\n[${notes.join("; ")}]` : "";
      return {
        content: output + suffix,
        isError,
        details: {
          exitCode: result.exitCode,
          timedOut: result.timedOut,
          aborted: result.aborted,
          capped: result.capped,
        },
      };
    },
  };
}
