import { statOrNull, writeTextFileAtomic } from "../platform/fs.ts";
import { utf8ByteLength } from "../platform/text.ts";
import type { Tool } from "../types.ts";
import { displayPath, resolveWritablePath } from "./paths.ts";

const MAX_WRITE_BYTES = 1024 * 1024;

export function createWriteTool(): Tool {
  return {
    name: "write",
    description:
      "Create or replace a file inside the workspace. Parents are created. If the file already exists it must have been read in this session first.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path; absolute inside the workspace, or relative to it." },
        content: { type: "string", description: "Full file content." },
      },
      required: ["path", "content"],
      additionalProperties: false,
    },
    async execute(rawArgs, ctx) {
      const args = rawArgs as { path: string; content: string };
      const bytes = utf8ByteLength(args.content);
      if (bytes > MAX_WRITE_BYTES) {
        return { content: `content is too large (${bytes} bytes; max ${MAX_WRITE_BYTES})`, isError: true };
      }
      const resolved = await resolveWritablePath(args.path, ctx.workspace, ctx.workspace);
      if (!resolved.ok) return { content: resolved.error, isError: true };

      const stat = await statOrNull(resolved.path);
      if (stat !== null && stat.isDirectory()) {
        return { content: `path is a directory: ${args.path}`, isError: true };
      }
      if (stat !== null && !ctx.reads.has(resolved.path)) {
        return { content: `file exists; read it first: ${args.path}`, isError: true };
      }

      await writeTextFileAtomic(resolved.path, args.content);
      ctx.reads.mark(resolved.path);
      const shown = displayPath(ctx.workspace, resolved.path);
      return { content: `wrote ${shown} (${bytes} bytes)`, details: { path: resolved.path, bytes } };
    },
  };
}
