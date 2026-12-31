import { readTextFile, writeTextFileAtomic } from "../platform/fs.ts";
import type { ConfigSetting } from "./edit-types.ts";
import type { Config } from "./types.ts";
import { patchTomlRaw } from "./toml-edit.ts";

export type { ConfigSetting } from "./edit-types.ts";

function tomlString(value: string | number): string {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

/**
 * Settings the `/config` slash command can change live. Each one is read from
 * its getter on every render/request, so writing the field is enough; the
 * change is also persisted to config.toml. Model limits are not settings:
 * they come from the provider's /models response.
 */
export const EDITABLE_SETTINGS: readonly ConfigSetting[] = [
  {
    key: "agent.model",
    section: "agent",
    name: "model",
    description: "Model name sent to the provider",
    get: (config) => config.agent.model,
    parse: (raw) => (raw.trim() === "" ? { ok: false, error: "model must not be empty" } : { ok: true, value: raw.trim() }),
    apply: (config, value) => {
      config.agent.model = String(value);
    },
  },
  {
    key: "agent.thinking",
    section: "agent",
    name: "thinking",
    description: "Reasoning effort: off | low | medium | high",
    get: (config) => config.agent.thinking,
    parse: (raw) => {
      const value = raw.trim().toLowerCase();
      if (value !== "off" && value !== "low" && value !== "medium" && value !== "high") {
        return { ok: false, error: "thinking must be one of: off, low, medium, high" };
      }
      return { ok: true, value };
    },
    apply: (config, value) => {
      config.agent.thinking = value as Config["agent"]["thinking"];
    },
  },
  {
    key: "tools.bash.approval",
    section: "tools.bash",
    name: "approval",
    description: "Ask before bash: always | never",
    get: (config) => config.tools.bash.approval,
    parse: (raw) => {
      const value = raw.trim().toLowerCase();
      if (value !== "always" && value !== "never") return { ok: false, error: "approval must be always or never" };
      return { ok: true, value };
    },
    apply: (config, value) => {
      config.tools.bash.approval = value as Config["tools"]["bash"]["approval"];
    },
  },
];

function parsePositiveInt(raw: string, name: string): { ok: true; value: number } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return { ok: false, error: `${name} must be a positive integer` };
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < 1) return { ok: false, error: `${name} must be a positive integer` };
  return { ok: true, value };
}

export function findSetting(key: string): ConfigSetting | undefined {
  const trimmed = key.trim();
  return (
    EDITABLE_SETTINGS.find((setting) => setting.key === trimmed) ??
    EDITABLE_SETTINGS.find((setting) => setting.name === trimmed)
  );
}

export interface SetConfigResult {
  ok: boolean;
  value?: string;
  error?: string;
}

/** Validate, persist to config.toml, then apply to the live config object. */
export async function setConfigValue(options: {
  configFile: string;
  config: Config;
  key: string;
  rawValue: string;
}): Promise<SetConfigResult> {
  const setting = findSetting(options.key);
  if (setting === undefined) {
    return { ok: false, error: `unknown setting "${options.key}" (try /config)` };
  }
  const parsed = setting.parse(options.rawValue);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const rawToml = setting.tomlValue ?? tomlString;
  try {
    const existing = (await readTextFile(options.configFile)) ?? "";
    const updated = patchTomlRaw(existing, setting.section, setting.name, rawToml(parsed.value));
    await writeTextFileAtomic(options.configFile, updated, 0o600);
  } catch (error) {
    return { ok: false, error: `could not write config: ${error instanceof Error ? error.message : String(error)}` };
  }
  setting.apply(options.config, parsed.value);
  return { ok: true, value: String(parsed.value) };
}
