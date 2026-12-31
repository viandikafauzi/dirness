import { readTextFile, statOrNull, writeTextFileAtomic } from "../platform/fs.ts";
import { utf8ByteLength } from "../platform/text.ts";
import type { Tool } from "../types.ts";
import { displayPath, resolveWritablePath } from "./paths.ts";

const MAX_WRITE_BYTES = 1024 * 1024;

export function createEditTool(): Tool {
  return {
    name: "edit",
    description:
      "Replace one exact occurrence of oldString with newString in a file that was read in this session. No regex; oldString must occur exactly once.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path; absolute inside the workspace, or relative to it." },
        oldString: { type: "string", description: "Exact text to replace; must occur exactly once." },
        newString: { type: "string", description: "Replacement text; empty deletes the matched text." },
      },
      required: ["path", "oldString", "newString"],
      additionalProperties: false,
    },
    async execute(rawArgs, ctx) {
      const args = rawArgs as { path: string; oldString: string; newString: string };
      const resolved = await resolveWritablePath(args.path, ctx.workspace, ctx.workspace);
      if (!resolved.ok) return { content: resolved.error, isError: true };

      const shown = displayPath(ctx.workspace, resolved.path);
      if (!ctx.reads.has(resolved.path)) {
        return { content: `file has not been read in this session; read it first: ${args.path}`, isError: true };
      }
      const stat = await statOrNull(resolved.path);
      if (stat === null) return { content: `file not found: ${args.path}`, isError: true };
      if (stat.isDirectory()) return { content: `not a file (directory): ${args.path}`, isError: true };
      if (args.oldString === "") return { content: "oldString must not be empty", isError: true };

      const text = (await readTextFile(resolved.path)) ?? "";
      let count = 0;
      let index = 0;
      for (;;) {
        const found = text.indexOf(args.oldString, index);
        if (found === -1) break;
        count += 1;
        index = found + args.oldString.length;
      }
      if (count === 0) return { content: `oldString not found in ${shown}`, isError: true };
      if (count > 1) {
        return { content: `oldString occurs ${count} times in ${shown}; it must be unique`, isError: true };
      }

      const found = text.indexOf(args.oldString);
      const updated = text.slice(0, found) + args.newString + text.slice(found + args.oldString.length);
      if (utf8ByteLength(updated) > MAX_WRITE_BYTES) {
        return { content: `resulting file is too large (max ${MAX_WRITE_BYTES} bytes)`, isError: true };
      }
      await writeTextFileAtomic(resolved.path, updated);
      return { content: `edited ${shown}`, details: { path: resolved.path } };
    },
  };
}
