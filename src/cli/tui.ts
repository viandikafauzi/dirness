import { EDITABLE_SETTINGS, setConfigValue } from "../config/edit.ts";
import { executeSlashCommand } from "../gateways/commands.ts";
import type { TurnEvent } from "../loop/events.ts";
import type { ContextUsage } from "../loop/run-turn.ts";
import { openRawTerminal, terminalSize, type TerminalSize } from "../platform/terminal.ts";
import { lookupModelLimits, type ModelLimits } from "../providers/model-limits.ts";
import type { ProviderModelList } from "../providers/network.ts";
import type { PendingApproval } from "../tools/approvals.ts";
import type { ApprovalDecision } from "../types.ts";
import { VERSION } from "../version.ts";
import { createChatRuntime, type ChatRuntime, type ChatRuntimeOptions } from "./chat-runtime.ts";
import { parseKeys, type Key } from "./keys.ts";
import { applyEditKey } from "./tui-edit.ts";
import {
  formatCacheHitRate,
  formatTps,
  renderTui,
  type TuiApprovalChoice,
  type TuiBlock,
  type TuiConfigRow,
  type TuiView,
} from "./tui-render.ts";

const APPROVAL_ORDER: readonly TuiApprovalChoice[] = ["allow_once", "always", "deny"];

interface PendingApprovalState {
  request: PendingApproval;
  selected: TuiApprovalChoice;
  resolve: (decision: ApprovalDecision) => void;
}

export interface TuiSessionOptions {
  write: (frame: string) => void;
  size?: () => TerminalSize;
}

type EditField = "input" | "configDraft";

/**
 * Interactive TUI state machine, independent of Node streams so tests can
 * drive it with key chunks and inspect rendered frames. The platform wrapper
 * (`runTui`) feeds raw stdin and forwards frames to the terminal.
 */
export class TuiSession {
  readonly runtime: ChatRuntime;
  blocks: TuiBlock[] = [];
  input = "";
  cursor = 0;
  busy = false;
  queue: Array<{ text: string; forceReview: boolean }> = [];
  approval: PendingApprovalState | null = null;
  panel: "none" | "config" | "model" = "none";
  configIndex = 0;
  configEditing: string | null = null;
  configDraft = "";
  configDraftCursor = 0;
  models: string[] = [];
  modelLimits: Record<string, ModelLimits> = {};
  modelIndex = 0;
  modelMessage = "";
  status = "";
  context: ContextUsage;
  exiting = false;
  onExit: (() => void) | null = null;

  private readonly write: (frame: string) => void;
  private readonly size: () => TerminalSize;
  private activeController: AbortController | null = null;
  private streamBlock: TuiBlock | null = null;
  private readonly toolNames = new Map<string, string>();
  private readonly pending = new Set<Promise<void>>();
  private modelLoadToken = 0;

  constructor(runtime: ChatRuntime, options: TuiSessionOptions) {
    this.runtime = runtime;
    this.write = options.write;
    this.size = options.size ?? terminalSize;
    this.context = this.computeContext();
  }

  private get config() {
    return this.runtime.config;
  }

  private computeContext(): ContextUsage {
    const sessionId = this.runtime.currentSessionId();
    if (sessionId !== undefined) {
      const usage = this.runtime.runner.contextUsage(sessionId);
      if (usage !== null) return usage;
    }
    return this.runtime.runner.baseContextUsage();
  }

  private refreshContext(): void {
    this.context = this.computeContext();
  }

  private track(promise: Promise<void>): void {
    this.pending.add(promise);
    void promise.finally(() => {
      this.pending.delete(promise);
    });
  }

  render(): void {
    const view = this.view();
    const { cols, rows } = this.size();
    const lines = renderTui(view, cols, rows);
    this.write(lines.map((line, index) => `\x1b[${index + 1};1H${line}\x1b[K`).join(""));
  }

