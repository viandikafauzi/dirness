import { resolveDirnessHome, resolvePaths, ensureHomeDirs } from "./config/home.ts";
import { loadConfig } from "./config/load.ts";
import { loadSecrets, SecretsError } from "./config/secrets.ts";
import type { Config } from "./config/types.ts";
import { runCronJob, type CronJobDeps } from "./cron/jobs.ts";
import { Scheduler, type SchedulerTimerApi } from "./cron/scheduler.ts";
import { countEnabledJobs } from "./cron/store.ts";
import { loadExtensions, type ExtensionHost } from "./extensions/loader.ts";
import { GatewayRouter } from "./gateways/router.ts";
import { TelegramGateway } from "./gateways/telegram.ts";
import { TurnService } from "./gateways/turn-service.ts";
import { WebGateway } from "./gateways/web.ts";
import { TurnRunner } from "./loop/run-turn.ts";
import type { TurnResult } from "./loop/run-turn.ts";
import { createLogger, type Logger } from "./platform/log.ts";
import { nowMs } from "./platform/clock.ts";
import { closeDatabase, openDatabase, type Db } from "./platform/sqlite.ts";
import { createProviderForAgent, ProviderError } from "./providers/registry.ts";
import { listAgentModels, type ProviderModelList } from "./providers/network.ts";
import { resolveListedModelLimits, type ModelLimits } from "./providers/model-limits.ts";
import type { Provider } from "./providers/types.ts";
import { expirePendingApprovals } from "./tools/approvals.ts";
import type { ApprovalAsk } from "./tools/approvals.ts";
import { VERSION } from "./version.ts";

export interface StartServeOptions {
  env?: NodeJS.ProcessEnv;
  out?: (line: string) => void;
  /** Test overrides. */
  telegramBaseUrl?: string;
  fetchImpl?: typeof fetch;
  schedulerNow?: () => number;
  schedulerTimers?: SchedulerTimerApi;
  provider?: Provider;
  webPort?: number;
  webPortOverride?: boolean;
  /** Provider-reported limits for the active model; tests inject directly. */
  modelLimits?: ModelLimits;
  /** Model listing override for tests. */
  listModels?: () => Promise<ProviderModelList>;
  /** Auto-approve every gated tool call across gateways and cron (`--yolo`). */
  yolo?: boolean;
  /** Called after Telegram /restart has replied; the CLI serve loop restarts. */
  onRestartRequested?: () => void;
}

export interface ServeHandle {
  config: Config;
  db: Db;
  logger: Logger;
  runner: TurnRunner;
  service: TurnService;
  scheduler: Scheduler;
  extensions: ExtensionHost;
  telegram: TelegramGateway | null;
  web: WebGateway | null;
  router: GatewayRouter;
  port: number | null;
  readyLine: string;
  stop: () => Promise<void>;
}

function requireSecret(store: { has(name: string): boolean }, name: string, by: string): void {
  if (name === "" || !store.has(name)) {
    throw new SecretsError(`missing secret "${name}" for ${by}`);
  }
}

