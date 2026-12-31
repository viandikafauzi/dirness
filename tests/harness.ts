import { loadConfig } from "../src/config/load.ts";
import { ensureHomeDirs, resolvePaths, type HomePaths } from "../src/config/home.ts";
import type { Config } from "../src/config/types.ts";
import { TurnRunner, type TurnRunnerOptions } from "../src/loop/run-turn.ts";
import { createLogger, type Logger } from "../src/platform/log.ts";
import type { ModelLimits } from "../src/providers/model-limits.ts";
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
  logger: Logger;
  logs: string[];
  ask: ApprovalAsk;
  runner: TurnRunner;
  modelLimits: ModelLimits;
  cleanup: () => Promise<void>;
}

export interface HarnessOptions {
  configText?: string;
  ask?: ApprovalAsk;
  secretValues?: string[];
  modelLimits?: ModelLimits;
}

export const DEFAULT_MODEL_LIMITS: ModelLimits = { contextWindow: 128000, maxOutputTokens: 4096 };

export async function makeHarness(options: HarnessOptions = {}): Promise<TestHarness> {
  const tmp = await makeTempDir();
  if (options.configText !== undefined) await writeConfig(tmp.dir, options.configText);
  const loaded = loadConfig({ home: tmp.dir });
  const config = loaded.config;
  const paths = resolvePaths(tmp.dir, config.agent.workspace, config.extensions.dir);
  await ensureHomeDirs(paths);
  const db = openDatabase(paths.dbFile, config.storage);
  const provider = new FakeProvider();
  const logs: string[] = [];
  const logger = createLogger({
    level: "debug",
    write: (line) => {
      logs.push(line);
    },
  });
  const ask: ApprovalAsk = options.ask ?? (async () => "allow_once");
  const modelLimits = options.modelLimits ?? DEFAULT_MODEL_LIMITS;
  const runner = new TurnRunner({
    db,
    config,
    paths,
    logger,
    provider,
    ask,
    modelLimits,
    secretValues: options.secretValues,
  });
  return {
    tmp,
    home: tmp.dir,
    paths,
    db,
    config,
    provider,
    logger,
    logs,
    ask,
    runner,
    modelLimits,
    cleanup: async () => {
      db.close();
      await tmp.cleanup();
    },
  };
}

/** A second TurnRunner on the same state, as if the process had restarted. */
export function newRunner(h: TestHarness, overrides: Partial<TurnRunnerOptions> = {}): TurnRunner {
  return new TurnRunner({
    db: h.db,
    config: h.config,
    paths: h.paths,
    logger: h.logger,
    provider: h.provider,
    ask: h.ask,
    modelLimits: h.modelLimits,
    ...overrides,
  });
}

export function bindCliSession(h: TestHarness, id = "default"): string {
  return resolveBinding(h.db, `cli:${id}`, "cli", {
    model: h.config.agent.model,
    provider: h.config.agent.provider,
  }).session.id;
}
