import type { Db } from "../platform/sqlite.ts";

export interface MessageSearchHit {
  sessionId: string;
  entryId: string;
  ts: number;
  role: string;
  /** Snippet around the match, <= 300 chars. */
  snippet: string;
}

const MAX_SNIPPET_CHARS = 300;

/**
 * Turn free text into a safe FTS5 query: word tokens, each quoted, joined by
 * implicit AND. Returns null when the query has no usable token.
 */
export function buildFtsQuery(query: string): string | null {
  const tokens = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
  if (tokens.length === 0) return null;
  return tokens.map((token) => `"${token.replace(/"/g, '""')}"`).join(" ");
}

interface RawHit {
  session_id: string;
  entry_id: string;
  ts: number;
  snippet: string;
}

function clipSnippet(value: string): string {
  const clean = value.replace(/\s+/g, " ").trim();
  if (clean.length <= MAX_SNIPPET_CHARS) return clean;
  return `${clean.slice(0, MAX_SNIPPET_CHARS - 1)}…`;
}

/**
 * FTS5 search over past user/assistant messages. BM25 ranking, newest first on
 * ties; the current session is included. The role is read from the entry row.
 */
export function searchMessages(db: Db, query: string, limit: number): MessageSearchHit[] {
  const fts = buildFtsQuery(query);
  if (fts === null) return [];
  const rows = db
    .query(
      "SELECT session_id, entry_id, ts, snippet(message_search, 0, '[', ']', '...', 24) AS snippet " +
        "FROM message_search WHERE message_search MATCH ? ORDER BY bm25(message_search) ASC, ts DESC LIMIT ?",
    )
    .all(fts, limit) as RawHit[];
  if (rows.length === 0) return [];

  const roleById = new Map<string, string>();
  const placeholders = rows.map(() => "?").join(",");
  const entries = db
    .query(`SELECT id, data FROM entries WHERE id IN (${placeholders})`)
    .all(...rows.map((row) => row.entry_id)) as Array<{ id: string; data: string }>;
  for (const entry of entries) {
    try {
      const parsed = JSON.parse(entry.data) as { role?: unknown };
      if (typeof parsed.role === "string") roleById.set(entry.id, parsed.role);
    } catch {
      // ignore malformed rows
    }
  }

  return rows.map((row) => ({
    sessionId: row.session_id,
    entryId: row.entry_id,
    ts: row.ts,
    role: roleById.get(row.entry_id) ?? "unknown",
    snippet: clipSnippet(row.snippet),
  }));
}
