import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { loadConfig } from "../src/config/load.ts";
import { openDatabase, SCHEMA_VERSION, SqliteError } from "../src/platform/sqlite.ts";
import { makeTempDir, writeConfig } from "./helpers.ts";

function pragmaValue(db: ReturnType<typeof openDatabase>, name: string): unknown {
  const row = db.query(`PRAGMA ${name}`).get() as Record<string, unknown> | null;
  return row === null ? null : Object.values(row)[0];
}

describe("openDatabase", () => {
  test("sets WAL pragmas and creates every v1 table", async () => {
    const tmp = await makeTempDir();
    try {
      const db = openDatabase(path.join(tmp.dir, "state", "dirness.db"), {
        synchronous: "normal",
        wal_autocheckpoint_pages: 512,
      });
      try {
        expect(pragmaValue(db, "journal_mode")).toBe("wal");
        expect(pragmaValue(db, "synchronous")).toBe(1);
        expect(pragmaValue(db, "foreign_keys")).toBe(1);
        expect(pragmaValue(db, "busy_timeout")).toBe(5000);
        expect(pragmaValue(db, "wal_autocheckpoint")).toBe(512);
        expect(pragmaValue(db, "user_version")).toBe(SCHEMA_VERSION);

        const tables = (
          db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]
        ).map((row) => row.name);
        for (const expected of [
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
        ]) {
          expect(tables).toContain(expected);
        }
      } finally {
        db.close();
      }
    } finally {
      await tmp.cleanup();
    }
  });

  test("storage overrides change synchronous and wal_autocheckpoint", async () => {
    const tmp = await makeTempDir();
    try {
      const db = openDatabase(path.join(tmp.dir, "dirness.db"), {
        synchronous: "full",
        wal_autocheckpoint_pages: 64,
      });
      try {
        expect(pragmaValue(db, "synchronous")).toBe(2);
        expect(pragmaValue(db, "wal_autocheckpoint")).toBe(64);
      } finally {
        db.close();
      }
    } finally {
      await tmp.cleanup();
    }
  });

  test("a config file override changes the checkpoint and synchronous values", async () => {
    const tmp = await makeTempDir();
    try {
      await writeConfig(tmp.dir, '[storage]\nsynchronous = "full"\nwal_autocheckpoint_pages = 64\n');
      const { config } = loadConfig({ home: tmp.dir });
      const db = openDatabase(path.join(tmp.dir, "dirness.db"), config.storage);
      try {
        expect(pragmaValue(db, "synchronous")).toBe(2);
        expect(pragmaValue(db, "wal_autocheckpoint")).toBe(64);
      } finally {
        db.close();
      }
    } finally {
      await tmp.cleanup();
    }
  });

  test("foreign keys cascade entries when a session is deleted", async () => {
    const tmp = await makeTempDir();
    try {
      const db = openDatabase(path.join(tmp.dir, "dirness.db"), {
        synchronous: "normal",
        wal_autocheckpoint_pages: 512,
      });
      try {
        db.query("INSERT INTO sessions (id, kind, source, created_at) VALUES (?,?,?,?)").run("s1", "chat", "cli", 1);
        db.query("INSERT INTO entries (id, session_id, seq, type, ts, data) VALUES (?,?,?,?,?,?)").run(
          "e1",
          "s1",
          1,
          "message",
          1,
          "{}",
        );
        db.query("DELETE FROM sessions WHERE id = ?").run("s1");
        const count = db.query("SELECT count(*) AS n FROM entries WHERE session_id = ?").get("s1") as { n: number };
        expect(count.n).toBe(0);
      } finally {
        db.close();
      }
    } finally {
      await tmp.cleanup();
    }
  });

  test("reopening keeps data and refuses a newer schema", async () => {
    const tmp = await makeTempDir();
    try {
      const file = path.join(tmp.dir, "dirness.db");
      const first = openDatabase(file, { synchronous: "normal", wal_autocheckpoint_pages: 512 });
      first.query("INSERT INTO meta (key, value) VALUES (?,?)").run("k", "v");
      first.close();

      const second = openDatabase(file, { synchronous: "normal", wal_autocheckpoint_pages: 512 });
      const row = second.query("SELECT value FROM meta WHERE key = ?").get("k") as { value: string };
      expect(row.value).toBe("v");
      second.exec("PRAGMA user_version = 99");
      second.close();

      expect(() => openDatabase(file, { synchronous: "normal", wal_autocheckpoint_pages: 512 })).toThrow(
        SqliteError,
      );
    } finally {
      await tmp.cleanup();
    }
  });
});