  private view(): TuiView {
    const config = this.config;
    const approval = this.approval;
    return {
      header: {
        version: VERSION,
        provider: config.agent.provider,
        model: config.agent.model,
        contextWindow: this.context.contextWindow,
        contextUsed: this.context.usedTokens,
        contextBudget: this.context.budgetTokens,
        thinking: config.agent.thinking,
        directory: this.runtime.paths.workspaceDir,
        session: this.runtime.bindingKey,
        yolo: this.runtime.yolo,
      },
      blocks: this.blocks,
      input: this.input,
      cursor: this.cursor,
      busy: this.busy,
      queueLength: this.queue.length,
      status: this.status,
      approval:
        approval === null
          ? null
          : {
              tool: approval.request.tool,
              ...(approval.request.label === undefined ? {} : { label: approval.request.label }),
              ...(approval.request.scope === undefined ? {} : { scope: approval.request.scope }),
              args: approval.request.args,
              selected: approval.selected,
            },
      panel: this.panel,
      configRows: this.configRows(),
      configEditing: this.configEditing !== null,
      modelRows: this.models.map((id, index) => ({
        id,
        selected: index === this.modelIndex,
        current: id === this.config.agent.model,
      })),
      modelMessage: this.modelMessage,
    };
  }

  private configRows(): TuiConfigRow[] {
    return EDITABLE_SETTINGS.map((setting, index) => ({
      key: setting.key,
      value: setting.get(this.config),
      selected: index === this.configIndex,
      editing: this.configEditing === setting.key,
      draft: this.configDraft,
      draftCursor: this.configDraftCursor,
    }));
  }

  private pushBlock(kind: TuiBlock["kind"], text: string): void {
    this.blocks.push({ kind, text });
  }

