import { readTextFile, statOrNull } from "../platform/fs.ts";
import { clipToBytes, utf8ByteLength } from "../platform/text.ts";
import type { Tool } from "../types.ts";
import { resolveReadablePath } from "./paths.ts";

const READ_BYTE_CAP = 64 * 1024;
const DEFAULT_LINE_LIMIT = 2000;

export function createReadTool(): Tool {
  return {
    name: "read",
    description:
      "Read a text file as numbered lines. Use it before changing an existing file. Allowed roots: the workspace, the skills directory, the memory directory, and this session's tool-output directory.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path; absolute, or relative to the workspace." },
        offset: { type: "integer", minimum: 1, description: "1-based first line to read (default 1)." },
        limit: { type: "integer", minimum: 1, description: "Maximum number of lines (default 2000)." },
      },
      required: ["path"],
      additionalProperties: false,
    },
    async execute(rawArgs, ctx) {
      const args = rawArgs as { path: string; offset?: number; limit?: number };
      const resolved = await resolveReadablePath(args.path, ctx.workspace, ctx.readRoots);
      if (!resolved.ok) return { content: resolved.error, isError: true };

      const stat = await statOrNull(resolved.path);
      if (stat === null) return { content: `file not found: ${args.path}`, isError: true };
      if (stat.isDirectory()) return { content: `not a file (directory): ${args.path}`, isError: true };

      const text = (await readTextFile(resolved.path)) ?? "";
      const offset = args.offset ?? 1;
      const limit = args.limit ?? DEFAULT_LINE_LIMIT;
      const lines = text === "" ? [] : text.split("\n");
      if (lines.length > 0 && lines[lines.length - 1] === "" && text.endsWith("\n")) lines.pop();

      ctx.reads.mark(resolved.path);
      ctx.onRead?.(resolved.path);

      if (lines.length === 0) return { content: "" };
      const startIndex = offset - 1;
      if (startIndex >= lines.length) {
        return { content: `[no lines at offset ${offset}; the file has ${lines.length} lines]` };
      }

      const parts: string[] = [];
      let bytes = 0;
      let stopIndex = startIndex;
      let truncatedByCap = false;

      for (let i = startIndex; i < lines.length && i - startIndex < limit; i += 1) {
        const rendered = `${i + 1}|${lines[i]}`;
        const addedBytes = utf8ByteLength(rendered) + (parts.length > 0 ? 1 : 0);
        if (bytes + addedBytes > READ_BYTE_CAP) {
          truncatedByCap = true;
          if (parts.length === 0) {
            parts.push(clipToBytes(rendered, READ_BYTE_CAP));
            stopIndex = i + 1;
          } else {
            stopIndex = i;
          }
          break;
        }
        parts.push(rendered);
        bytes += addedBytes;
        stopIndex = i + 1;
      }

      let output = parts.join("\n");
      if (stopIndex < lines.length) {
        const nextOffset = stopIndex + 1;
        if (truncatedByCap) {
          output += `\n[output capped at ${READ_BYTE_CAP} bytes; next offset ${nextOffset}]`;
        } else {
          output += `\n[more lines available; next offset ${nextOffset}]`;
        }
      }
      return { content: output };
    },
  };
}
