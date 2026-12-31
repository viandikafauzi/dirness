import * as readline from "node:readline";

/** Ask one line on stderr and read the answer from stdin. Null on EOF. */
export function askLine(promptText: string): Promise<string | null> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stderr,
      terminal: process.stdin.isTTY === true,
    });
    let done = false;
    const finish = (value: string | null): void => {
      if (done) return;
      done = true;
      rl.close();
      resolve(value);
    };
    rl.on("close", () => finish(null));
    rl.question(promptText, (answer) => finish(answer));
  });
}

export interface LineReader {
  /** Show `promptText` (when given) and resolve the next line; null on EOF. */
  nextLine(promptText?: string): Promise<string | null>;
  close(): void;
}

/**
 * One shared stdin line reader so the REPL and approval prompts take turns on
 * the same input without competing readline interfaces.
 */
export function createLineReader(options: {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
} = {}): LineReader {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stderr;
  const rl = readline.createInterface({
    input,
    output,
    terminal: (input as { isTTY?: boolean }).isTTY === true,
  });
  const queued: string[] = [];
  let waiter: ((value: string | null) => void) | null = null;
  let closed = false;

  rl.on("line", (line: string) => {
    if (waiter !== null) {
      const resolve = waiter;
      waiter = null;
      resolve(line);
    } else {
      queued.push(line);
    }
  });
  rl.on("close", () => {
    closed = true;
    if (waiter !== null) {
      const resolve = waiter;
      waiter = null;
      resolve(null);
    }
  });

  return {
    nextLine(promptText?: string): Promise<string | null> {
      if (promptText !== undefined && promptText !== "") output.write(promptText);
      if (queued.length > 0) return Promise.resolve(queued.shift() as string);
      if (closed) return Promise.resolve(null);
      return new Promise((resolve) => {
        waiter = resolve;
      });
    },
    close(): void {
      rl.close();
    },
  };
}
