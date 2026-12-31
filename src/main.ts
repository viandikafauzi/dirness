import { cmdChat } from "./cli/chat.ts";
import { runDoctor } from "./cli/doctor.ts";
import { cmdGrants } from "./cli/grants.ts";
import type { CliIo } from "./cli/io.ts";
import { cmdMemory } from "./cli/memory.ts";
import { cmdRun } from "./cli/run.ts";
import { cmdServe } from "./cli/serve.ts";
import { cmdSessions } from "./cli/sessions.ts";
import { cmdSkills } from "./cli/skills.ts";
import { cmdUninstall } from "./cli/uninstall.ts";
import { cmdUpdate } from "./cli/update.ts";
import { VERSION } from "./version.ts";

const USAGE = `dirness — Dika's personal agent harness

usage: dirness [--yolo] [--session <id>]     interactive chat (default)
       dirness <command> [options]

commands:
  serve [--yolo]             run the always-on process (telegram + web + scheduler)
  run [--new] [--yolo] "<prompt>"   run one turn on a local session
  chat [--session <id>] [--yolo]    interactive chat; TUI on a terminal, line REPL when piped
  doctor [--network]         check config, secrets, directories, database
  skills list|show <name>
  memory show
  sessions list|delete <id>|rename <id> <title>
  grants list|revoke <key|all>
  update [--version <tag>]   download and replace the installed binary
  uninstall [--yes] [--keep-data]   remove the binary and runtime home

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
    return cmdChat([], { env, out, err, raw: options.raw, readLine: options.readLine });
  }
  if (command.startsWith("-") && command !== "--version" && command !== "-v" && command !== "--help" && command !== "-h") {
    return cmdChat(argv, { env, out, err, raw: options.raw, readLine: options.readLine });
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
    case "update":
      return cmdUpdate(rest, { env, out, err });
    case "uninstall":
      return cmdUninstall(rest, { env, out, err });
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
