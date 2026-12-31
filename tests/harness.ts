import { loadConfig } from "../src/config/load.ts";
import { ensureHomeDirs, resolvePaths, type HomePaths } from "../src/config/home.ts";
import type { Config } from "../src/config/types.ts";
import { TurnRunner } from "../src/loop/run-turn.ts";
import { createLogger } from "../src/platform/log.ts";
import { openDatabase, type Db } from "../src/platform/sqlite.ts";
import { resolveBinding } from "../src/sessions/store.ts";
import type { ApprovalAsk } from "../src/tools/approvals.ts";
import { FakeProvider } from "./fake-provider.ts";
import { makeTempDir, writeConfig, type TempDir } from "./helpers.ts";

export interface TestHarness {
  tmp: TempDir;
  home: string;
  paths: HomePaths;
  db: Db;
  config: Config;
  provider: FakeProvider;
  runner: TurnRunner;
  cleanup: () => Promise<void>;
}

export interface HarnessOptions {
  configText?: string;
  ask?: ApprovalAsk;
}

export async function makeHarness(options: HarnessOptions = {}): Promise<TestHarness> {
  const tmp = await makeTempDir();
  if (options.configText !== undefined) await writeConfig(tmp.dir, options.configText);
  const loaded = loadConfig({ home: tmp.dir });
  const config = loaded.config;
  const paths = resolvePaths(tmp.dir, config.agent.workspace);
  await ensureHomeDirs(paths);
  const db = openDatabase(paths.dbFile, config.storage);
  const provider = new FakeProvider();
  const logger = createLogger({ level: "error", write: () => undefined });
  const ask: ApprovalAsk = options.ask ?? (async () => "allow_once");
  const runner = new TurnRunner({ db, config, paths, logger, provider, ask });
  return {
    tmp,
    home: tmp.dir,
    paths,
    db,
    config,
    provider,
    runner,
    cleanup: async () => {
      db.close();
      await tmp.cleanup();
    },
  };
}

export function bindCliSession(h: TestHarness, id = "default"): string {
  return resolveBinding(h.db, `cli:${id}`, "cli", {
    model: h.config.agent.model,
    provider: h.config.agent.provider,
  }).session.id;
}