  /** Drain all pending async work (turns, slash commands, config saves). */
  async whenIdle(): Promise<void> {
    for (;;) {
      if (this.pending.size > 0) {
        await Promise.allSettled([...this.pending]);
        continue;
      }
      if (this.busy || this.queue.length > 0) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        continue;
      }
      return;
    }
  }

  handleKeys(chunk: string): void {
    for (const key of parseKeys(chunk)) this.handleKey(key);
    this.render();
  }

  private handleKey(key: Key): void {
    if (this.approval !== null) {
      this.handleApprovalKey(key);
      return;
    }
    if (this.panel === "model") {
      this.handleModelKey(key);
      return;
    }
    if (this.panel === "config") {
      this.handleConfigKey(key);
      return;
    }
    if (key.type === "ctrl" && key.key === "c") {
      if (this.busy) this.abortActive();
      else this.requestExit();
      return;
    }
    if (key.type === "ctrl" && key.key === "d") {
      if (this.input === "") this.requestExit();
      else this.editField("input", key);
      return;
    }
    if (key.type === "escape") {
      if (this.busy) this.abortActive();
      return;
    }
    if (key.type === "enter") {
      this.submitInput();
      return;
    }
    this.editField("input", key);
  }

  private handleApprovalKey(key: Key): void {
    const state = this.approval;
    if (state === null) return;
    if (key.type === "char") {
      const char = key.char.toLowerCase();
      if (char === "1" || char === "y") state.resolve("allow_once");
      else if (char === "2" || char === "a") state.resolve("always");
      else if (char === "3" || char === "n") state.resolve("deny");
      return;
    }
    if (key.type === "up" || key.type === "left") {
      const index = APPROVAL_ORDER.indexOf(state.selected);
      state.selected = APPROVAL_ORDER[Math.max(0, index - 1)] ?? state.selected;
      return;
    }
    if (key.type === "down" || key.type === "right") {
      const index = APPROVAL_ORDER.indexOf(state.selected);
      state.selected = APPROVAL_ORDER[Math.min(APPROVAL_ORDER.length - 1, index + 1)] ?? state.selected;
      return;
    }
    if (key.type === "home") {
      state.selected = "allow_once";
      return;
    }
    if (key.type === "end") {
      state.selected = "deny";
      return;
    }
    if (key.type === "enter") {
      state.resolve(state.selected);
      return;
    }
    if (key.type === "escape") state.resolve("deny");
    else if (key.type === "ctrl" && key.key === "c") {
      state.resolve("deny");
      this.abortActive();
    }
  }

  private handleConfigKey(key: Key): void {
    if (this.configEditing !== null) {
      if (key.type === "enter") {
        this.saveConfigEdit();
        return;
      }
      if (key.type === "escape") {
        this.configEditing = null;
        this.configDraft = "";
        return;
      }
      if (key.type === "ctrl" && key.key === "c") {
        this.configEditing = null;
        this.configDraft = "";
        return;
      }
      this.editField("configDraft", key);
      return;
    }
    if (key.type === "escape" || (key.type === "ctrl" && key.key === "c")) {
      this.panel = "none";
      return;
    }
    if (key.type === "up") {
      this.configIndex = Math.max(0, this.configIndex - 1);
      return;
    }
    if (key.type === "down") {
      this.configIndex = Math.min(EDITABLE_SETTINGS.length - 1, this.configIndex + 1);
      return;
    }
    if (key.type === "enter") {
      const setting = EDITABLE_SETTINGS[this.configIndex];
      if (setting === undefined) return;
      this.configEditing = setting.key;
      this.configDraft = setting.get(this.config);
      this.configDraftCursor = Array.from(this.configDraft).length;
    }
  }

  private saveConfigEdit(): void {
    const key = this.configEditing;
    if (key === null) return;
    const rawValue = this.configDraft;
    this.configEditing = null;
    this.configDraft = "";
    this.configDraftCursor = 0;
    const task = (async () => {
      let limits: ModelLimits | undefined;
      if (key === "agent.model" && this.runtime.listModels !== undefined) {
        const lookup = await lookupModelLimits(this.config.agent.provider, rawValue.trim(), this.runtime.listModels);
        if (!lookup.ok) {
          this.refreshContext();
          this.status = lookup.error;
          this.render();
          return;
        }
        limits = lookup.limits;
      }
      const result = await setConfigValue({
        configFile: this.runtime.paths.configFile,
        config: this.config,
        key,
        rawValue,
      });
      if (result.ok && limits !== undefined) this.runtime.runner.setModelLimits(limits);
      this.refreshContext();
      this.status = result.ok ? `${key} = ${result.value ?? rawValue} saved` : (result.error ?? "config error");
      this.render();
    })();
    this.track(task);
  }

  private editField(field: EditField, key: Key): boolean {
    const current =
      field === "input"
        ? { text: this.input, cursor: this.cursor }
        : { text: this.configDraft, cursor: this.configDraftCursor };
    const result = applyEditKey(current, key);
    if (field === "input") {
      this.input = result.state.text;
      this.cursor = result.state.cursor;
    } else {
      this.configDraft = result.state.text;
      this.configDraftCursor = result.state.cursor;
    }
    return result.changed;
  }

  private submitInput(): void {
    const text = this.input.trim();
    this.input = "";
    this.cursor = 0;
    if (text === "") return;
    this.status = "";
    if (text === "/exit" || text === "/quit") {
      this.requestExit();
      return;
    }
    if (text === "/config") {
      this.openConfigPanel();
      return;
    }
    if (text === "/model") {
      this.openModelPicker();
      return;
    }
    if (text.startsWith("/")) {
      this.runSlash(text);
      return;
    }
    this.enqueueTurn(text, false);
  }

  private openConfigPanel(): void {
    this.modelLoadToken += 1;
    this.panel = "config";
    this.configEditing = null;
    this.configDraft = "";
    this.configIndex = 0;
  }

  private closeModelPicker(): void {
    this.modelLoadToken += 1;
    this.panel = "none";
    this.models = [];
    this.modelLimits = {};
    this.modelIndex = 0;
    this.modelMessage = "";
  }

  private openModelPicker(): void {
    this.panel = "model";
    this.models = [];
    this.modelLimits = {};
    this.modelIndex = 0;
    this.modelMessage = "loading models…";
    const token = (this.modelLoadToken += 1);
    const listModels = this.runtime.listModels;
    const pending: Promise<ProviderModelList> =
      listModels === undefined
        ? Promise.resolve({ ok: false, models: [], error: "model listing is not available" })
        : listModels();
    const task = pending
      .then((result) => {
        if (token !== this.modelLoadToken || this.panel !== "model") return;
        if (!result.ok) {
          this.modelMessage = result.error ?? "could not load models";
          this.render();
          return;
        }
        this.models = result.models;
        this.modelLimits = result.limits ?? {};
        const current = this.models.indexOf(this.config.agent.model);
        this.modelIndex = current >= 0 ? current : 0;
        this.modelMessage = this.models.length === 0 ? "no models returned" : "";
        this.render();
      })
      .catch((error) => {
        if (token !== this.modelLoadToken || this.panel !== "model") return;
        this.modelMessage = error instanceof Error ? error.message : String(error);
        this.render();
      });
    this.track(task);
  }

  private handleModelKey(key: Key): void {
    if (key.type === "escape" || (key.type === "ctrl" && key.key === "c")) {
      this.closeModelPicker();
      return;
    }
    if (key.type === "up") {
      this.modelIndex = Math.max(0, this.modelIndex - 1);
      return;
    }
    if (key.type === "down") {
      this.modelIndex = Math.min(Math.max(0, this.models.length - 1), this.modelIndex + 1);
      return;
    }
    if (key.type === "home") {
      this.modelIndex = 0;
      return;
    }
    if (key.type === "end") {
      this.modelIndex = Math.max(0, this.models.length - 1);
      return;
    }
    if (key.type !== "enter") return;
    const model = this.models[this.modelIndex];
    if (model === undefined) return;
    const limits = this.modelLimits[model];
    if (limits === undefined) {
      this.status = `provider did not report a context window and output limit for model "${model}"`;
      this.render();
      return;
    }
    this.closeModelPicker();
    const task = setConfigValue({
      configFile: this.runtime.paths.configFile,
      config: this.config,
      key: "agent.model",
      rawValue: model,
    }).then((result) => {
      if (result.ok) this.runtime.runner.setModelLimits(limits);
      this.refreshContext();
      this.status = result.ok ? `agent.model = ${result.value ?? model} saved` : (result.error ?? "config error");
      this.render();
    });
    this.track(task);
  }

  private runSlash(text: string): void {
    const context = this.runtime.commandContext({
      stopActiveTurn: () => this.abortActive(),
      turnActiveFor: (sessionId) => this.busy && this.runtime.currentSessionId() === sessionId,
      turnInfo: () => ({ active: this.busy, queueLength: this.queue.length }),
      onConfigChanged: () => undefined,
    });
    const task = executeSlashCommand(text, context)
      .then((result) => {
        for (const row of result.output) this.pushBlock("system", row);
        if (result.run !== undefined) this.enqueueTurn(result.run.text, result.run.learn === true);
        this.refreshContext();
        this.render();
      })
      .catch((error) => {
        this.pushBlock("error", String(error));
        this.render();
      });
    this.track(task);
  }

  private enqueueTurn(text: string, forceReview: boolean): void {
    if (text.trim() === "") return;
    this.pushBlock("user", text);
    this.queue.push({ text, forceReview });
    this.pump();
  }

  private pump(): void {
    if (this.busy || this.queue.length === 0 || this.exiting) return;
    const next = this.queue.shift();
    if (next === undefined) return;
    this.busy = true;
    this.streamBlock = null;
    const controller = new AbortController();
    this.activeController = controller;
    const emit = (event: TurnEvent): void => this.onTurnEvent(event);
    const task = this.runtime
      .runTurn({
        text: next.text,
        signal: controller.signal,
        emit,
        forceReview: next.forceReview,
      })
      .then((result) => {
        if (result.error !== undefined) this.pushBlock("error", result.error);
        if (result.stopReason === "aborted") this.status = "stopped";
        else if (result.stopReason === "error") this.status = "error";
        else {
          const tps = formatTps(result.usage.outputTokens, result.generationMs);
          const cacheHit = formatCacheHitRate(result.usage.cacheReadTokens, result.usage.inputTokens);
          this.status = `tokens ${result.usage.inputTokens} in / ${result.usage.outputTokens} out${tps === null ? "" : ` · ${tps}`} · cache hit ${cacheHit}`;
        }
        if (result.context !== undefined) this.context = result.context;
        else this.refreshContext();
      })
      .catch((error) => {
        this.pushBlock("error", error instanceof Error ? error.message : String(error));
        this.status = "error";
      })
      .finally(() => {
        if (this.activeController === controller) this.activeController = null;
        this.busy = false;
        this.streamBlock = null;
        this.render();
        this.pump();
      });
    this.track(task);
  }

  private onTurnEvent(event: TurnEvent): void {
    if (event.type === "text_delta") {
      if (this.streamBlock === null) {
        this.streamBlock = { kind: "assistant", text: "" };
        this.blocks.push(this.streamBlock);
      }
      this.streamBlock.text += event.delta;
    } else if (event.type === "tool_start") {
      this.streamBlock = null;
      this.toolNames.set(event.toolCallId, event.tool);
      const args = JSON.stringify(event.args);
      const preview = args.length > 200 ? `${args.slice(0, 197)}...` : args;
      this.pushBlock("tool", `${event.tool} ${preview}`);
    } else if (event.type === "tool_end" && event.isError) {
      this.pushBlock("tool", `${this.toolNames.get(event.toolCallId) ?? "tool"} failed`);
    } else if (event.type === "error") {
      this.pushBlock("error", event.message);
    }
    this.render();
  }

  private abortActive(): boolean {
    if (this.activeController === null || this.activeController.signal.aborted) return false;
    this.activeController.abort();
    return true;
  }

  handleApproval(request: PendingApproval, signal: AbortSignal): Promise<ApprovalDecision> {
    return new Promise<ApprovalDecision>((resolve) => {
      if (signal.aborted) {
        resolve("deny");
        return;
      }
      const state: PendingApprovalState = {
        request,
        selected: "allow_once",
        resolve: (decision) => {
          if (this.approval !== state) return;
          this.approval = null;
          signal.removeEventListener("abort", onAbort);
          resolve(decision);
          this.render();
        },
      };
      const onAbort = (): void => {
        state.resolve("deny");
        this.status = "approval expired";
        this.render();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.approval = state;
      this.input = "";
      this.cursor = 0;
      this.status = `approval needed: ${request.tool}`;
      this.render();
    });
  }

  /** Ask the session to quit after the active turn (if any) finishes aborting. */
  requestExit(): void {
    if (this.exiting) return;
    this.exiting = true;
    this.queue.length = 0;
    this.abortActive();
    const wait = async (): Promise<void> => {
      for (;;) {
        if (this.pending.size > 0) await Promise.allSettled([...this.pending]);
        else if (this.busy) await new Promise((resolve) => setTimeout(resolve, 5));
        else return;
      }
    };
    void wait().then(() => {
      this.onExit?.();
    });
  }
}

