export interface CliIo {
  env?: NodeJS.ProcessEnv;
  out?: (line: string) => void;
  err?: (line: string) => void;
  /** Raw streamed text writer (chat assistant deltas). Defaults to process.stdout.write. */
  raw?: (text: string) => void;
  /** Line reader for the chat REPL; defaults to a shared stdin reader. */
  readLine?: (prompt: string) => Promise<string | null>;
}
