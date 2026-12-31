// Pure TUI renderer: state in, styled terminal lines out (exactly `rows` lines).

export interface TuiBlock {
  kind: "user" | "assistant" | "tool" | "system" | "error";
  text: string;
}

export interface TuiHeader {
  version: string;
  provider: string;
  model: string;
  /** Configured model context window in tokens. */
  contextWindow: number;
  /** Scaled estimate of current prompt tokens in this session's context. */
  contextUsed: number;
  /** Auto-compaction threshold in tokens. */
  contextBudget: number;
  thinking: string;
  directory: string;
  session: string;
  yolo: boolean;
}

export type TuiApprovalChoice = "allow_once" | "always" | "deny";

export interface TuiApprovalView {
  tool: string;
  label?: string;
  scope?: string;
  args: Record<string, unknown>;
  selected: TuiApprovalChoice;
}

export interface TuiConfigRow {
  key: string;
  value: string;
  selected: boolean;
  editing: boolean;
  draft: string;
  draftCursor?: number;
}

export interface TuiModelRow {
  id: string;
  selected: boolean;
  current: boolean;
}

export interface TuiView {
  header: TuiHeader;
  blocks: readonly TuiBlock[];
  input: string;
  cursor: number;
  busy: boolean;
  queueLength: number;
  status: string;
  approval: TuiApprovalView | null;
  panel: "none" | "config" | "model";
  configRows: readonly TuiConfigRow[];
  configEditing: boolean;
  modelRows: readonly TuiModelRow[];
  /** Loading/error note shown when modelRows is empty. */
  modelMessage?: string;
}

const RESET = "\x1b[0m";
const INVERSE = "\x1b[7m";
const DIM = "\x1b[2m";
const BOLD = "\x1b[1m";
const RED = "\x1b[31m";
const CYAN = "\x1b[36m";
const YELLOW = "\x1b[33m";

export function visibleLength(text: string): number {
  return Array.from(text).length;
}

export function fitText(text: string, width: number): string {
  const chars = Array.from(text);
  if (chars.length <= width) return text;
  if (width <= 0) return "";
  if (width === 1) return "…";
  return `${chars.slice(0, width - 1).join("")}…`;
}

export function padText(text: string, width: number): string {
  const fitted = fitText(text, width);
  return fitted + " ".repeat(Math.max(0, width - visibleLength(fitted)));
}

/** Wrap text to `width` columns, preferring spaces and hard-splitting long words. */
export function wrapText(text: string, width: number): string[] {
  const limit = Math.max(1, width);
  const output: string[] = [];
  for (const rawLine of text.split("\n")) {
    const trimmed = rawLine.trim();
    if (trimmed === "") {
      output.push("");
      continue;
    }
    const startLength = output.length;
    let line = "";
    let lineWidth = 0;
    const flush = (): void => {
      if (line === "") return;
      output.push(line);
      line = "";
      lineWidth = 0;
    };
    for (const word of trimmed.split(/\s+/)) {
      let chars = Array.from(word);
      while (chars.length > 0) {
        const separator = lineWidth === 0 ? 0 : 1;
        const available = limit - lineWidth - separator;
        if (chars.length <= available) {
          line += `${separator === 1 ? " " : ""}${chars.join("")}`;
          lineWidth += separator + chars.length;
          chars = [];
        } else if (lineWidth === 0) {
          line = chars.slice(0, limit).join("");
          lineWidth = limit;
          chars = chars.slice(limit);
          flush();
        } else {
          flush();
        }
      }
    }
    flush();
    if (output.length === startLength) output.push("");
  }
  return output;
}

