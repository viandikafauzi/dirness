import { ensureHomeDirs, resolveDirnessHome, resolvePaths } from "../config/home.ts";
import { loadConfig } from "../config/load.ts";
import { formatTimestamp } from "../platform/clock.ts";
import { joinPath, removePath } from "../platform/fs.ts";
import { openDatabase } from "../platform/sqlite.ts";
import { deleteSession, getSession, listSessions, setSessionTitle } from "../sessions/store.ts";
import type { CliIo } from "./io.ts";

const USAGE = "usage: dirness sessions list | sessions delete <id> | sessions rename <id> <title>";

export async function cmdSessions(argv: string[], io: CliIo = {}): Promise<number> {
  const env = io.env ?? process.env;
  const out = io.out ?? ((line: string) => {
    process.stdout.write(line + "\n");
  });
  const err = io.err ?? ((line: string) => {
    process.stderr.write(line + "\n");
  });
  const [sub, ...rest] = argv;
  if (sub !== "list" && sub !== "delete" && sub !== "rename") {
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
        const rows = listSessions(db);
        if (rows.length === 0) {
          out("no sessions");
          return 0;
        }
        for (const row of rows) {
          const title = row.title !== null && row.title !== "" ? JSON.stringify(row.title) : "\"\"";
          const binding = row.bindings.length > 0 ? row.bindings.join(",") : "-";
          out(
            `id=${row.id} source=${row.source} kind=${row.kind} entries=${row.entryCount} bytes=${row.bytes} last=${formatTimestamp(row.lastActivity, config.agent.timezone)} binding=${binding} title=${title}`,
          );
        }
        return 0;
      }
      if (sub === "delete") {
        const id = rest[0];
        if (id === undefined || id.trim() === "") {
          err("usage: dirness sessions delete <id>");
          return 2;
        }
        if (!deleteSession(db, id)) {
          err(`session not found: ${id}`);
          return 1;
        }
        try {
          await removePath(joinPath(paths.toolOutputDir, id));
        } catch {
          // best effort: the session row is already gone
        }
        out(`deleted session ${id}`);
        return 0;
      }
      const id = rest[0];
      const title = rest.slice(1).join(" ").trim();
      if (id === undefined || title === "") {
        err("usage: dirness sessions rename <id> <title>");
        return 2;
      }
      if (getSession(db, id) === undefined) {
        err(`session not found: ${id}`);
        return 1;
      }
      setSessionTitle(db, id, title);
      out(`renamed ${id}: ${title}`);
      return 0;
    } finally {
      db.close();
    }
  } catch (error) {
    err(`dirness sessions: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
}
