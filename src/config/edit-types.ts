import type { Config } from "./types.ts";

export interface ConfigSetting {
  /** Dotted key accepted by /config, e.g. "agent.model". */
  key: string;
  section: string;
  name: string;
  description: string;
  get(config: Config): string;
  parse(raw: string): { ok: true; value: string | number } | { ok: false; error: string };
  apply(config: Config, value: string | number): void;
  /** Optional literal formatter; defaults to JSON string / decimal integer. */
  tomlValue?(value: string | number): string;
}
