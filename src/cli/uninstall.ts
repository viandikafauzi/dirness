// `dirness uninstall`: remove the installed binary and the runtime home after
// confirmation (or --yes in scripts). --keep-data removes only the binary.
// Never touches systemd or runs sudo; it prints the service cleanup command.

import { resolveDirnessHome } from "../config/home.ts";
import { basenamePath, existsSync, homedir, removePath } from "../platform/fs.ts";
import { executablePath } from "../platform/runtime.ts";
import { askLine } from "../platform/stdio.ts";
import { isInteractiveTerminal } from "../platform/terminal.ts";
import type { CliIo } from "./io.ts";

export interface ParsedUninstallArgs {
  yes: boolean;
  keepData: boolean;
}

export function parseUninstallArgs(
  argv: string[],
): { ok: true; value: ParsedUninstallArgs } | { ok: false; error: string } {
  let yes = false;
  let keepData = false;
  for (const arg of argv) {
    if (arg === "--yes" || arg === "-y") yes = true;
    else if (arg === "--keep-data") keepData = true;
    else if (arg.startsWith("--")) return { ok: false, error: `unknown option ${arg}` };
    else return { ok: false, error: `unexpected argument ${arg}` };
  }
  return { ok: true, value: { yes, keepData } };
}

export interface UninstallOptions {
  env?: NodeJS.ProcessEnv;
  out?: (line: string) => void;
  err?: (line: string) => void;
  /** Test override; defaults to the running executable. */
  targetPath?: string;
  /** Injected confirmation reader; defaults to askLine on a TTY. */
  ask?: (prompt: string) => Promise<string | null>;
  interactive?: boolean;
}

function isYes(answer: string | null): boolean {
  if (answer === null) return false;
  const value = answer.trim().toLowerCase();
  return value === "y" || value === "yes";
}

export async function runUninstall(
  parsed: ParsedUninstallArgs,
  options: UninstallOptions = {},
): Promise<number> {
  const env = options.env ?? process.env;
  const out = options.out ?? ((line: string) => {
    process.stdout.write(`${line}\n`);
  });
  const err = options.err ?? ((line: string) => {
    process.stderr.write(`${line}\n`);
  });
  const home = resolveDirnessHome(env);
  const targetPath = options.targetPath ?? executablePath();
  const targetName = basenamePath(targetPath);
  const fromSource = targetName === "bun" || targetName.startsWith("bun");

  if (!parsed.keepData) {
    const unsafe = home.trim() === "" || home === "/" || home === homedir();
    if (unsafe) {
      err(`dirness uninstall: refusing to remove ${home || "(empty)"} as the runtime home`);
      return 1;
    }
  }

  if (fromSource && parsed.keepData) {
    out("nothing to remove: running from source and --keep-data was given");
    return 0;
  }

  if (!parsed.yes) {
    const canPrompt = options.interactive ?? (options.ask !== undefined || isInteractiveTerminal());
    if (!canPrompt) {
      err("dirness uninstall: needs --yes in a non-interactive terminal");
      return 2;
    }
    const paths: string[] = [];
    if (!fromSource) paths.push(targetPath);
    if (!parsed.keepData) paths.push(home);
    const answer = await (options.ask ?? askLine)(`Remove ${paths.join(" and ")}? [y/N] `);
    if (!isYes(answer)) {
      out("cancelled");
      return 1;
    }
  }

  let failures = 0;
  let removedBinary = false;
  if (fromSource) {
    out("running from source; binary not removed");
  } else if (existsSync(targetPath)) {
    try {
      await removePath(targetPath);
      removedBinary = true;
      out(`removed binary ${targetPath}`);
    } catch (error) {
      failures += 1;
      err(`dirness uninstall: could not remove ${targetPath}: ${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    out(`binary not found: ${targetPath}`);
  }

  if (parsed.keepData) {
    out(`kept runtime home ${home}`);
  } else if (!existsSync(home)) {
    out(`runtime home not found: ${home}`);
  } else {
    try {
      await removePath(home);
      out(`removed runtime home ${home}`);
    } catch (error) {
      failures += 1;
      err(`dirness uninstall: could not remove ${home}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (failures > 0) return 1;
  out("uninstall complete");
  if (removedBinary) {
    out("If dirness runs as a systemd service: sudo systemctl disable --now dirness && sudo rm /etc/systemd/system/dirness.service");
  }
  return 0;
}

export async function cmdUninstall(argv: string[], io: CliIo = {}): Promise<number> {
  const env = io.env ?? process.env;
  const out = io.out ?? ((line: string) => {
    process.stdout.write(`${line}\n`);
  });
  const err = io.err ?? ((line: string) => {
    process.stderr.write(`${line}\n`);
  });
  const parsed = parseUninstallArgs(argv);
  if (!parsed.ok) {
    err(`dirness uninstall: ${parsed.error}`);
    err("usage: dirness uninstall [--yes] [--keep-data]");
    return 2;
  }
  return runUninstall(parsed.value, { env, out, err });
}
