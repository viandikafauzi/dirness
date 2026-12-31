import { fileUrl, joinPath, listDirSync, statSyncOrNull } from "../platform/fs.ts";
import type { Logger } from "../platform/log.ts";
import { registerProviderKind, type ProviderKindFactory } from "../providers/registry.ts";
import { CORE_TOOL_NAMES } from "../tools/core.ts";
import type { Tool } from "../types.ts";
import type { ExtApi, ExtCommand, HookHandler, HookName } from "./api.ts";
import { HOOK_NAMES } from "./api.ts";
import { ExtensionHooks } from "./hooks.ts";

export const RESERVED_COMMAND_NAMES: readonly string[] = [
  "new",
  "compact",
  "stop",
  "status",
  "skills",
  "learn",
  "title",
  "config",
  "model",
  "thinking",
  "reasoning",
  "yolo",
  "restart",
  "help",
  "approve",
  "deny",
  "exit",
  "quit",
];

const BUILTIN_PROVIDER_KINDS = ["openai", "anthropic"];
const COMMAND_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export interface ExtensionHost {
  readonly tools: readonly Tool[];
  readonly commands: ReadonlyMap<string, ExtCommand>;
  readonly hooks: ExtensionHooks;
  /** Names of extensions whose factory ran successfully. */
  readonly loaded: readonly string[];
  readonly failures: ReadonlyArray<{ name: string; error: string }>;
}

export interface LoadExtensionsOptions {
  dir: string;
  enabled: boolean;
  settings: Record<string, Record<string, unknown>>;
  logger: Logger;
  reservedToolNames?: readonly string[];
  reservedCommandNames?: readonly string[];
}

interface StagedProvider {
  kind: string;
  factory: ProviderKindFactory;
}

