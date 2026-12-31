import type { Config } from "../config/types.ts";
import type { Db } from "../platform/sqlite.ts";
import type { MemoryStore } from "../memory/files.ts";
import type { Tool } from "../types.ts";
import { createBashTool } from "./bash.ts";
import { createEditTool } from "./edit.ts";
import { createMemoryTool } from "./memory.ts";
import { createReadTool } from "./read.ts";
import { createSkillManageTool, type SkillRuntime } from "./skill-manage.ts";
import { createWriteTool } from "./write.ts";

export interface MemoryToolRuntime {
  store: MemoryStore;
  db: Db;
  timezone: string;
  secretValues: string[];
}

export interface CoreToolDeps {
  /** Present when skills are enabled (phase 4). */
  skills?: SkillRuntime;
  /** Present when the memory tool is available (phase 5). */
  memory?: MemoryToolRuntime;
}

export function createCoreTools(config: Config, deps: CoreToolDeps = {}): Tool[] {
  const tools: Tool[] = [createReadTool(), createWriteTool(), createEditTool(), createBashTool(config)];
  if (deps.memory !== undefined) tools.push(createMemoryTool(deps.memory));
  if (deps.skills !== undefined) tools.push(createSkillManageTool(deps.skills));
  return tools;
}
