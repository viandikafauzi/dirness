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