/** Boot the always-on process (SPEC 15): config through signal handlers. */
export async function startServe(options: StartServeOptions = {}): Promise<ServeHandle> {
  const env = options.env ?? process.env;
  const out = options.out ?? ((line: string) => {
    process.stdout.write(line + "\n");
  });

  const home = resolveDirnessHome(env);
  const loaded = loadConfig({ home, env });
  const config = loaded.config;
  const { store } = loadSecrets(home, env);
  if (config.telegram.enabled) requireSecret(store, config.telegram.token, "telegram.token");
  if (config.web.enabled) requireSecret(store, config.web.token, "web.token");

  const paths = resolvePaths(home, config.agent.workspace, config.extensions.dir);
  await ensureHomeDirs(paths);
  const db = openDatabase(paths.dbFile, config.storage);
  expirePendingApprovals(db);

  const redact: string[] = [];
  for (const providerConfig of Object.values(config.providers)) {
    if (providerConfig.api_key !== "") {
      const value = store.get(providerConfig.api_key);
      if (value !== undefined && value.length >= 8) redact.push(value);
    }
  }
  for (const name of [config.telegram.token, config.web.token]) {
    if (name !== "") {
      const value = store.get(name);
      if (value !== undefined && value.length >= 8) redact.push(value);
    }
  }
  const logger = createLogger({ level: config.log.level, redact });
  const secretValues = store.valuesForScan([
    ...Object.values(config.providers).map((provider) => provider.api_key),
    config.telegram.token,
    config.web.token,
  ]);

  const extensions = await loadExtensions({
    dir: paths.extensionsDir,
    enabled: config.extensions.enabled,
    settings: config.extensions.settings,
    logger,
  });

  const provider = options.provider ?? createProviderForAgent(config, store);
  let reviewProvider: Provider;
  if (config.review.provider !== "" && config.review.provider !== config.agent.provider) {
    try {
      const { createProviderForProfile } = await import("./providers/registry.ts");
      reviewProvider = createProviderForProfile(config, store, config.review.provider);
    } catch (error) {
      logger.warn("review_provider_fallback", {
        provider: config.review.provider,
        error: error instanceof Error ? error.message : String(error),
      });
      reviewProvider = provider;
    }
  } else {
    reviewProvider = provider;
  }

  const listModels = options.listModels ?? (() => listAgentModels(config, store));
  let modelLimits = options.modelLimits;
  if (modelLimits === undefined) {
    modelLimits = resolveListedModelLimits(config.agent.provider, config.agent.model, await listModels());
  }

  const router = new GatewayRouter(logger);
  let schedulerRef: Scheduler | null = null;
  const runner = new TurnRunner({
    db,
    config,
    paths,
    logger,
    provider,
    ask: router.ask,
    reviewProvider,
    secretValues,
    extensions,
    modelLimits,
    ...(options.yolo === true ? { yolo: true } : {}),
    onJobsChanged: () => schedulerRef?.arm(),
  });
  const service = new TurnService({ runner, db, config, logger });

  const deliver = async (chatKey: string, text: string): Promise<void> => {
    await router.deliver(chatKey, text);
  };

  const runPromptTurn = async (input: { sessionId: string; text: string; chatKey?: string }): Promise<TurnResult> => {
    const jobId = input.sessionId.startsWith("cron_") ? input.sessionId.slice("cron_".length) : input.sessionId;
    return service.submit({
      bindingKey: `cron:${jobId}`,
      sessionId: input.sessionId,
      source: "cron",
      text: input.text,
      chatKey: input.chatKey === undefined ? null : input.chatKey,
    });
  };

  const cronDeps: CronJobDeps = {
    db,
    config,
    paths,
    logger,
    clock: nowMs,
    runPromptTurn,
    deliver,
    afterDeliver: (sessionId) => {
      void runner
        .reviewIfDue(sessionId, new AbortController().signal)
        .catch((error) => logger.warn("review_failed", { error: error instanceof Error ? error.message : String(error) }));
    },
  };

  const scheduler = new Scheduler({
    db,
    config,
    logger,
    now: options.schedulerNow ?? (() => nowMs()),
    runJob: (job) => runCronJob(job, cronDeps),
    ...(options.schedulerTimers === undefined ? {} : { timers: options.schedulerTimers }),
  });
  schedulerRef = scheduler;
  scheduler.start();

  let telegram: TelegramGateway | null = null;
  if (config.telegram.enabled) {
    const token = store.get(config.telegram.token) ?? "";
    telegram = new TelegramGateway({
      token,
      allowUsers: config.telegram.allow_users,
      baseUrl: options.telegramBaseUrl ?? "https://api.telegram.org",
      db,
      config,
      logger,
      service,
      runner,
      configFile: paths.configFile,
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      ...(options.onRestartRequested === undefined ? {} : { onRestartRequested: options.onRestartRequested }),
      listModels,
    });
    router.registerTelegram({
      approval: (request, signal) => telegram!.handleApproval(request, signal),
      deliver: (chatKey, text) => telegram!.deliverToChat(chatKey, text),
    });
    telegram.start();
  }

  let web: WebGateway | null = null;
  if (config.web.enabled) {
    const webToken = store.get(config.web.token) ?? "";
    web = new WebGateway({
      token: webToken,
      db,
      config,
      logger,
      service,
      runner,
      paths,
      ...(options.webPort === undefined ? {} : { port: options.webPort }),
      yoloEnabled: () => runner.yoloEnabled(),
    });
    await web.start();
    router.registerWeb({
      approval: (request, signal) => web!.handleApproval(request, signal),
      deliver: (chatKey, text) => web!.deliverToChat(chatKey, text),
    });
  }

  const port: number | null = web === null ? null : web.port;
  const readyLine = `dirness ${VERSION} ready port=${port === null ? "-" : port} telegram=${config.telegram.enabled ? "on" : "off"} web=${config.web.enabled ? "on" : "off"} skills=${runner.skills.list().length} extensions=${extensions.loaded.length} jobs=${countEnabledJobs(db)}`;
  out(readyLine);

  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    scheduler.stop();
    if (telegram !== null) await telegram.stop();
    web?.stop();
    await service.shutdown();
    logger.info("serve_stopped");
    closeDatabase(db);
  };

  return {
    config,
    db,
    logger,
    runner,
    service,
    scheduler,
    extensions,
    telegram,
    web,
    router,
    port,
    readyLine,
    stop,
  };
}

export { ProviderError };
