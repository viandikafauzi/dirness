// /bin/bash -lc runner with a detached process group, timeout/abort killing,
// and byte-capped output capture. Used by the bash tool and cron shell jobs.

import { spawn } from "node:child_process";

export interface SpawnOptions {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  maxOutputBytes: number;
  signal?: AbortSignal;
}

export interface SpawnResult {
  exitCode: number | null;
  exitSignal: string | null;
  output: string;
  timedOut: boolean;
  aborted: boolean;
  capped: boolean;
  spawnError?: string;
}

export function runProcess(options: SpawnOptions): Promise<SpawnResult> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(options.command, options.args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
    } catch (error) {
      resolve({
        exitCode: null,
        exitSignal: null,
        output: "",
        timedOut: false,
        aborted: false,
        capped: false,
        spawnError: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let capped = false;
    const append = (chunk: Buffer): void => {
      if (total >= options.maxOutputBytes) {
        capped = true;
        return;
      }
      const remaining = options.maxOutputBytes - total;
      if (chunk.length > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        total = options.maxOutputBytes;
        capped = true;
      } else {
        chunks.push(chunk);
        total += chunk.length;
      }
    };
    child.stdout?.on("data", (chunk: Buffer) => append(chunk));
    child.stderr?.on("data", (chunk: Buffer) => append(chunk));

    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

    const killGroup = (signal: NodeJS.Signals): void => {
      const pid = child.pid;
      if (pid === undefined) return;
      try {
        process.kill(-pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          // process already gone
        }
      }
    };

    const startKill = (): void => {
      if (killTimer !== undefined) return;
      killGroup("SIGTERM");
      killTimer = setTimeout(() => {
        killGroup("SIGKILL");
      }, 2000);
    };

    const cleanup = (): void => {
      if (timeoutTimer !== undefined) clearTimeout(timeoutTimer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = (): void => {
      if (settled || aborted) return;
      aborted = true;
      startKill();
    };

    const finish = (result: SpawnResult): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      startKill();
    }, options.timeoutMs);

    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) onAbort();

    child.on("error", (error: Error) => {
      finish({
        exitCode: null,
        exitSignal: null,
        output: Buffer.concat(chunks).toString("utf8"),
        timedOut,
        aborted,
        capped,
        spawnError: error.message,
      });
    });

    child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
      finish({
        exitCode: code,
        exitSignal: signal,
        output: Buffer.concat(chunks).toString("utf8"),
        timedOut,
        aborted,
        capped,
      });
    });
  });
}
