import type { Tool, ToolSchema } from "../types.ts";

export interface ToolRegistry {
  get(name: string): Tool | undefined;
  all(): readonly Tool[];
  schemas(): readonly ToolSchema[];
}

export function createToolRegistry(tools: Tool[]): ToolRegistry {
  const byName = new Map<string, Tool>();
  for (const tool of tools) {
    if (byName.has(tool.name)) throw new Error(`duplicate tool name "${tool.name}"`);
    byName.set(tool.name, tool);
  }
  const list: readonly Tool[] = Object.freeze([...tools]);
  const schemas: readonly ToolSchema[] = Object.freeze(
    list.map((tool) =>
      Object.freeze({ name: tool.name, description: tool.description, parameters: tool.parameters }),
    ),
  );
  return {
    get: (name: string) => byName.get(name),
    all: () => list,
    schemas: () => schemas,
  };
}
