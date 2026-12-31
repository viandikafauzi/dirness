// Interactive `dirness serve` onboarding: asks only for what is missing in
// config.toml / secrets.toml and writes it back. Runs on a TTY (or --setup).

import { ensureHomeDirs, resolvePaths } from "../config/home.ts";
import { loadConfig } from "../config/load.ts";
import { loadSecrets, writeSecretValue } from "../config/secrets.ts";
import { patchTomlRaw } from "../config/toml-edit.ts";
import { ensureDir, readTextFile, writeTextFileAtomic } from "../platform/fs.ts";
import { randomBytesBase64 } from "../platform/random.ts";
import { checkTelegramToken } from "../providers/network.ts";

export interface ServeSetupOptions {
  home: string;
  env?: NodeJS.ProcessEnv;
  out: (line: string) => void;
  ask: (prompt: string) => Promise<string | null>;
  fetchImpl?: typeof fetch;
  telegramBaseUrl?: string;
  timeoutMs?: number;
  discoveryTimeoutMs?: number;
  discoveryPollMs?: number;
  /** `dirness serve --setup`: ask even when Telegram is currently disabled. */
  force?: boolean;
}

export interface ServeSetupResult {
  changed: boolean;
  telegramDisabled: boolean;
}

interface TelegramUpdateLike {
  message?: {
    from?: { id?: number; username?: string };
    chat?: { type?: string };
  };
}

async function patchConfigFile(
  home: string,
  configFile: string,
  section: string,
  key: string,
  rawValue: string,
): Promise<void> {
  await ensureDir(home, 0o700);
  const existing = (await readTextFile(configFile)) ?? "";
  const updated = patchTomlRaw(existing, section, key, rawValue);
  await writeTextFileAtomic(configFile, updated, 0o600);
}

function tomlArray(values: readonly number[]): string {
  return `[${values.join(", ")}]`;
}

interface DiscoveredUser {
  id: number;
  username?: string;
}

async function discoverTelegramUser(
  token: string,
  options: { baseUrl: string; fetchImpl: typeof fetch; timeoutMs: number; pollMs: number },
): Promise<DiscoveredUser | null> {
  const deadline = Date.now() + options.timeoutMs;
  const url = `${options.baseUrl.replace(/\/+$/, "")}/bot${token}/getUpdates`;
  while (Date.now() < deadline) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await options.fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ timeout: 0, allowed_updates: ["message"] }),
        signal: controller.signal,
      });
      const payload = (await response.json().catch(() => ({}))) as { ok?: boolean; result?: unknown };
      if (response.ok && payload.ok === true && Array.isArray(payload.result)) {
        for (const update of payload.result as TelegramUpdateLike[]) {
          const message = update.message;
          if (message?.chat?.type !== "private") continue;
          const id = message.from?.id;
          if (typeof id === "number" && Number.isInteger(id)) {
            return typeof message.from?.username === "string"
              ? { id, username: message.from.username }
              : { id };
          }
        }
      }
    } catch {
      // keep polling until the deadline
    } finally {
      clearTimeout(timer);
    }
    await new Promise((resolve) => setTimeout(resolve, options.pollMs));
  }
  return null;
}

/**
 * Fill missing provider key, web token, Telegram token and allow_users.
 * Safe to call on every interactive `serve`: when everything is present it
 * asks nothing and touches no file.
 */
