import { joinPath, readTextFileSync, statSyncOrNull, writeTextFileAtomic } from "../platform/fs.ts";
import { parseToml, TomlParseError } from "./toml.ts";
import { patchTomlRaw } from "./toml-edit.ts";

export class SecretsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecretsError";
  }
}

const SECRET_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export function envNameFor(name: string): string {
  return `DIRNESS_SECRET_${name.toUpperCase().replace(/-/g, "_")}`;
}

export class SecretStore {
  constructor(
    private readonly fileValues: Map<string, string>,
    private readonly env: NodeJS.ProcessEnv,
  ) {}

  /** Env `DIRNESS_SECRET_<NAME>` wins over the secrets file. */
  get(name: string): string | undefined {
    const fromEnv = this.env[envNameFor(name)];
    if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
    return this.fileValues.get(name);
  }

  has(name: string): boolean {
    return this.get(name) !== undefined;
  }

  /** Names present in secrets.toml (never env-only names; those are checked via has()). */
  names(): string[] {
    return [...this.fileValues.keys()].sort();
  }

  /**
   * Values to scan/redact. Includes file values and the resolved values of
   * extraNames. Values shorter than 8 chars are skipped to avoid false hits.
   */
  valuesForScan(extraNames: string[] = []): string[] {
    const names = new Set<string>([...this.fileValues.keys(), ...extraNames]);
    const values = new Set<string>();
    for (const name of names) {
      const value = this.get(name);
      if (value !== undefined && value.length >= 8) values.add(value);
    }
    return [...values].sort((a, b) => b.length - a.length);
  }
}

export interface LoadedSecrets {
  store: SecretStore;
  file: string;
  exists: boolean;
}

export function loadSecrets(home: string, env: NodeJS.ProcessEnv = process.env): LoadedSecrets {
  const file = joinPath(home, "secrets.toml");
  const stat = statSyncOrNull(file);
  if (stat === null) {
    return { store: new SecretStore(new Map(), env), file, exists: false };
  }
  if (!stat.isFile()) throw new SecretsError(`${file}: not a regular file`);
  const mode = stat.mode & 0o777;
  if ((mode & 0o077) !== 0) {
    throw new SecretsError(
      `${file}: must be mode 0600 (found ${mode.toString(8).padStart(4, "0")}): run chmod 600 ${file}`,
    );
  }

  let text: string;
  try {
    text = readTextFileSync(file) ?? "";
  } catch (error) {
    throw new SecretsError(`${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let parsed: unknown;
  try {
    parsed = parseToml(text, file);
  } catch (error) {
    if (error instanceof TomlParseError) throw new SecretsError(error.message);
    throw error;
  }

  const values = new Map<string, string>();
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new SecretsError(`${file}: expected a table of secret names`);
  }
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!SECRET_NAME.test(name)) throw new SecretsError(`${file}: invalid secret name "${name}"`);
    if (typeof value !== "string") throw new SecretsError(`${file}: "${name}" must be a string`);
    if (value === "") throw new SecretsError(`${file}: "${name}" is empty`);
    values.set(name, value);
  }

  return { store: new SecretStore(values, env), file, exists: true };
}

/**
 * Write one secret into `secrets.toml` (creating the file at mode 0600 when
 * missing) while keeping every other line. Used by the interactive setup;
 * runtime code only reads secrets.
 */
export async function writeSecretValue(file: string, name: string, value: string): Promise<void> {
  if (!SECRET_NAME.test(name)) throw new SecretsError(`${file}: invalid secret name "${name}"`);
  if (value === "") throw new SecretsError(`${file}: "${name}" must not be empty`);
  const stat = statSyncOrNull(file);
  if (stat !== null) {
    if (!stat.isFile()) throw new SecretsError(`${file}: not a regular file`);
    const mode = stat.mode & 0o777;
    if ((mode & 0o077) !== 0) {
      throw new SecretsError(
        `${file}: must be mode 0600 (found ${mode.toString(8).padStart(4, "0")}): run chmod 600 ${file}`,
      );
    }
  }
  const existing = readTextFileSync(file) ?? "";
  const updated = patchTomlRaw(existing, "", name, JSON.stringify(value));
  await writeTextFileAtomic(file, updated, 0o600);
}
