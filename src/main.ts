import { cmdChat } from "./cli/chat.ts";
import { runDoctor } from "./cli/doctor.ts";
import { cmdGrants } from "./cli/grants.ts";
import type { CliIo } from "./cli/io.ts";
import { cmdMemory } from "./cli/memory.ts";
import { cmdRun } from "./cli/run.ts";
import { cmdServe } from "./cli/serve.ts";
import { cmdSessions } from "./cli/sessions.ts";
import { cmdSkills } from "./cli/skills.ts";
import { VERSION } from "./version.ts";

const USAGE = `dirness — Dika's personal agent harness

usage: dirness <command> [options]

commands:
  serve                      run the always-on process (telegram + web + scheduler)
  run "<prompt>"             run one turn on a local session
  chat [--session <id>]      interactive REPL: turns and /commands
  doctor [--network]         check config, secrets, directories, database
  skills list|show <name>
  memory show
  sessions list|delete <id>|rename <id> <title>
  grants list|revoke <key|all>

  --version, --help
`;

export type CliOptions = CliIo;

export async function runCli(argv: string[], options: CliIo = {}): Promise<number> {
  const env = options.env ?? process.env;
  const out = options.out ?? ((line: string) => {
    process.stdout.write(line + "\n");
  });
  const err = options.err ?? ((line: string) => {
    process.stderr.write(line + "\n");
  });

  const [command, ...rest] = argv;
  if (command === undefined) {
    err(USAGE.trimEnd());
    return 2;
  }
  if (command === "--version" || command === "-v") {
    out(`dirness ${VERSION}`);
    return 0;
  }
  if (command === "--help" || command === "-h" || command === "help") {
    out(USAGE.trimEnd());
    return 0;
  }

  switch (command) {
    case "doctor":
      return runDoctor({ env, network: rest.includes("--network"), out });
    case "run":
      return cmdRun(rest, { env, out, err });
    case "chat":
      return cmdChat(rest, { env, out, err, raw: options.raw, readLine: options.readLine });
    case "skills":
      return cmdSkills(rest, { env, out, err });
    case "memory":
      return cmdMemory(rest, { env, out, err });
    case "sessions":
      return cmdSessions(rest, { env, out, err });
    case "grants":
      return cmdGrants(rest, { env, out, err });
    case "serve":
      return cmdServe(rest, { env, out, err });
    default:
      err(`dirness: unknown command "${command}"`);
      err("");
      err(USAGE.trimEnd());
      return 2;
  }
}

if (import.meta.main) {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}