export async function ensureServeSetup(options: ServeSetupOptions): Promise<ServeSetupResult> {
  const { home } = options;
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const telegramBaseUrl = options.telegramBaseUrl ?? "https://api.telegram.org";
  const timeoutMs = options.timeoutMs ?? 10000;
  const loadedSecrets = loadSecrets(home, env);
  const { config } = loadConfig({ home, env });
  const addedSecrets = new Set<string>();
  const hasSecret = (name: string): boolean => loadedSecrets.store.has(name) || addedSecrets.has(name);
  const paths = resolvePaths(home, config.agent.workspace, config.extensions.dir);
  await ensureHomeDirs(paths);
  let changed = false;
  let telegramDisabled = false;

  // Provider API key (only when the selected profile names a missing secret).
  const profile = config.providers[config.agent.provider];
  if (profile !== undefined && profile.api_key !== "" && !hasSecret(profile.api_key)) {
    const answer = await options.ask(
      `API key for provider "${config.agent.provider}" (secret ${profile.api_key}; empty to skip): `,
    );
    const value = answer?.trim() ?? "";
    if (value !== "") {
      await writeSecretValue(loadedSecrets.file, profile.api_key, value);
      addedSecrets.add(profile.api_key);
      changed = true;
      options.out(`saved secret ${profile.api_key} for provider ${config.agent.provider}`);
    }
  }

  // Web bearer token: generate and store when missing.
  if (config.web.enabled && !hasSecret(config.web.token)) {
    const token = randomBytesBase64(32);
    await writeSecretValue(loadedSecrets.file, config.web.token, token);
    addedSecrets.add(config.web.token);
    changed = true;
    options.out(`generated web token and saved it as secret "${config.web.token}" in ${loadedSecrets.file}`);
    options.out(`web token: ${token}`);
  }

  // Telegram: token first, then allow_users (auto-discovered from a message).
  const telegramWanted = config.telegram.enabled || options.force === true;
  if (telegramWanted) {
    const hadTelegramEnabled = config.telegram.enabled;
    let token = hasSecret(config.telegram.token) ? (loadedSecrets.store.get(config.telegram.token) ?? "") : "";
    let botUsername: string | undefined;
    if (token === "") {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const answer = await options.ask("Telegram bot token from @BotFather (empty to skip Telegram): ");
        const candidate = answer?.trim() ?? "";
        if (candidate === "") break;
        const check = await checkTelegramToken(candidate, { fetchImpl, baseUrl: telegramBaseUrl, timeoutMs });
        if (!check.ok) {
          options.out(`telegram token rejected: ${check.error ?? "invalid token"}`);
          continue;
        }
        token = candidate;
        botUsername = check.username;
        await writeSecretValue(loadedSecrets.file, config.telegram.token, token);
        addedSecrets.add(config.telegram.token);
        changed = true;
        options.out(`saved telegram token${botUsername === undefined ? "" : ` for @${botUsername}`}`);
        break;
      }
      if (token === "") {
        if (hadTelegramEnabled) {
          config.telegram.enabled = false;
          await patchConfigFile(home, paths.configFile, "telegram", "enabled", "false");
          changed = true;
          telegramDisabled = true;
        }
        options.out("telegram disabled; run `dirness serve --setup` when you have a bot token");
      } else if (!config.telegram.enabled) {
        config.telegram.enabled = true;
        await patchConfigFile(home, paths.configFile, "telegram", "enabled", "true");
        changed = true;
      }
    } else if (!config.telegram.enabled) {
      config.telegram.enabled = true;
      await patchConfigFile(home, paths.configFile, "telegram", "enabled", "true");
      changed = true;
    } else if (config.telegram.allow_users.length === 0) {
      const check = await checkTelegramToken(token, { fetchImpl, baseUrl: telegramBaseUrl, timeoutMs });
      if (check.ok) botUsername = check.username;
    }

    if (config.telegram.enabled && token !== "" && config.telegram.allow_users.length === 0) {
      const anyBot = botUsername === undefined ? "your bot" : `@${botUsername}`;
      const answer = await options.ask(
        `Send a private message to ${anyBot}, then press Enter (or type your numeric Telegram user id): `,
      );
      if (answer !== null) {
        const typed = answer.trim();
        let user: DiscoveredUser | null = null;
        if (/^\d+$/.test(typed)) {
          user = { id: Number(typed) };
        } else {
          options.out("waiting for a message to the bot…");
          user = await discoverTelegramUser(token, {
            baseUrl: telegramBaseUrl,
            fetchImpl,
            timeoutMs: options.discoveryTimeoutMs ?? 20000,
            pollMs: options.discoveryPollMs ?? 1000,
          });
        }
        if (user === null) {
          options.out("no Telegram message found; set telegram.allow_users in config.toml manually");
        } else {
          config.telegram.allow_users = [user.id];
          await patchConfigFile(home, paths.configFile, "telegram", "allow_users", tomlArray([user.id]));
          changed = true;
          options.out(`allowed Telegram user ${user.id}${user.username === undefined ? "" : ` (@${user.username})`}`);
        }
      }
    }
  }

  return { changed, telegramDisabled };
}
