import { nowMs } from "../platform/clock.ts";
import { newId } from "../platform/random.ts";
import type { Db } from "../platform/sqlite.ts";
import type {
  CompactionData,
  EntryType,
  Session,
  SessionEntry,
  SessionKind,
  SessionSource,
  StoredMessage,
} from "../types.ts";

interface SessionRow {
  id: string;
  kind: string;
  parent_session_id: string | null;
  source: string;
  created_at: number;
  model: string | null;
  provider: string | null;
  title: string | null;
}

interface EntryRow {
  id: string;
  session_id: string;
  parent_id: string | null;
  seq: number;
  type: string;
  ts: number;
  data: string;
}

export interface CreateSessionInput {
  id?: string;
  kind?: SessionKind;
  parentSessionId?: string | null;
  source: SessionSource;
  model?: string | null;
  provider?: string | null;
  title?: string | null;
  createdAt?: number;
}

function rowToSession(row: SessionRow): Session {
  return {
    id: row.id,
    kind: row.kind as SessionKind,
    parentSessionId: row.parent_session_id,
    source: row.source as SessionSource,
    createdAt: row.created_at,
    model: row.model,
    provider: row.provider,
    title: row.title,
  };
}

function rowToEntry(row: EntryRow): SessionEntry {
  return {
    id: row.id,
    sessionId: row.session_id,
    parentId: row.parent_id,
    seq: row.seq,
    ts: row.ts,
    type: row.type as EntryType,
    data: JSON.parse(row.data) as StoredMessage | CompactionData,
  };
}

export function createSession(db: Db, input: CreateSessionInput): Session {
  const id = input.id ?? newId("s");
  const createdAt = input.createdAt ?? nowMs();
  const session: Session = {
    id,
    kind: input.kind ?? "chat",
    parentSessionId: input.parentSessionId ?? null,
    source: input.source,
    createdAt,
    model: input.model ?? null,
    provider: input.provider ?? null,
    title: input.title ?? null,
  };
  db.query(
    "INSERT INTO sessions (id, kind, parent_session_id, source, created_at, model, provider, title) VALUES (?,?,?,?,?,?,?,?)",
  ).run(
    session.id,
    session.kind,
    session.parentSessionId,
    session.source,
    session.createdAt,
    session.model,
    session.provider,
    session.title,
  );
  return session;
}

export function getSession(db: Db, id: string): Session | undefined {
  const row = db.query("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow | null;
  return row === null ? undefined : rowToSession(row);
}

export function titleFromText(text: string): string | null {
  const line = text.split("\n").find((part) => part.trim() !== "");
  if (line === undefined) return null;
  return line.trim().slice(0, 80);
}

export function appendEntry(
  db: Db,
  sessionId: string,
  type: EntryType,
  data: StoredMessage | CompactionData,
): SessionEntry {
  const entryId = newId("e");
  const ts = type === "message" ? (data as StoredMessage).ts : nowMs();
  let created: SessionEntry | undefined;
  const insert = db.transaction(() => {
    const last = db
      .query("SELECT id, seq FROM entries WHERE session_id = ? ORDER BY seq DESC LIMIT 1")
      .get(sessionId) as { id: string; seq: number } | null;
    const seq = (last?.seq ?? 0) + 1;
    const parentId = last?.id ?? null;
    db.query("INSERT INTO entries (id, session_id, parent_id, seq, type, ts, data) VALUES (?,?,?,?,?,?,?)").run(
      entryId,
      sessionId,
      parentId,
      seq,
      type,
      ts,
      JSON.stringify(data),
    );
    if (type === "message") {
      const message = data as StoredMessage;
      if ((message.role === "user" || message.role === "assistant") && message.text.trim() !== "") {
        db.query("INSERT INTO message_search (text, session_id, entry_id, ts) VALUES (?,?,?,?)").run(
          message.text,
          sessionId,
          entryId,
          ts,
        );
      }
      if (message.role === "user") {
        const title = titleFromText(message.text);
        if (title !== null) {
          db.query("UPDATE sessions SET title = ? WHERE id = ? AND (title IS NULL OR title = '')").run(
            title,
            sessionId,
          );
        }
      }
    }
    created = { id: entryId, sessionId, parentId, seq, ts, type, data };
  });
  insert();
  return created as SessionEntry;
}

export function appendMessage(db: Db, sessionId: string, message: StoredMessage): SessionEntry {
  return appendEntry(db, sessionId, "message", message);
}

export function appendCompaction(db: Db, sessionId: string, data: CompactionData): SessionEntry {
  return appendEntry(db, sessionId, "compaction", data);
}

export function loadEntries(db: Db, sessionId: string): SessionEntry[] {
  const rows = db.query("SELECT * FROM entries WHERE session_id = ? ORDER BY seq ASC").all(sessionId) as EntryRow[];
  return rows.map(rowToEntry);
}

export interface ActiveBranch {
  /** Message entries the model sees, in order. */
  entries: SessionEntry[];
  /** Latest compaction entry in the branch, when present. */
  compaction: { entry: SessionEntry; data: CompactionData } | null;
}

export function getActiveBranch(db: Db, sessionId: string): ActiveBranch {
  const all = loadEntries(db, sessionId);
  if (all.length === 0) return { entries: [], compaction: null };

  const byId = new Map(all.map((entry) => [entry.id, entry]));
  const chain: SessionEntry[] = [];
  let cursor: SessionEntry | undefined = all[all.length - 1];
  while (cursor !== undefined) {
    chain.push(cursor);
    cursor = cursor.parentId === null ? undefined : byId.get(cursor.parentId);
  }
  chain.reverse();

  let compactionIndex = -1;
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    if (chain[i]?.type === "compaction") {
      compactionIndex = i;
      break;
    }
  }
  if (compactionIndex === -1) {
    return { entries: chain.filter((entry) => entry.type === "message"), compaction: null };
  }

  const compactionEntry = chain[compactionIndex] as SessionEntry;
  const data = compactionEntry.data as CompactionData;
  const keptIndex = chain.findIndex((entry) => entry.id === data.firstKeptEntryId);
  const tail = keptIndex >= 0 ? chain.slice(keptIndex) : chain.slice(compactionIndex + 1);
  return {
    entries: tail.filter((entry) => entry.type === "message"),
    compaction: { entry: compactionEntry, data },
  };
}

