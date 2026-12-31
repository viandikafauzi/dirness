// Raw terminal wrapper for the TUI. The only place that touches stdin raw mode
// and terminal control sequences.

export interface TerminalSize {
  cols: number;
  rows: number;
}

export function isInteractiveTerminal(): boolean {
  return process.stdin.isTTY === true && process.stdout.isTTY === true;
}

export function terminalSize(): TerminalSize {
  const cols = Math.max(24, process.stdout.columns ?? 80);
  const rows = Math.max(8, process.stdout.rows ?? 24);
  return { cols, rows };
}

export interface RawTerminal {
  write(text: string): void;
  onData(listener: (chunk: string) => void): () => void;
  onResize(listener: () => void): () => void;
  close(): void;
}

const ENTER_ALT_SCREEN = "\x1b[?1049h\x1b[?25l";
const LEAVE_ALT_SCREEN = "\x1b[?25h\x1b[?1049l";

/** Enter raw mode + alternate screen; close() restores the terminal. */
export function openRawTerminal(): RawTerminal {
  const stdin = process.stdin;
  if (stdin.isTTY !== true) throw new Error("stdin is not a terminal");
  const previousRaw = stdin.isRaw === true;
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");

  const dataListeners = new Set<(chunk: string) => void>();
  const resizeListeners = new Set<() => void>();
  const onData = (chunk: string | Buffer): void => {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    for (const listener of [...dataListeners]) listener(text);
  };
  const onResize = (): void => {
    for (const listener of [...resizeListeners]) listener();
  };
  stdin.on("data", onData);
  process.on("SIGWINCH", onResize);
  process.stdout.write(ENTER_ALT_SCREEN);

  let closed = false;
  return {
    write(text: string): void {
      process.stdout.write(text);
    },
    onData(listener: (chunk: string) => void): () => void {
      dataListeners.add(listener);
      return () => {
        dataListeners.delete(listener);
      };
    },
    onResize(listener: () => void): () => void {
      resizeListeners.add(listener);
      return () => {
        resizeListeners.delete(listener);
      };
    },
    close(): void {
      if (closed) return;
      closed = true;
      stdin.off("data", onData);
      process.off("SIGWINCH", onResize);
      if (!previousRaw && stdin.isTTY === true) stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write(LEAVE_ALT_SCREEN);
    },
  };
}
