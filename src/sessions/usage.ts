import type { Db } from "../platform/sqlite.ts";

export interface UsageRecord {
  sessionId: string;
  turnId: string;
  provider: string;
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  createdAt: number;
}

/** Insert usage rows without opening a transaction; callers may batch writes. */
export function insertUsageRows(db: Db, rows: readonly UsageRecord[]): void {
  if (rows.length === 0) return;
  const insert = db.query(
    "INSERT INTO usage (session_id, turn_id, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, created_at) VALUES (?,?,?,?,?,?,?,?,?)",
  );
  for (const row of rows) {
    insert.run(
      row.sessionId,
      row.turnId,
      row.provider,
      row.model,
      row.inputTokens ?? 0,
      row.outputTokens ?? 0,
      row.cacheReadTokens ?? 0,
      row.cacheWriteTokens ?? 0,
      row.createdAt,
    );
  }
}

/** Insert one usage row per provider call in a single transaction. */
export function recordUsageRows(db: Db, rows: UsageRecord[]): void {
  if (rows.length === 0) return;
  const write = db.transaction(() => {
    insertUsageRows(db, rows);
  });
  write();
}
