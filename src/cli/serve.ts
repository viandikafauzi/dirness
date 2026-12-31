import { ConfigError } from "../config/load.ts";
import { SecretsError } from "../config/secrets.ts";
import { ProviderError } from "../providers/registry.ts";
import { startServe } from "../serve.ts";
import type { CliIo } from "./io.ts";

/** `dirness serve`: run until SIGTERM/SIGINT, then shut down cleanly (exit 0). */
export async function cmdServe(argv: string[], io: CliIo = {}): Promise<number> {
  const env = io.env ?? process.env;
  const out = io.out ?? ((line: string) => {
    process.stdout.write(line + "\n");
  });
  const err = io.err ?? ((line: string) => {
    process.stderr.write(line + "\n");
  });
  if (argv.length > 0) {
    err("usage: dirness serve");
    return 2;
  }
  let handle;
  try {
    handle = await startServe({ env, out });
  } catch (error) {
    if (error instanceof ConfigError || error instanceof SecretsError || error instanceof ProviderError) {
      err(`dirness serve: ${error.message}`);
      return 2;
    }
    err(`dirness serve: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  return new Promise<number>((resolve) => {
    let finishing = false;
    const finish = (): void => {
      if (finishing) return;
      finishing = true;
      process.removeListener("SIGTERM", onSignal);
      process.removeListener("SIGINT", onSignal);
      void handle.stop().then(
        () => resolve(0),
        () => resolve(1),
      );
    };
    const onSignal = (): void => finish();
    process.once("SIGTERM", onSignal);
    process.once("SIGINT", onSignal);
  });
}
