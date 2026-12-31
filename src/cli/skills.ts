import { resolveDirnessHome, resolvePaths } from "../config/home.ts";
import { loadConfig } from "../config/load.ts";
import { formatTimestamp } from "../platform/clock.ts";
import { statSyncOrNull } from "../platform/fs.ts";
import { createLogger } from "../platform/log.ts";
import { openDatabase } from "../platform/sqlite.ts";
import { SkillLibrary } from "../skills/store.ts";
import type { CliIo } from "./io.ts";

interface UsageRow {
  name: string;
  use_count: number;
  patch_count: number;
  last_used_at: number | null;
}

export async function cmdSkills(argv: string[], io: CliIo = {}): Promise<number> {
  const env = io.env ?? process.env;
  const out = io.out ?? ((line: string) => {
    process.stdout.write(line + "\n");
  });
  const err = io.err ?? ((line: string) => {
    process.stderr.write(line + "\n");
  });
  const [sub, ...rest] = argv;
  if (sub !== "list" && sub !== "show") {
    err("usage: dirness skills list | dirness skills show <name>");
    return 2;
  }

  const home = resolveDirnessHome(env);
  const loaded = loadConfig({ home, env });
  const config = loaded.config;
  const paths = resolvePaths(home, config.agent.workspace, config.extensions.dir);
  const logger = createLogger({ level: "error", write: () => undefined });
  const library = new SkillLibrary({
    skillsDir: paths.skillsDir,
    maxDescriptionChars: config.skills.description_max_chars,
    logger,
  });

  if (sub === "list") {
    const skills = library.list();
    if (skills.length === 0) {
      out("no skills");
      return 0;
    }
    const usage = new Map<string, UsageRow>();
    if (statSyncOrNull(paths.dbFile) !== null) {
      const db = openDatabase(paths.dbFile, config.storage);
      try {
        const rows = db
          .query("SELECT name, use_count, patch_count, last_used_at FROM skill_usage")
          .all() as UsageRow[];
        for (const row of rows) usage.set(row.name, row);
      } finally {
        db.close();
      }
    }
    for (const skill of skills) {
      const row = usage.get(skill.name);
      const parts = [`uses=${row?.use_count ?? 0}`, `patches=${row?.patch_count ?? 0}`];
      if (row?.last_used_at !== null && row?.last_used_at !== undefined) {
        parts.push(`last=${formatTimestamp(row.last_used_at, config.agent.timezone)}`);
      }
      out(`- ${skill.name}: ${skill.description} (${parts.join(", ")})`);
    }
    return 0;
  }

  const name = rest[0];
  if (name === undefined || name.trim() === "") {
    err("usage: dirness skills show <name>");
    return 2;
  }
  const doc = await library.read(name);
  if (doc === undefined) {
    err(`skill not found: ${name}`);
    return 1;
  }
  out(doc.raw.replace(/\n+$/, ""));
  return 0;
}