interface Staged {
  name: string;
  tools: Tool[];
  commands: ExtCommand[];
  hooks: Array<{ event: HookName; handler: HookHandler }>;
  providers: StagedProvider[];
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function findEntryFile(dir: string): string | null {
  for (const candidate of ["index.ts", "index.js"]) {
    const file = joinPath(dir, candidate);
    const stat = statSyncOrNull(file);
    if (stat !== null && stat.isFile()) return file;
  }
  return null;
}

function validTool(tool: unknown): tool is Tool {
  if (typeof tool !== "object" || tool === null) return false;
  const candidate = tool as Record<string, unknown>;
  return (
    typeof candidate.name === "string" &&
    candidate.name.trim() !== "" &&
    typeof candidate.description === "string" &&
    typeof candidate.parameters === "object" &&
    candidate.parameters !== null &&
    typeof candidate.execute === "function"
  );
}

/** Empty host for disabled extensions (also handy for tests). */
export function emptyExtensionHost(logger: Logger): ExtensionHost {
  return {
    tools: [],
    commands: new Map(),
    hooks: new ExtensionHooks(logger),
    loaded: [],
    failures: [],
  };
}

/**
 * Load `~/.dirness/extensions/<name>/index.{ts,js}` sorted by directory name.
 * A throwing factory is logged and its staged registrations are discarded.
 * Tools freeze later with the core list; commands collide-check with built-ins
 * and earlier extensions; hooks dispatch in registration order.
 */
export async function loadExtensions(options: LoadExtensionsOptions): Promise<ExtensionHost> {
  const hooks = new ExtensionHooks(options.logger);
  if (!options.enabled) {
    return { tools: [], commands: new Map(), hooks, loaded: [], failures: [] };
  }

  const reservedTools = new Set(options.reservedToolNames ?? CORE_TOOL_NAMES);
  const reservedCommands = new Set(options.reservedCommandNames ?? RESERVED_COMMAND_NAMES);
  const seenProviderKinds = new Set(BUILTIN_PROVIDER_KINDS);
  const tools: Tool[] = [];
  const commands = new Map<string, ExtCommand>();
  const loaded: string[] = [];
  const failures: Array<{ name: string; error: string }> = [];

  for (const name of listDirSync(options.dir).sort()) {
    if (name.startsWith(".")) continue;
    const extDir = joinPath(options.dir, name);
    const dirStat = statSyncOrNull(extDir);
    if (dirStat === null || !dirStat.isDirectory()) continue;
    const file = findEntryFile(extDir);
    if (file === null) continue;

    const staged: Staged = { name, tools: [], commands: [], hooks: [], providers: [] };
    const config = Object.freeze({ ...(options.settings[name] ?? {}) });
    const api: ExtApi = {
      registerTool: (tool) => staged.tools.push(tool),
      registerCommand: (command) => staged.commands.push(command),
      on: (event, handler) => staged.hooks.push({ event, handler }),
      registerProvider: (kind, factory) => staged.providers.push({ kind, factory }),
      config,
    };

    try {
      const imported: unknown = await import(fileUrl(file));
      const factory = (imported as { default?: unknown }).default;
      if (typeof factory !== "function") {
        throw new Error("extension must default-export a factory function");
      }
      await (factory as (api: ExtApi) => unknown)(api);
    } catch (error) {
      const message = messageOf(error);
      options.logger.warn("extension_failed", { extension: name, error: message });
      failures.push({ name, error: message });
      continue;
    }

    let toolCount = 0;
    for (const tool of staged.tools) {
      if (!validTool(tool)) {
        options.logger.warn("extension_tool_invalid", { extension: name });
        continue;
      }
      if (reservedTools.has(tool.name)) {
        options.logger.warn("extension_tool_duplicate", { extension: name, tool: tool.name });
        continue;
      }
      reservedTools.add(tool.name);
      tools.push(tool);
      toolCount += 1;
    }

    let commandCount = 0;
    for (const command of staged.commands) {
      const cmdName = typeof command.name === "string" ? command.name.replace(/^\//, "") : "";
      if (!COMMAND_NAME_RE.test(cmdName) || typeof command.handler !== "function") {
        options.logger.warn("extension_command_invalid", { extension: name, command: String(command.name) });
        continue;
      }
      if (reservedCommands.has(cmdName)) {
        options.logger.warn("extension_command_duplicate", { extension: name, command: cmdName });
        continue;
      }
      reservedCommands.add(cmdName);
      commands.set(cmdName, {
        name: cmdName,
        description: typeof command.description === "string" ? command.description : "",
        handler: command.handler,
      });
      commandCount += 1;
    }

    let hookCount = 0;
    for (const stagedHook of staged.hooks) {
      if (!HOOK_NAMES.includes(stagedHook.event) || typeof stagedHook.handler !== "function") {
        options.logger.warn("extension_hook_invalid", { extension: name, event: String(stagedHook.event) });
        continue;
      }
      hooks.add(stagedHook.event, stagedHook.handler, name);
      hookCount += 1;
    }

    let providerCount = 0;
    for (const provider of staged.providers) {
      if (typeof provider.kind !== "string" || provider.kind.trim() === "" || typeof provider.factory !== "function") {
        options.logger.warn("extension_provider_invalid", { extension: name });
        continue;
      }
      if (seenProviderKinds.has(provider.kind)) {
        options.logger.warn("extension_provider_duplicate", { extension: name, kind: provider.kind });
        continue;
      }
      try {
        registerProviderKind(provider.kind, provider.factory);
        seenProviderKinds.add(provider.kind);
        providerCount += 1;
      } catch (error) {
        options.logger.warn("extension_provider_failed", { extension: name, error: messageOf(error) });
      }
    }

    loaded.push(name);
    options.logger.info("extension_loaded", {
      extension: name,
      tools: toolCount,
      commands: commandCount,
      hooks: hookCount,
      providers: providerCount,
    });
  }

  return { tools, commands, hooks, loaded, failures };
}