// ----------------------------------------------------------------- bindings

export function getBinding(db: Db, key: string): string | undefined {
  const row = db.query("SELECT session_id FROM bindings WHERE key = ?").get(key) as { session_id: string } | null;
  return row?.session_id;
}

export function setBinding(db: Db, key: string, sessionId: string): void {
  db.query(
    "INSERT INTO bindings (key, session_id, updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET session_id = excluded.session_id, updated_at = excluded.updated_at",
  ).run(key, sessionId, nowMs());
}

export function deleteBinding(db: Db, key: string): void {
  db.query("DELETE FROM bindings WHERE key = ?").run(key);
}

/** Set a session title (trimmed, max 120 chars). */
export function setSessionTitle(db: Db, sessionId: string, title: string): void {
  db.query("UPDATE sessions SET title = ? WHERE id = ?").run(title.trim().slice(0, 120), sessionId);
}

export interface SessionSummary {
  id: string;
  kind: SessionKind;
  source: SessionSource;
  title: string | null;
  createdAt: number;
  entryCount: number;
  bytes: number;
  lastActivity: number;
  bindings: string[];
}

interface SessionSummaryRow {
  id: string;
  kind: string;
  source: string;
  title: string | null;
  created_at: number;
  entry_count: number;
  bytes: number;
  last_entry_ts: number;
}

/** Sessions for `dirness sessions list`: entry count, data bytes, last activity, bindings. */
export function listSessions(db: Db): SessionSummary[] {
  const rows = db
    .query(
      "SELECT s.id, s.kind, s.source, s.title, s.created_at, " +
        "(SELECT count(*) FROM entries e WHERE e.session_id = s.id) AS entry_count, " +
        "(SELECT COALESCE(sum(length(CAST(e.data AS BLOB))), 0) FROM entries e WHERE e.session_id = s.id) AS bytes, " +
        "(SELECT COALESCE(max(e.ts), 0) FROM entries e WHERE e.session_id = s.id) AS last_entry_ts " +
        "FROM sessions s",
    )
    .all() as SessionSummaryRow[];
  const bindingRows = db.query("SELECT key, session_id FROM bindings").all() as Array<{
    key: string;
    session_id: string;
  }>;
  const bindingsBySession = new Map<string, string[]>();
  for (const row of bindingRows) {
    const list = bindingsBySession.get(row.session_id) ?? [];
    list.push(row.key);
    bindingsBySession.set(row.session_id, list);
  }
  return rows
    .map((row) => ({
      id: row.id,
      kind: row.kind as SessionKind,
      source: row.source as SessionSource,
      title: row.title,
      createdAt: row.created_at,
      entryCount: row.entry_count,
      bytes: row.bytes,
      lastActivity: Math.max(row.last_entry_ts, row.created_at),
      bindings: (bindingsBySession.get(row.id) ?? []).sort(),
    }))
    .sort((a, b) => b.lastActivity - a.lastActivity || (a.id < b.id ? -1 : 1));
}

export interface ResolveBindingDefaults {
  model?: string | null;
  provider?: string | null;
}

/** Resolve a binding to its session, creating a chat session on first use. */
export function resolveBinding(
  db: Db,
  key: string,
  source: SessionSource,
  defaults: ResolveBindingDefaults = {},
): { session: Session; created: boolean } {
  const bound = getBinding(db, key);
  if (bound !== undefined) {
    const existing = getSession(db, bound);
    if (existing !== undefined) return { session: existing, created: false };
  }
  const session = createSession(db, { source, model: defaults.model ?? null, provider: defaults.provider ?? null });
  setBinding(db, key, session.id);
  return { session, created: true };
}

/** Remove a session row, its search rows, entries (cascade), and bindings. Usage rows stay. */
export function deleteSession(db: Db, sessionId: string): boolean {
  if (getSession(db, sessionId) === undefined) return false;
  const remove = db.transaction(() => {
    db.query("DELETE FROM message_search WHERE session_id = ?").run(sessionId);
    db.query("DELETE FROM bindings WHERE session_id = ?").run(sessionId);
    db.query("DELETE FROM sessions WHERE id = ?").run(sessionId);
  });
  remove();
  return true;
}
