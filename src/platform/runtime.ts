export function runtimeArch(): string {
  return process.arch;
}

export function bunVersion(): string {
  return Bun.version;
}
