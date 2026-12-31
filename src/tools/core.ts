import type { Config } from "../config/types.ts";
import type { Tool } from "../types.ts";
import { createBashTool } from "./bash.ts";
import { createEditTool } from "./edit.ts";
import { createReadTool } from "./read.ts";
import { createWriteTool } from "./write.ts";

export function createCoreTools(config: Config): Tool[] {
  return [createReadTool(), createWriteTool(), createEditTool(), createBashTool(config)];
}
