import { joinPath, readTextFileSync } from "../platform/fs.ts";
import { parseToml, TomlParseError } from "./toml.ts";
import { createDefaultConfig, type Config, type ProviderConfig } from "./types.ts";

type Table = Record<string, unknown>;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface LoadConfigOptions {
  home: string;
  env?: NodeJS.ProcessEnv;
}

export interface LoadedConfig {
  config: Config;
  file: string;
  exists: boolean;
}

const TOP_LEVEL_KEYS = [
  "agent",
  "providers",
  "context",
  "memory",
  "tools",
  "skills",
  "review",
  "delegate",
  "cron",
  "extensions",
  "storage",
  "telegram",
  "web",
  "log",
] as const;

const CREDENTIAL_PATTERNS: RegExp[] = [
  /^sk-[A-Za-z0-9_-]{8,}$/,
  /^\d{6,}:[A-Za-z0-9_-]{20,}$/,
  /^(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}$/,
  /^AIza[0-9A-Za-z_-]{20,}$/,
  /^xox[baprs]-[A-Za-z0-9-]{10,}$/,
];

function looksLikeCredentialValue(value: string): boolean {
  if (CREDENTIAL_PATTERNS.some((re) => re.test(value))) return true;
  return (
    value.length >= 40 &&
    /[a-z]/.test(value) &&
    /[A-Z]/.test(value) &&
    /[0-9]/.test(value) &&
    /^[A-Za-z0-9+/=_-]+$/.test(value)
  );
}

function isTable(value: unknown): value is Table {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function loadConfig(options: LoadConfigOptions): LoadedConfig {
  const file = joinPath(options.home, "config.toml");
  let text: string | undefined;
  try {
    text = readTextFileSync(file);
  } catch (error) {
    throw new ConfigError(`${file}: ${errorMessage(error)}`);
  }
  if (text === undefined) {
    return { config: createDefaultConfig(), file, exists: false };
  }
  let parsed: unknown;
  try {
    parsed = parseToml(text, file);
  } catch (error) {
    if (error instanceof TomlParseError) throw new ConfigError(error.message);
    throw error;
  }
  return { config: validateConfig(parsed, file), file, exists: true };
}

class Validator {
  constructor(private readonly file: string) {}

  fail(message: string): never {
    throw new ConfigError(`${this.file}: ${message}`);
  }

  checkKeys(table: Table, allowed: readonly string[], prefix: string, ignored: readonly string[] = []): void {
    const allowedSet = new Set(allowed);
    const ignoredSet = new Set(ignored);
    for (const key of Object.keys(table)) {
      if (allowedSet.has(key) || ignoredSet.has(key)) continue;
      this.fail(`unknown key "${prefix === "" ? key : `${prefix}.${key}`}"`);
    }
  }

  section(root: Table, key: string): Table {
    if (!Object.prototype.hasOwnProperty.call(root, key)) return {};
    const value = root[key];
    if (!isTable(value)) this.fail(`"${key}" must be a table`);
    return value;
  }

  str(table: Table, key: string, fallback: string, prefix: string): string {
    const value = table[key];
    if (value === undefined) return fallback;
    if (typeof value !== "string") this.fail(`"${prefix}.${key}" must be a string`);
    return value;
  }

  requiredString(table: Table, key: string, prefix: string): string {
    const value = table[key];
    if (typeof value !== "string" || value.trim() === "") {
      this.fail(`"${prefix}.${key}" is required and must be a non-empty string`);
    }
    return value;
  }

  bool(table: Table, key: string, fallback: boolean, prefix: string): boolean {
    const value = table[key];
    if (value === undefined) return fallback;
    if (typeof value !== "boolean") this.fail(`"${prefix}.${key}" must be true or false`);
    return value;
  }

  int(table: Table, key: string, fallback: number, prefix: string, bounds: { min?: number; max?: number } = {}): number {
    const value = table[key];
    let result = fallback;
    if (value !== undefined) {
      if (typeof value !== "number" || !Number.isInteger(value)) {
        this.fail(`"${prefix}.${key}" must be an integer`);
      }
      result = value;
    }
    if (bounds.min !== undefined && result < bounds.min) {
      this.fail(`"${prefix}.${key}" must be >= ${bounds.min}`);
    }
    if (bounds.max !== undefined && result > bounds.max) {
      this.fail(`"${prefix}.${key}" must be <= ${bounds.max}`);
    }
    return result;
  }

  num(table: Table, key: string, fallback: number, prefix: string, bounds: { min?: number; max?: number } = {}): number {
    const value = table[key];
    let result = fallback;
    if (value !== undefined) {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        this.fail(`"${prefix}.${key}" must be a number`);
      }
      result = value;
    }
    if (bounds.min !== undefined && result < bounds.min) {
      this.fail(`"${prefix}.${key}" must be >= ${bounds.min}`);
    }
    if (bounds.max !== undefined && result > bounds.max) {
      this.fail(`"${prefix}.${key}" must be <= ${bounds.max}`);
    }
    return result;
  }

  enumStr<T extends string>(
    table: Table,
    key: string,
    fallback: T,
    prefix: string,
    allowed: readonly T[],
  ): T {
    const value = this.str(table, key, fallback, prefix);
    if (!(allowed as readonly string[]).includes(value)) {
      this.fail(`"${prefix}.${key}" must be one of: ${allowed.join(", ")}`);
    }
    return value as T;
  }

  intArray(table: Table, key: string, fallback: number[], prefix: string, min: number): number[] {
    const value = table[key];
    if (value === undefined) return [...fallback];
    if (!Array.isArray(value)) this.fail(`"${prefix}.${key}" must be an array of integers`);
    return value.map((item, index) => {
      if (typeof item !== "number" || !Number.isInteger(item)) {
        this.fail(`"${prefix}.${key}[${index}]" must be an integer`);
      }
      if (item < min) this.fail(`"${prefix}.${key}[${index}]" must be >= ${min}`);
      return item;
    });
  }

  secretRef(name: string, keyPath: string): void {
    if (looksLikeCredentialValue(name)) {
      this.fail(`"${keyPath}" looks like a credential value; put the secret's name here, not the value`);
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) {
      this.fail(`"${keyPath}" must be a secret name (letters, digits, dot, underscore, hyphen)`);
    }
  }

  timeZone(value: string, keyPath: string): void {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: value });
    } catch {
      this.fail(`"${keyPath}" is not a valid IANA time zone`);
    }
  }

  httpUrl(value: string, keyPath: string): void {
    try {
      new URL(value);
    } catch {
      this.fail(`"${keyPath}" must be a valid URL`);
    }
    if (!/^https?:\/\//i.test(value)) this.fail(`"${keyPath}" must be an http(s) URL`);
  }
}

