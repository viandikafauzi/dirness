export function runtimeArch(): string {
  return process.arch;
}

export function runtimePlatform(): string {
  return process.platform;
}

/** Absolute path of the running executable (the installed binary, or bun under source runs). */
export function executablePath(): string {
  return process.execPath;
}

/** Command and args that launch a fresh copy of this program. */
export function selfCommand(): { command: string; args: string[] } {
  const exec = process.execPath;
  const name = exec.split("/").pop() ?? exec;
  const sourceRun = name === "bun" || name.startsWith("bun");
  return { command: exec, args: sourceRun ? process.argv.slice(1) : process.argv.slice(2) };
}

export function bunVersion(): string {
  return Bun.version;
}