export async function createTuiSession(
  options: Omit<ChatRuntimeOptions, "ask"> & TuiSessionOptions,
): Promise<TuiSession> {
  const { write, size, ...runtimeOptions } = options;
  let session: TuiSession | undefined;
  const runtime = await createChatRuntime({
    ...runtimeOptions,
    ask: (request, signal) => session!.handleApproval(request, signal),
  });
  session = new TuiSession(runtime, { write, ...(size === undefined ? {} : { size }) });
  return session;
}

/** Interactive TUI entry point used by `dirness` / `dirness chat` on a TTY. */
export async function runTui(options: Omit<ChatRuntimeOptions, "ask">): Promise<number> {
  const terminal = openRawTerminal();
  let session: TuiSession;
  try {
    session = await createTuiSession({
      ...options,
      write: (frame) => terminal.write(frame),
      size: () => terminalSize(),
    });
  } catch (error) {
    terminal.close();
    throw error;
  }
  const offData = terminal.onData((chunk) => session.handleKeys(chunk));
  const offResize = terminal.onResize(() => session.render());
  const exitPromise = new Promise<void>((resolve) => {
    session.onExit = resolve;
  });
  const onSignal = (): void => session.requestExit();
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  session.render();
  try {
    await exitPromise;
  } finally {
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    offData();
    offResize();
    terminal.close();
  }
  return 0;
}
