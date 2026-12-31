import type { Logger } from "../platform/log.ts";
import type {
  AfterToolCallOverride,
  AfterToolCallPayload,
  BeforeToolCallBlock,
  BeforeToolCallPayload,
  HookContext,
  HookHandler,
  HookName,
} from "./api.ts";
import { HOOK_NAMES } from "./api.ts";

interface RegisteredHook {
  event: HookName;
  extensionName: string;
  handler: HookHandler;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Ordered hook dispatch (registration order). Handler failures are logged and
 * ignored so a broken extension never stops a turn (SPEC 7, 8.6).
 */
export class ExtensionHooks {
  private readonly byEvent = new Map<HookName, RegisteredHook[]>();

  constructor(private readonly logger: Logger) {
    for (const name of HOOK_NAMES) this.byEvent.set(name, []);
  }

  add(event: HookName, handler: HookHandler, extensionName: string): void {
    const list = this.byEvent.get(event);
    if (list === undefined) return;
    list.push({ event, extensionName, handler });
  }

  count(event?: HookName): number {
    if (event !== undefined) return this.byEvent.get(event)?.length ?? 0;
    let total = 0;
    for (const list of this.byEvent.values()) total += list.length;
    return total;
  }

  private async call(hook: RegisteredHook, payload: unknown): Promise<unknown> {
    const ctx: HookContext = { extensionName: hook.extensionName };
    try {
      return await hook.handler(payload, ctx);
    } catch (error) {
      this.logger.warn("hook_failed", {
        event: hook.event,
        extension: hook.extensionName,
        error: error instanceof Error ? error.message : String(error),
      });
      return undefined;
    }
  }

  async runBeforeToolCall(payload: BeforeToolCallPayload): Promise<BeforeToolCallBlock | null> {
    for (const hook of this.byEvent.get("beforeToolCall") ?? []) {
      const result = await this.call(hook, payload);
      if (isObject(result) && result.block === true) {
        const block: BeforeToolCallBlock = { block: true };
        if (typeof result.reason === "string") block.reason = result.reason;
        return block;
      }
    }
    return null;
  }

  async runAfterToolCall(payload: AfterToolCallPayload): Promise<AfterToolCallOverride> {
    const override: AfterToolCallOverride = {};
    for (const hook of this.byEvent.get("afterToolCall") ?? []) {
      const result = await this.call(hook, payload);
      if (!isObject(result)) continue;
      if (typeof result.content === "string") override.content = result.content;
      if (typeof result.isError === "boolean") override.isError = result.isError;
    }
    return override;
  }

  async notify(event: HookName, payload: Record<string, unknown>): Promise<void> {
    for (const hook of this.byEvent.get(event) ?? []) {
      await this.call(hook, payload);
    }
  }
}
