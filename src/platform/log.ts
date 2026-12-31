// Plain-line stderr logging: "<iso-ts> <level> <event> key=value ...".
// Values that match a secret are replaced before the line is written.

export type LogLevelName = "debug" | "info" | "warn" | "error";

const LEVELS: Record<LogLevelName, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(event: string, fields?: Record<string, unknown>): void;
  info(event: string, fields?: Record<string, unknown>): void;
  warn(event: string, fields?: Record<string, unknown>): void;
  error(event: string, fields?: Record<string, unknown>): void;
}

export interface LoggerOptions {
  level?: string;
  write?: (line: string) => void;
  redact?: string[];
}

function isLevel(value: string | undefined): value is LogLevelName {
  return value === "debug" || value === "info" || value === "warn" || value === "error";
}

function formatValue(value: unknown): string {
  if (typeof value === "string") {
    return /^[A-Za-z0-9_./:@+-]+$/.test(value) && value !== "" ? value : JSON.stringify(value);
  }
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value === null) return "null";
  if (value instanceof Error) return JSON.stringify(value.message);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const level: LogLevelName = isLevel(options.level) ? options.level : "info";
  const threshold = LEVELS[level];
  const write = options.write ?? ((line: string) => {
    process.stderr.write(line + "\n");
  });
  const redact = (options.redact ?? [])
    .filter((value) => value.length >= 8)
    .sort((a, b) => b.length - a.length);

  const emit = (name: LogLevelName, event: string, fields?: Record<string, unknown>): void => {
    if (LEVELS[name] < threshold) return;
    let line = `${new Date().toISOString()} ${name} ${event}`;
    if (fields !== undefined) {
      for (const [key, value] of Object.entries(fields)) {
        if (value === undefined) continue;
        line += ` ${key}=${formatValue(value)}`;
      }
    }
    for (const secret of redact) {
      if (line.includes(secret)) line = line.split(secret).join("[redacted]");
    }
    write(line);
  };

  return {
    debug: (event, fields) => emit("debug", event, fields),
    info: (event, fields) => emit("info", event, fields),
    warn: (event, fields) => emit("warn", event, fields),
    error: (event, fields) => emit("error", event, fields),
  };
}
