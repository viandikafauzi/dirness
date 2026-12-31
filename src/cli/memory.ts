import { resolveDirnessHome, resolvePaths } from "../config/home.ts";
import { loadConfig } from "../config/load.ts";
import { MemoryStore } from "../memory/files.ts";
import type { CliIo } from "./io.ts";

export async function cmdMemory(argv: string[], io: CliIo = {}): Promise<number> {
  const env = io.env ?? process.env;
  const out = io.out ?? ((line: string) => {
    process.stdout.write(line + "\n");
  });
  const err = io.err ?? ((line: string) => {
    process.stderr.write(line + "\n");
  });
  const [sub] = argv;
  if (sub !== "show") {
    err("usage: dirness memory show");
    return 2;
  }
  const home = resolveDirnessHome(env);
  const loaded = loadConfig({ home, env });
  const config = loaded.config;
  const paths = resolvePaths(home, config.agent.workspace, config.extensions.dir);
  const store = new MemoryStore({
    memoryDir: paths.memoryDir,
    maxCharsMemory: config.memory.max_chars_memory,
    maxCharsUser: config.memory.max_chars_user,
  });
  const snapshot = store.snapshot();
  out(`## MEMORY.md (${snapshot.memory.length}/${config.memory.max_chars_memory} chars)`);
  out(snapshot.memory.trim() === "" ? "(empty)" : snapshot.memory.replace(/\n+$/, ""));
  out("");
  out(`## USER.md (${snapshot.user.length}/${config.memory.max_chars_user} chars)`);
  out(snapshot.user.trim() === "" ? "(empty)" : snapshot.user.replace(/\n+$/, ""));
  return 0;
}
