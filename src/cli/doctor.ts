import { resolveDirnessHome, resolvePaths } from "../config/home.ts";
import { loadConfig } from "../config/load.ts";
import { loadSecrets, type SecretStore } from "../config/secrets.ts";
import type { Config } from "../config/types.ts";
import { loadExtensions } from "../extensions/loader.ts";
import { statSyncOrNull } from "../platform/fs.ts";
import { createLogger } from "../platform/log.ts";
import { bunVersion, runtimeArch } from "../platform/runtime.ts";
import { inspectDatabase } from "../platform/sqlite.ts";
import { checkProviderReachability, checkTelegramToken } from "../providers/network.ts";
import { SkillLibrary } from "../skills/store.ts";
import { VERSION } from "../version.ts";

export interface DoctorOptions {
  env?: NodeJS.ProcessEnv;
  network?: boolean;
  out?: (line: string) => void;
  /** Test overrides for network checks. */
  fetchImpl?: typeof fetch;
  telegramBaseUrl?: string;
  networkTimeoutMs?: number;
}

export async function runDoctor(options: DoctorOptions = {}): Promise<number> {
  const env = options.env ?? process.env;
  const out = options.out ?? ((line: string) => {
    process.stdout.write(line + "\n");
  });
  let failures = 0;
  const ok = (message: string): void => out(`ok ${message}`);
  const fail = (message: string): void => {
    failures += 1;
    out(`fail ${message}`);
  };
  const warn = (message: string): void => out(`warn ${message}`);

  ok(`version ${VERSION}`);
  ok(`arch ${runtimeArch()}`);
  ok(`bun ${bunVersion()}`);

  const home = resolveDirnessHome(env);

  let config: Config | undefined;
  try {
    const loaded = loadConfig({ home, env });
    config = loaded.config;
    ok(`config ${loaded.exists ? loaded.file : `${loaded.file} (missing; defaults)`}`);
  } catch (error) {
    fail(`config ${error instanceof Error ? error.message : String(error)}`);
  }

  let secrets: SecretStore | undefined;
  try {
    const loaded = loadSecrets(home, env);
    secrets = loaded.store;
    const names = secrets.names();
    ok(`secrets ${loaded.exists ? loaded.file : "(none)"}${names.length > 0 ? ` names=${names.join(",")}` : ""}`);
  } catch (error) {
    fail(`secrets ${error instanceof Error ? error.message : String(error)}`);
  }

  if (config !== undefined && secrets !== undefined) {
    const refs: { name: string; by: string }[] = [];
    for (const provider of Object.values(config.providers)) {
      if (provider.api_key !== "") {
        refs.push({ name: provider.api_key, by: `providers.${provider.name}.api_key` });
      }
    }
    if (config.telegram.enabled) refs.push({ name: config.telegram.token, by: "telegram.token" });
    if (config.web.enabled) refs.push({ name: config.web.token, by: "web.token" });

    for (const ref of refs) {
      if (ref.name === "") {
        fail(`secret has no name (referenced by ${ref.by})`);
      } else if (secrets.has(ref.name)) {
        ok(`secret ${ref.name} present (${ref.by})`);
      } else {
        fail(`secret ${ref.name} missing (${ref.by})`);
      }
    }
  }

  const paths = resolvePaths(home, config?.agent.workspace ?? "", config?.extensions.dir ?? "");
  const dirs: Array<[string, string]> = [
    ["home", paths.home],
    ["skills", paths.skillsDir],
    ["memory", paths.memoryDir],
    ["extensions", paths.extensionsDir],
    ["tool-output", paths.toolOutputDir],
    ["workspace", paths.workspaceDir],
  ];
  for (const [label, dir] of dirs) {
    const stat = statSyncOrNull(dir);
    if (stat !== null && stat.isDirectory()) ok(`dir ${label} ${dir}`);
    else warn(`dir ${label} ${dir} missing (dirness serve creates it)`);
  }

  try {
    const library = new SkillLibrary({
      skillsDir: paths.skillsDir,
      maxDescriptionChars: config?.skills.description_max_chars ?? 60,
      logger: createLogger({ level: "error", write: () => undefined }),
    });
    ok(`skills ${library.list().length}`);
  } catch (error) {
    fail(`skills ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    const host = await loadExtensions({
      dir: paths.extensionsDir,
      enabled: config?.extensions.enabled ?? true,
      settings: config?.extensions.settings ?? {},
      logger: createLogger({ level: "error", write: () => undefined }),
    });
    for (const failure of host.failures) warn(`extension ${failure.name} failed: ${failure.error}`);
    ok(`extensions ${host.loaded.length} loaded`);
  } catch (error) {
    fail(`extensions ${error instanceof Error ? error.message : String(error)}`);
  }

  if (options.network) {
    if (config === undefined || secrets === undefined) {
      fail("network checks skipped: config or secrets invalid");
    } else {
      const profile = config.providers[config.agent.provider];
      if (profile === undefined) {
        fail(`network provider ${config.agent.provider} not configured`);
      } else if (profile.api_key !== "" && (secrets.get(profile.api_key) ?? "") === "") {
        warn(`network provider ${profile.name} skipped: secret ${profile.api_key} missing`);
      } else {
        const apiKey = profile.api_key === "" ? "" : (secrets.get(profile.api_key) ?? "");
        const result = await checkProviderReachability(profile, apiKey, {
          ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
          ...(options.networkTimeoutMs === undefined ? {} : { timeoutMs: options.networkTimeoutMs }),
        });
        if (result.ok) ok(`network provider ${profile.name} reachable (HTTP ${result.status ?? 0})`);
        else fail(`network provider ${profile.name} ${result.error ?? "unreachable"}`);
      }
      if (config.telegram.enabled) {
        const token = secrets.get(config.telegram.token);
        if (token === undefined || token === "") {
          warn(`network telegram skipped: secret ${config.telegram.token} missing`);
        } else {
          const result = await checkTelegramToken(token, {
            ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
            ...(options.telegramBaseUrl === undefined ? {} : { baseUrl: options.telegramBaseUrl }),
            ...(options.networkTimeoutMs === undefined ? {} : { timeoutMs: options.networkTimeoutMs }),
          });
          if (result.ok) {
            ok(`network telegram token valid${result.username === undefined ? "" : ` (@${result.username})`}`);
          } else {
            fail(`network telegram ${result.error ?? "invalid token"}`);
          }
        }
      }
    }
  }

  try {
    const dbStat = statSyncOrNull(paths.dbFile);
    if (dbStat === null) {
      ok(`sqlite ${paths.dbFile} (missing; created on first serve)`);
      ok("rows (no database yet)");
      ok("jobs 0 enabled (0 total)");
    } else {
      const info = inspectDatabase(paths.dbFile);
      const fkOk = info.foreignKeyViolations === 0;
      if (info.integrity === "ok" && fkOk) {
        ok(
          `sqlite ${paths.dbFile} schema=${info.schemaVersion} integrity=ok foreign_keys=ok size=${dbStat.size}`,
        );
      } else {
        fail(
          `sqlite ${paths.dbFile} schema=${info.schemaVersion} integrity=${info.integrity} foreign_key_violations=${info.foreignKeyViolations}`,
        );
      }
      const countsText = Object.entries(info.counts)
        .map(([table, count]) => `${table}=${count}`)
        .join(" ");
      ok(`rows ${countsText}`);
      ok(`jobs ${info.jobs.enabled} enabled (${info.jobs.total} total)`);
    }
  } catch (error) {
    fail(`sqlite ${paths.dbFile} ${error instanceof Error ? error.message : String(error)}`);
  }

  if (failures === 0) {
    out("doctor ok");
    return 0;
  }
  out(`doctor found ${failures} problem${failures === 1 ? "" : "s"}`);
  return 1;
}
