import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirnamePath } from "./fs.ts";
import initSql from "./sqlite/migrations/001_init.sql" with { type: "text" };

export type Db = Database;

export class SqliteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SqliteError";
  }
}

export const SCHEMA_VERSION = 1;

interface Migration {
  version: number;
  sql: string;
}

const MIGRATIONS: Migration[] = [{ version: 1, sql: initSql }];

export interface SqliteOpenOptions {
  synchronous: "normal" | "full";
  wal_autocheckpoint_pages: number;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function openDatabase(file: string, options: SqliteOpenOptions): Db {
  mkdirSync(dirnamePath(file), { recursive: true, mode: 0o700 });
  let db: Database;
  try {
    db = new Database(file, { create: true });
  } catch (error) {
    throw new SqliteError(`cannot open ${file}: ${messageOf(error)}`);
  }
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec(`PRAGMA synchronous = ${options.synchronous === "full" ? "FULL" : "NORMAL"}`);
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA foreign_keys = ON");
    db.exec(`PRAGMA wal_autocheckpoint = ${Math.max(1, Math.floor(options.wal_autocheckpoint_pages))}`);
    migrate(db);
    return db;
  } catch (error) {
    try {
      db.close();
    } catch {
      // ignore close failure
    }
    if (error instanceof SqliteError) throw error;
    throw new SqliteError(`cannot open ${file}: ${messageOf(error)}`);
  }
}

function migrate(db: Db): void {
  const row = db.query("PRAGMA user_version").get() as { user_version: number } | null;
  let current = row?.user_version ?? 0;
  if (current > SCHEMA_VERSION) {
    throw new SqliteError(
      `database schema version ${current} is newer than this binary supports (${SCHEMA_VERSION})`,
    );
  }
  for (const migration of MIGRATIONS) {
    if (migration.version <= current) continue;
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(migration.sql);
      db.exec(`PRAGMA user_version = ${migration.version}`);
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw new SqliteError(`migration ${migration.version} failed: ${messageOf(error)}`);
    }
    current = migration.version;
  }
}

export function closeDatabase(db: Db): void {
  db.close();
}

export interface DatabaseInspection {
  schemaVersion: number;
  integrity: string;
  foreignKeyViolations: number;
  counts: Record<string, number>;
  jobs: { total: number; enabled: number };
}

const COUNTED_TABLES = [
  "meta",
  "sessions",
  "entries",
  "message_search",
  "bindings",
  "skill_usage",
  "cron_jobs",
  "approvals",
  "grants",
  "usage",
];

/** Read-only checks for `dirness doctor`. Throws if the file cannot be opened. */
export function inspectDatabase(file: string): DatabaseInspection {
  const db = new Database(file, { readonly: true });
  try {
    const integrityRow = db.query("PRAGMA integrity_check").get() as { integrity_check?: string } | null;
    const versionRow = db.query("PRAGMA user_version").get() as { user_version?: number } | null;
    const violations = db.query("PRAGMA foreign_key_check").all();
    const counts: Record<string, number> = {};
    for (const table of COUNTED_TABLES) {
      try {
        const row = db.query(`SELECT count(*) AS n FROM ${table}`).get() as { n: number };
        counts[table] = row.n;
      } catch {
        counts[table] = 0;
      }
    }
    let jobs = { total: 0, enabled: 0 };
    try {
      const row = db
        .query("SELECT count(*) AS total, COALESCE(sum(CASE WHEN enabled = 1 THEN 1 ELSE 0 END), 0) AS enabled FROM cron_jobs")
        .get() as { total: number; enabled: number };
      jobs = { total: row.total, enabled: row.enabled };
    } catch {
      jobs = { total: 0, enabled: 0 };
    }
    return {
      schemaVersion: versionRow?.user_version ?? 0,
      integrity: integrityRow?.integrity_check ?? "unknown",
      foreignKeyViolations: violations.length,
      counts,
      jobs,
    };
  } finally {
    db.close();
  }
}