export function formatTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "0";
  if (tokens < 1000) return String(Math.round(tokens));
  if (tokens < 100_000) return `${(tokens / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  if (tokens < 1_000_000) return `${Math.round(tokens / 1000)}k`;
  return `${(tokens / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
}

/** Tokens/s for a turn, or null when there is no measured output to divide. */
export function formatTps(outputTokens: number, generationMs: number): string | null {
  if (outputTokens <= 0 || generationMs <= 0) return null;
  const tps = outputTokens / (generationMs / 1000);
  return `${tps >= 100 ? tps.toFixed(0) : tps.toFixed(1)} tok/s`;
}

/** Cache hit share of reported input tokens, always one decimal (XX.X%). */
export function formatCacheHitRate(cacheReadTokens: number, inputTokens: number): string {
  if (
    !Number.isFinite(cacheReadTokens) ||
    !Number.isFinite(inputTokens) ||
    cacheReadTokens <= 0 ||
    inputTokens <= 0
  ) {
    return "0.0%";
  }
  const pct = Math.min(100, (cacheReadTokens / inputTokens) * 100);
  return `${pct.toFixed(1)}%`;
}

function style(plain: string, code: string): string {
  return code === "" ? plain : `${code}${plain}${RESET}`;
}

function boxTop(title: string, cols: number): string {
  const label = `─${title}`;
  const fill = Math.max(0, cols - 1 - visibleLength(label) - 1);
  return `╭${fitText(label, Math.max(0, cols - 2))}${"─".repeat(fill)}╮`;
}

function boxLine(content: string, cols: number): string {
  const inner = Math.max(1, cols - 4);
  return `│ ${padText(content, inner)} │`;
}

function boxBottom(cols: number): string {
  return `╰${"─".repeat(Math.max(0, cols - 2))}╯`;
}

function blockLines(block: TuiBlock, cols: number): string[] {
  if (block.kind === "assistant" && block.text === "") return [];
  if (block.kind === "user") {
    // Chat-style: user prompt is a right-aligned bubble with no label.
    const margin = 2;
    const maxWidth = Math.max(1, cols - margin * 2);
    const bubbleMax = Math.max(1, Math.min(maxWidth, Math.floor(cols * 0.78)));
    const wrapped = wrapText(block.text, bubbleMax);
    const blockWidth = Math.min(bubbleMax, Math.max(1, ...wrapped.map((line) => visibleLength(line))));
    const leftPad = Math.max(0, cols - margin - blockWidth);
    return wrapped.map((line) => style(" ".repeat(leftPad) + padText(line, blockWidth), `${BOLD}${CYAN}`));
  }
  // Assistant text and tool activity stay left-aligned with no speaker labels.
  const spec =
    block.kind === "assistant"
      ? { prefix: "  ", cont: "  ", code: "" }
      : block.kind === "tool"
        ? { prefix: "  [tool] ", cont: "         ", code: DIM }
        : block.kind === "system"
          ? { prefix: "  ", cont: "  ", code: DIM }
          : { prefix: "  ! ", cont: "    ", code: RED };
  const width = Math.max(1, cols - visibleLength(spec.prefix));
  const wrapped = wrapText(block.text, width);
  return wrapped.map((textLine, index) => {
    const plain = `${index === 0 ? spec.prefix : spec.cont}${textLine}`;
    return style(fitText(plain, cols), spec.code);
  });
}

function approvalPanel(approval: TuiApprovalView, cols: number): string[] {
  const inner = Math.max(1, cols - 4);
  const label = approval.label === undefined ? "" : ` (${approval.label})`;
  const lines: string[] = [];
  lines.push(style(boxTop(` approval needed: ${approval.tool}${label} `, cols), `${DIM}${YELLOW}`));
  if (approval.scope !== undefined && approval.scope !== "") {
    for (const line of wrapText(`dir: ${approval.scope}`, inner)) lines.push(style(boxLine(line, cols), DIM));
  }
  const detail =
    typeof approval.args.command === "string"
      ? `command: ${approval.args.command}`
      : `args: ${JSON.stringify(approval.args)}`;
  for (const line of wrapText(detail, inner)) lines.push(boxLine(line, cols));
  const choices: ReadonlyArray<{ value: TuiApprovalChoice; label: string }> = [
    { value: "allow_once", label: "1  Allow once" },
    { value: "always", label: "2  Always allow (this dir)" },
    { value: "deny", label: "3  Deny" },
  ];
  for (const choice of choices) {
    const marker = approval.selected === choice.value ? "▸ " : "  ";
    const row = `${marker}${choice.label}`;
    lines.push(style(boxLine(row, cols), approval.selected === choice.value ? BOLD : ""));
  }
  lines.push(style(boxBottom(cols), DIM));
  return lines;
}

function configPanel(view: TuiView, cols: number): string[] {
  const lines: string[] = [style(boxTop(" config ", cols), `${DIM}${CYAN}`)];
  const rows = view.configRows.length === 0 ? ["no editable settings"] : view.configRows.map((row) => {
    const marker = row.selected ? "▸ " : "  ";
    if (row.editing) {
      const chars = Array.from(row.draft);
      const cursor = Math.min(Math.max(0, row.draftCursor ?? chars.length), chars.length);
      const draftWithCursor = `${chars.slice(0, cursor).join("")}▏${chars.slice(cursor).join("")}`;
      const plain = `${marker}${row.key} = ${draftWithCursor}`;
      return style(boxLine(plain, cols), INVERSE);
    }
    const plain = `${marker}${row.key} = ${row.value}`;
    return style(boxLine(plain, cols), row.selected ? BOLD : "");
  });
  for (const row of rows) lines.push(row);
  lines.push(style(boxBottom(cols), DIM));
  return lines;
}

function modelPanel(view: TuiView, cols: number, maxRows: number): string[] {
  const rows = view.modelRows;
  const selectedIndex = Math.max(0, rows.findIndex((row) => row.selected));
  const title = rows.length > 0 ? ` model ${selectedIndex + 1}/${rows.length} ` : " model ";
  const lines: string[] = [style(boxTop(title, cols), `${DIM}${CYAN}`)];
  if (rows.length === 0) {
    lines.push(boxLine(view.modelMessage !== undefined && view.modelMessage !== "" ? view.modelMessage : "no models", cols));
  } else {
    const visible = Math.max(1, Math.min(maxRows, rows.length));
    let start = Math.max(0, selectedIndex - Math.floor(visible / 2));
    start = Math.min(start, Math.max(0, rows.length - visible));
    for (const row of rows.slice(start, start + visible)) {
      const marker = row.selected ? "▸ " : "  ";
      const current = row.current ? " (current)" : "";
      const plain = `${marker}${row.id}${current}`;
      const code = row.selected ? BOLD : row.current ? CYAN : "";
      lines.push(style(boxLine(plain, cols), code));
    }
  }
  lines.push(style(boxBottom(cols), DIM));
  return lines;
}

function headerLine(view: TuiView, cols: number): string {
  const model = `${view.header.provider}/${view.header.model}`;
  const ctx = `ctx ${formatTokenCount(view.header.contextUsed)}/${formatTokenCount(view.header.contextWindow)}`;
  const auto = `auto ${formatTokenCount(view.header.contextBudget)}`;
  const think = `think ${view.header.thinking}`;
  const yolo = view.header.yolo ? " · YOLO" : "";
  const full = ` dirness ${view.header.version} · ${model} · ${ctx} · ${auto} · ${think} · ${view.header.directory} · ${view.header.session}${yolo}`;
  if (visibleLength(full) <= cols) return style(padText(full, cols), `${INVERSE}${BOLD}`);

  const withoutSession = ` dirness ${view.header.version} · ${model} · ${ctx} · ${auto} · ${think} · ${view.header.directory}${yolo}`;
  if (visibleLength(withoutSession) <= cols) return style(padText(withoutSession, cols), `${INVERSE}${BOLD}`);

  const suffix = yolo;
  const withAuto = ` ${model} · ${ctx} · ${auto} · ${think} · `;
  const plain = ` ${model} · ${ctx} · ${think} · `;
  const core = cols - visibleLength(withAuto) - visibleLength(suffix) >= 12 ? withAuto : plain;
  const budget = cols - visibleLength(core) - visibleLength(suffix);
  if (budget < 2) {
    return style(padText(fitText(` ${model} · ${ctx} · ${think}${yolo}`, cols), cols), `${INVERSE}${BOLD}`);
  }
  const dirChars = Array.from(view.header.directory);
  const tail = dirChars.slice(Math.max(0, dirChars.length - (budget - 1))).join("");
  return style(padText(`${core}…${tail}${suffix}`, cols), `${INVERSE}${BOLD}`);
}

function footerLine(view: TuiView, cols: number): string {
  let hints: string;
  if (view.approval !== null) {
    hints = "↑/↓ select · enter confirm · 1/2/3 pick · esc deny";
  } else if (view.panel === "config") {
    hints = view.configEditing ? "enter save · esc cancel" : "↑/↓ select · enter edit · esc close";
  } else if (view.panel === "model") {
    hints = view.modelRows.length > 0 ? "↑/↓ select · enter choose · esc close" : "esc close";
  } else if (view.busy) {
    hints = `turn active${view.queueLength > 0 ? ` · ${view.queueLength} queued` : ""} · ctrl+c stop`;
  } else {
    hints = "enter send · /help · /config · /exit · ctrl+c quit";
  }
  const text = `${view.status !== "" ? `${view.status} · ` : ""}${hints}`;
  return style(padText(` ${text}`, cols), DIM);
}

function inputBox(view: TuiView, cols: number): string[] {
  const inner = Math.max(1, cols - 4);
  const chars = Array.from(view.input);
  const length = chars.length;
  const cursor = Math.max(0, Math.min(view.cursor, length));
  const maxStart = Math.max(0, length - inner + 1);
  const start = Math.max(0, Math.min(cursor - inner + 1, maxStart));
  const visible = chars.slice(start, start + inner);
  const cells = [...visible];
  while (cells.length < inner) cells.push(" ");
  const cursorPos = Math.min(Math.max(0, cursor - start), inner - 1);
  const before = cells.slice(0, cursorPos).join("");
  const at = cells[cursorPos] ?? " ";
  const after = cells.slice(cursorPos + 1).join("");
  const content = `${before}${INVERSE}${at}${RESET}${after}`;
  return [
    style(boxTop(" message ", cols), DIM),
    `│ ${content} │`,
    style(boxBottom(cols), DIM),
  ];
}

export function renderTui(view: TuiView, cols: number, rows: number): string[] {
  const width = Math.max(20, cols);
  const height = Math.max(6, rows);
  const header = headerLine(view, width);
  const footer = footerLine(view, width);
  let panel: string[] = [];
  if (view.approval !== null) panel = approvalPanel(view.approval, width);
  else if (view.panel === "config") panel = configPanel(view, width);
  else if (view.panel === "model") panel = modelPanel(view, width, Math.max(1, height - 7));
  const maxPanel = Math.max(0, height - 5);
  if (panel.length > maxPanel) panel = panel.slice(0, maxPanel);
  const transcriptHeight = Math.max(0, height - 1 - panel.length - 3 - 1);

  const allBlockLines: string[] = [];
  for (const block of view.blocks) allBlockLines.push(...blockLines(block, width));
  let transcript = allBlockLines.slice(Math.max(0, allBlockLines.length - transcriptHeight));
  if (allBlockLines.length === 0 && transcriptHeight >= 2) {
    transcript = [
      style(fitText(" Type a message, or /help for commands.", width), DIM),
      style(fitText(" /model picks a model · /config opens settings.", width), DIM),
    ];
  }
  while (transcript.length < transcriptHeight) transcript.unshift("");
  if (transcript.length > transcriptHeight) transcript = transcript.slice(transcript.length - transcriptHeight);

  const box = inputBox(view, width);
  const lines = [header, ...transcript, ...panel, ...box, footer];
  while (lines.length < height) lines.splice(1, 0, "");
  return lines.slice(0, height);
}