function validateConfig(rootValue: unknown, file: string): Config {
  const v = new Validator(file);
  if (!isTable(rootValue)) v.fail("config root must be a table");
  const root = rootValue as Table;
  v.checkKeys(root, TOP_LEVEL_KEYS, "");

  const d = createDefaultConfig();
  const config = createDefaultConfig();

  {
    const t = v.section(root, "agent");
    v.checkKeys(
      t,
      ["workspace", "timezone", "provider", "model", "thinking", "max_tool_iterations"],
      "agent",
      ["context_window", "max_output_tokens"],
    );
    config.agent.workspace = v.str(t, "workspace", d.agent.workspace, "agent");
    config.agent.timezone = v.str(t, "timezone", d.agent.timezone, "agent");
    if (config.agent.timezone !== "") v.timeZone(config.agent.timezone, "agent.timezone");
    config.agent.provider = v.str(t, "provider", d.agent.provider, "agent");
    config.agent.model = v.str(t, "model", d.agent.model, "agent");
    config.agent.thinking = v.enumStr(t, "thinking", d.agent.thinking, "agent", ["off", "low", "medium", "high"]);
    config.agent.max_tool_iterations = v.int(t, "max_tool_iterations", d.agent.max_tool_iterations, "agent", {
      min: 1,
    });
  }

  {
    const providers = v.section(root, "providers");
    for (const [name, raw] of Object.entries(providers)) {
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)) v.fail(`invalid provider name "${name}"`);
      const prefix = `providers.${name}`;
      if (!isTable(raw)) v.fail(`"${prefix}" must be a table`);
      const table = raw as Table;
      const kind = v.requiredString(table, "kind", prefix);
      const baseUrl = v.requiredString(table, "base_url", prefix);
      v.httpUrl(baseUrl, `${prefix}.base_url`);
      const apiKey = v.str(table, "api_key", "", prefix);
      if (apiKey !== "") v.secretRef(apiKey, `${prefix}.api_key`);

      let promptCache = false;
      let options: Record<string, unknown> = {};

      if (kind === "openai") {
        v.checkKeys(table, ["kind", "base_url", "api_key"], prefix);
      } else if (kind === "anthropic") {
        v.checkKeys(table, ["kind", "base_url", "api_key", "prompt_cache"], prefix);
        promptCache = v.bool(table, "prompt_cache", true, prefix);
      } else {
        const extras: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(table)) {
          if (key === "kind" || key === "base_url" || key === "api_key") continue;
          extras[key] = value;
        }
        if (isTable(extras.options)) {
          const nested = { ...(extras.options as Table) };
          delete extras.options;
          options = { ...nested, ...extras };
        } else {
          options = extras;
        }
      }

      const profile: ProviderConfig = {
        name,
        kind,
        base_url: baseUrl,
        api_key: apiKey,
        prompt_cache: promptCache,
        options,
      };
      config.providers[name] = profile;
    }
  }

  {
    const t = v.section(root, "context");
    v.checkKeys(
      t,
      ["max_context_ratio", "keep_recent_tokens", "tool_result_inline_chars", "summary_max_tokens"],
      "context",
    );
    config.context.max_context_ratio = v.num(
      t,
      "max_context_ratio",
      d.context.max_context_ratio,
      "context",
      { min: 0.01, max: 1 },
    );
    config.context.keep_recent_tokens = v.int(t, "keep_recent_tokens", d.context.keep_recent_tokens, "context", {
      min: 0,
    });
    config.context.tool_result_inline_chars = v.int(
      t,
      "tool_result_inline_chars",
      d.context.tool_result_inline_chars,
      "context",
      { min: 1 },
    );
    config.context.summary_max_tokens = v.int(t, "summary_max_tokens", d.context.summary_max_tokens, "context", {
      min: 1,
    });
  }

  {
    const t = v.section(root, "memory");
    v.checkKeys(t, ["max_chars_memory", "max_chars_user"], "memory");
    config.memory.max_chars_memory = v.int(t, "max_chars_memory", d.memory.max_chars_memory, "memory", { min: 1 });
    config.memory.max_chars_user = v.int(t, "max_chars_user", d.memory.max_chars_user, "memory", { min: 1 });
  }

  {
    const t = v.section(root, "tools");
    v.checkKeys(t, ["approval_timeout_seconds", "bash"], "tools");
    config.tools.approval_timeout_seconds = v.int(
      t,
      "approval_timeout_seconds",
      d.tools.approval_timeout_seconds,
      "tools",
      { min: 1 },
    );
    const bash = v.section(t, "bash");
    v.checkKeys(bash, ["approval", "timeout_seconds", "max_timeout_seconds", "max_output_bytes"], "tools.bash");
    config.tools.bash.approval = v.enumStr(bash, "approval", d.tools.bash.approval, "tools.bash", ["always", "never"]);
    config.tools.bash.timeout_seconds = v.int(bash, "timeout_seconds", d.tools.bash.timeout_seconds, "tools.bash", {
      min: 1,
    });
    config.tools.bash.max_timeout_seconds = v.int(
      bash,
      "max_timeout_seconds",
      d.tools.bash.max_timeout_seconds,
      "tools.bash",
      { min: 1 },
    );
    config.tools.bash.max_output_bytes = v.int(
      bash,
      "max_output_bytes",
      d.tools.bash.max_output_bytes,
      "tools.bash",
      { min: 1 },
    );
    if (config.tools.bash.timeout_seconds > config.tools.bash.max_timeout_seconds) {
      v.fail(`"tools.bash.timeout_seconds" must be <= "tools.bash.max_timeout_seconds"`);
    }
  }

  {
    const t = v.section(root, "skills");
    v.checkKeys(t, ["enabled", "description_max_chars"], "skills");
    config.skills.enabled = v.bool(t, "enabled", d.skills.enabled, "skills");
    config.skills.description_max_chars = v.int(
      t,
      "description_max_chars",
      d.skills.description_max_chars,
      "skills",
      { min: 1 },
    );
  }

  {
    const t = v.section(root, "review");
    v.checkKeys(
      t,
      ["enabled", "after_tool_iterations", "max_input_chars", "provider", "model", "allow_patch_user_skills"],
      "review",
    );
    config.review.enabled = v.bool(t, "enabled", d.review.enabled, "review");
    config.review.after_tool_iterations = v.int(
      t,
      "after_tool_iterations",
      d.review.after_tool_iterations,
      "review",
      { min: 0 },
    );
    config.review.max_input_chars = v.int(t, "max_input_chars", d.review.max_input_chars, "review", { min: 1 });
    config.review.provider = v.str(t, "provider", d.review.provider, "review");
    config.review.model = v.str(t, "model", d.review.model, "review");
    config.review.allow_patch_user_skills = v.bool(
      t,
      "allow_patch_user_skills",
      d.review.allow_patch_user_skills,
      "review",
    );
  }

  {
    const t = v.section(root, "delegate");
    v.checkKeys(t, ["max_concurrent", "max_tool_iterations"], "delegate");
    config.delegate.max_concurrent = v.int(t, "max_concurrent", d.delegate.max_concurrent, "delegate", {
      min: 1,
      max: 2,
    });
    config.delegate.max_tool_iterations = v.int(
      t,
      "max_tool_iterations",
      d.delegate.max_tool_iterations,
      "delegate",
      { min: 1 },
    );
  }

  {
    const t = v.section(root, "cron");
    v.checkKeys(t, ["shell_timeout_seconds", "max_shell_timeout_seconds"], "cron");
    config.cron.shell_timeout_seconds = v.int(
      t,
      "shell_timeout_seconds",
      d.cron.shell_timeout_seconds,
      "cron",
      { min: 1 },
    );
    config.cron.max_shell_timeout_seconds = v.int(
      t,
      "max_shell_timeout_seconds",
      d.cron.max_shell_timeout_seconds,
      "cron",
      { min: 1 },
    );
    if (config.cron.shell_timeout_seconds > config.cron.max_shell_timeout_seconds) {
      v.fail(`"cron.shell_timeout_seconds" must be <= "cron.max_shell_timeout_seconds"`);
    }
  }

  {
    const t = v.section(root, "extensions");
    // `[extensions.<name>]` tables are per-extension config; only enabled/dir are reserved.
    config.extensions.enabled = v.bool(t, "enabled", d.extensions.enabled, "extensions");
    config.extensions.dir = v.str(t, "dir", d.extensions.dir, "extensions");
    for (const [key, value] of Object.entries(t)) {
      if (key === "enabled" || key === "dir") continue;
      if (!isTable(value)) v.fail(`"extensions.${key}" must be a table`);
      config.extensions.settings[key] = { ...(value as Table) };
    }
  }

  {
    const t = v.section(root, "storage");
    v.checkKeys(t, ["synchronous", "wal_autocheckpoint_pages"], "storage");
    config.storage.synchronous = v.enumStr(t, "synchronous", d.storage.synchronous, "storage", ["normal", "full"]);
    config.storage.wal_autocheckpoint_pages = v.int(
      t,
      "wal_autocheckpoint_pages",
      d.storage.wal_autocheckpoint_pages,
      "storage",
      { min: 1 },
    );
  }

  {
    const t = v.section(root, "telegram");
    v.checkKeys(t, ["enabled", "token", "allow_users"], "telegram");
    config.telegram.enabled = v.bool(t, "enabled", d.telegram.enabled, "telegram");
    config.telegram.token = v.str(t, "token", d.telegram.token, "telegram");
    config.telegram.allow_users = v.intArray(t, "allow_users", d.telegram.allow_users, "telegram", 0);
    if (config.telegram.enabled) {
      if (config.telegram.token === "") {
        v.fail(`"telegram.token" must name a secret when telegram.enabled is true`);
      }
      v.secretRef(config.telegram.token, "telegram.token");
    } else if (config.telegram.token !== "") {
      v.secretRef(config.telegram.token, "telegram.token");
    }
  }

  {
    const t = v.section(root, "web");
    v.checkKeys(t, ["enabled", "bind", "port", "token"], "web");
    config.web.enabled = v.bool(t, "enabled", d.web.enabled, "web");
    config.web.bind = v.str(t, "bind", d.web.bind, "web");
    if (config.web.bind.trim() === "") v.fail(`"web.bind" must not be empty`);
    config.web.port = v.int(t, "port", d.web.port, "web", { min: 1, max: 65535 });
    config.web.token = v.str(t, "token", d.web.token, "web");
    if (config.web.enabled) {
      if (config.web.token === "") {
        v.fail(`"web.token" must name a secret when web.enabled is true`);
      }
      v.secretRef(config.web.token, "web.token");
    } else if (config.web.token !== "") {
      v.secretRef(config.web.token, "web.token");
    }
  }

  {
    const t = v.section(root, "log");
    v.checkKeys(t, ["level"], "log");
    config.log.level = v.enumStr(t, "level", d.log.level, "log", ["debug", "info", "warn", "error"]);
  }

  return config;
}
