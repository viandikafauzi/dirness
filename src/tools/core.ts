import type { Config } from "../config/types.ts";
import type { Tool } from "../types.ts";
import { createBashTool } from "./bash.ts";
import { createEditTool } from "./edit.ts";
import { createReadTool } from "./read.ts";
import { createSkillManageTool, type SkillRuntime } from "./skill-manage.ts";
import { createWriteTool } from "./write.ts";

export interface CoreToolDeps {
  /** Present when skills are enabled (phase 4). */
  skills?: SkillRuntime;
}

export function createCoreTools(config: Config, deps: CoreToolDeps = {}): Tool[] {
  const tools: Tool[] = [createReadTool(), createWriteTool(), createEditTool(), createBashTool(config)];
  if (deps.skills !== undefined) tools.push(createSkillManageTool(deps.skills));
  return tools;
}
