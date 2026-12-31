import { resolveDirnessHome } from "../config/home.ts";
import { ConfigError } from "../config/load.ts";
import { SecretsError } from "../config/secrets.ts";
import { askLine } from "../platform/stdio.ts";
import { selfCommand } from "../platform/runtime.ts";
import { spawnDetached } from "../platform/spawn.ts";
import { isInteractiveTerminal } from "../platform/terminal.ts";
import { ProviderError } from "../providers/registry.ts";
import { ModelLimitsError } from "../providers/model-limits.ts";
import { startServe } from "../serve.ts";
import type { CliIo } from "./io.ts";
import { ensureServeSetup } from "./setup.ts";

export interface ParsedServeArgs {
  yolo: boolean;
  setup: boolean;
}

export function parseServeArgs(
  argv: string[],
): { ok: true; value: ParsedServeArgs } | { ok: false; error: string } {
  let yolo = false;
  let setup = false;
  for (const arg of argv) {
    if (arg === "--yolo") yolo = true;
    else if (arg === "--setup") setup = true;
    else if (arg.startsWith("--")) return { ok: false, error: `unknown option ${arg}` };
    else return { ok: false, error: `unexpected argument ${arg}` };
  }
  return { ok: true, value: { yolo, setup } };
}

/** systemd sets INVOCATION_ID/JOURNAL_STREAM; Restart=on-failure brings serve back after exit 1. */
export function isSystemdService(env: NodeJS.ProcessEnv): boolean {
  return (env.INVOCATION_ID ?? "").trim() !== "" || (env.JOURNAL_STREAM ?? "").trim() !== "";
}

/** `dirness serve`: run until SIGTERM/SIGINT (exit 0) or Telegram /restart. */
export async function cmdServe(argv: string[], io: CliIo = {}): Promise<number> {
  const env = io.env ?? process.env;
  const out = io.out ?? ((line: string) => {
    process.stdout.write(line + "\n");
  });
  const err = io.err ?? ((line: string) => {
    process.stderr.write(line + "\n");
  });
  const parsed = parseServeArgs(argv);
  if (!parsed.ok) {
    err(`dirness serve: ${parsed.error}`);
    err("usage: dirness serve [--yolo] [--setup]");
    return 2;
  }
  const interactive = isInteractiveTerminal();
  if (parsed.value.setup && !interactive) {
    err("dirness serve: --setup needs an interactive terminal");
    return 2;
  }
  if (interactive) {
    try {
      await ensureServeSetup({
        home: resolveDirnessHome(env),
        env,
        out,
        ask: (prompt) => askLine(prompt),
        ...(parsed.value.setup ? { force: true } : {}),
      });
    } catch (error) {
      if (error instanceof ConfigError || error instanceof SecretsError || error instanceof ProviderError) {
        err(`dirness serve: ${error.message}`);
        return 2;
      }
      err(`dirness serve: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  let resolveOutcome: ((outcome: "stop" | "restart") => void) | null = null;
  const outcomePromise = new Promise<"stop" | "restart">((resolve) => {
    resolveOutcome = resolve;
  });
  let finishing = false;
  const finish = (outcome: "stop" | "restart"): void => {
    if (finishing) return;
    finishing = true;
    resolveOutcome?.(outcome);
  };
  let handle;
  try {
    handle = await startServe({
      env,
      out,
      ...(parsed.value.yolo ? { yolo: true } : {}),
      onRestartRequested: () => finish("restart"),
    });
  } catch (error) {
    if (
      error instanceof ConfigError ||
      error instanceof SecretsError ||
      error instanceof ProviderError ||
      error instanceof ModelLimitsError
    ) {
      err(`dirness serve: ${error.message}`);
      return 2;
    }
    err(`dirness serve: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  const onSignal = (): void => finish("stop");
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  const outcome = await outcomePromise;
  process.removeListener("SIGTERM", onSignal);
  process.removeListener("SIGINT", onSignal);
  let stopFailed = false;
  try {
    await handle.stop();
  } catch {
    stopFailed = true;
  }
  if (outcome !== "restart") return stopFailed ? 1 : 0;

  if (isSystemdService(env)) {
    out("dirness serve: restart requested; exiting for systemd to restart the unit");
    return 1;
  }
  const self = selfCommand();
  const spawned = spawnDetached(self.command, self.args, { cwd: process.cwd(), env });
  if (!spawned.ok) {
    err(`dirness serve: could not restart: ${spawned.error ?? "spawn failed"}`);
    return 1;
  }
  out("dirness serve: restarted in a new process");
  return 0;
}
