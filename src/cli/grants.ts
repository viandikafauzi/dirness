import { ensureHomeDirs, resolveDirnessHome, resolvePaths } from "../config/home.ts";
import { loadConfig } from "../config/load.ts";
import { formatTimestamp } from "../platform/clock.ts";
import { openDatabase } from "../platform/sqlite.ts";
import type { CliIo } from "./io.ts";

const USAGE = "usage: dirness grants list | grants revoke <key|all>";

interface GrantRow {
  key: string;
  tool: string;
  payload: string;
  created_at: number;
}

export async function cmdGrants(argv: string[], io: CliIo = {}): Promise<number> {
  const env = io.env ?? process.env;
  const out = io.out ?? ((line: string) => {
    process.stdout.write(line + "\n");
  });
  const err = io.err ?? ((line: string) => {
    process.stderr.write(line + "\n");
  });
  const [sub, ...rest] = argv;
  if (sub !== "list" && sub !== "revoke") {
    err(USAGE);
    return 2;
  }
  try {
    const home = resolveDirnessHome(env);
    const loaded = loadConfig({ home, env });
    const config = loaded.config;
    const paths = resolvePaths(home, config.agent.workspace, config.extensions.dir);
    await ensureHomeDirs(paths);
    const db = openDatabase(paths.dbFile, config.storage);
    try {
      if (sub === "list") {
        const rows = db
          .query("SELECT key, tool, payload, created_at FROM grants ORDER BY created_at ASC")
          .all() as GrantRow[];
        if (rows.length === 0) {
          out("no grants");
          return 0;
        }
        for (const row of rows) {
          out(
            `key=${row.key} tool=${row.tool} payload=${JSON.stringify(row.payload)} created=${formatTimestamp(row.created_at, config.agent.timezone)}`,
          );
        }
        return 0;
      }
      const target = rest[0];
      if (target === undefined || target.trim() === "") {
        err("usage: dirness grants revoke <key|all>");
        return 2;
      }
      if (target === "all") {
        const result = db.query("DELETE FROM grants").run();
        out(`revoked ${result.changes} grant(s)`);
        return 0;
      }
      const result = db.query("DELETE FROM grants WHERE key = ?").run(target);
      if (result.changes === 0) {
        err(`no grant with key: ${target}`);
        return 1;
      }
      out(`revoked ${target}`);
      return 0;
    } finally {
      db.close();
    }
  } catch (error) {
    err(`dirness grants: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}
