export function nowMs(): number {
  return Date.now();
}

export function isoNow(): string {
  return new Date().toISOString();
}

/** "YYYY-MM-DD HH:MM" in the given IANA zone, or the system zone when empty. */
export function formatTimestamp(ms: number, timeZone?: string): string {
  const options: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  };
  if (timeZone !== undefined && timeZone !== "") options.timeZone = timeZone;
  const parts = new Intl.DateTimeFormat("en-US", options).formatToParts(new Date(ms));
  const pick = (type: Intl.DateTimeFormatPartTypes): string =>
    parts.find((part) => part.type === type)?.value ?? "";
  return `${pick("year")}-${pick("month")}-${pick("day")} ${pick("hour")}:${pick("minute")}`;
}

/** The IANA name for a configured zone, falling back to the system zone. */
export function resolvedTimeZone(timeZone?: string): string {
  if (timeZone !== undefined && timeZone !== "") return timeZone;
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}
