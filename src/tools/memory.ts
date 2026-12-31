import { formatTimestamp } from "../platform/clock.ts";
import type { Db } from "../platform/sqlite.ts";
import type { MemoryStore } from "../memory/files.ts";
import { searchMessages } from "../memory/search.ts";
import type { Tool, ToolResult } from "../types.ts";
import { containsSecretValue } from "../util/secret-scan.ts";

export interface MemoryRuntime {
  store: MemoryStore;
  db: Db;
  /** Agent timezone for search hit timestamps. */
  timezone: string;
  /** Resolved secret values (>= 8 chars) refused in memory writes. */
  secretValues: string[];
}

export function createMemoryTool(runtime: MemoryRuntime): Tool {
  return {
    name: "memory",
    description:
      "Durable memory and conversation search. add/replace/remove edit MEMORY.md (agent notes) or USER.md (about Dika); search queries past user and assistant messages in this and other sessions (default 5 results, max 20). Memory writes become visible to the model on the next user message.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["add", "replace", "remove", "search"] },
        file: { type: "string", enum: ["memory", "user"] },
        content: { type: "string" },
        oldText: { type: "string" },
        newText: { type: "string" },
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 20 },
      },
      required: ["action"],
      additionalProperties: false,
    },
    async execute(rawArgs): Promise<ToolResult> {
      const args = rawArgs as {
        action: string;
        file?: "memory" | "user";
        content?: string;
        oldText?: string;
        newText?: string;
        query?: string;
        limit?: number;
      };

      if (args.action === "search") {
        const query = (args.query ?? "").trim();
        if (query === "") return { content: "memory search needs a query", isError: true };
        const hits = searchMessages(runtime.db, query, args.limit ?? 5);
        if (hits.length === 0) return { content: `no matches for: ${query}` };
        const lines = hits.map(
          (hit, index) =>
            `${index + 1}. session=${hit.sessionId} entry=${hit.entryId} ts=${formatTimestamp(hit.ts, runtime.timezone)} role=${hit.role}\n   ${hit.snippet}`,
        );
        return { content: lines.join("\n") };
      }

      if (args.action === "add" || args.action === "replace" || args.action === "remove") {
        const file = args.file;
        if (file !== "memory" && file !== "user") {
          return { content: `memory ${args.action} needs file: "memory" or "user"`, isError: true };
        }
        if (args.action === "add") {
          if (typeof args.content !== "string") return { content: "memory add needs content", isError: true };
          if (containsSecretValue(args.content, runtime.secretValues)) {
            return { content: "refused: memory content contains a secret value", isError: true };
          }
          const result = await runtime.store.add(file, args.content);
          if (!result.ok) return { content: result.error ?? "memory add failed", isError: true };
          return { content: `added to ${runtime.store.fileNameFor(file)} (${result.text?.length ?? 0} chars)` };
        }
        if (args.action === "replace") {
          if (typeof args.oldText !== "string" || typeof args.newText !== "string") {
            return { content: "memory replace needs oldText and newText", isError: true };
          }
          if (containsSecretValue(args.newText, runtime.secretValues)) {
            return { content: "refused: memory content contains a secret value", isError: true };
          }
          const result = await runtime.store.replace(file, args.oldText, args.newText);
          if (!result.ok) return { content: result.error ?? "memory replace failed", isError: true };
          return { content: `replaced in ${runtime.store.fileNameFor(file)}` };
        }
        if (typeof args.oldText !== "string") return { content: "memory remove needs oldText", isError: true };
        const result = await runtime.store.remove(file, args.oldText);
        if (!result.ok) return { content: result.error ?? "memory remove failed", isError: true };
        return { content: `removed from ${runtime.store.fileNameFor(file)}` };
      }

      return { content: `invalid memory action: ${args.action}`, isError: true };
    },
  };
}
