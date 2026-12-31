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

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

/** Wall-clock parts of an instant in the given IANA zone (system zone when empty). */
export function zonedParts(ms: number, timeZone?: string): ZonedParts {
  if (timeZone === undefined || timeZone === "") {
    const d = new Date(ms);
    return {
      year: d.getFullYear(),
      month: d.getMonth() + 1,
      day: d.getDate(),
      hour: d.getHours(),
      minute: d.getMinutes(),
    };
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone,
  }).formatToParts(new Date(ms));
  const pick = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((part) => part.type === type)?.value ?? "0");
  return {
    year: pick("year"),
    month: pick("month"),
    day: pick("day"),
    hour: pick("hour") % 24,
    minute: pick("minute"),
  };
}

/** Offset (ms) of the zone from UTC at the minute containing `ms`. */
function zonedOffsetMs(ms: number, timeZone?: string): number {
  const base = Math.floor(ms / 60000) * 60000;
  const p = zonedParts(base, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - base;
}

/**
 * Earliest UTC instant for a local wall-clock time in the zone, or null when
 * the time does not exist (DST gap). Handles a fall-back overlap by picking
 * the earlier instant.
 */
export function zonedWallTimeToUtc(parts: ZonedParts, timeZone?: string): number | null {
  const naive = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  if (timeZone === undefined || timeZone === "") {
    return new Date(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0, 0).getTime();
  }
  const candidates = new Set<number>();
  let guess = naive - zonedOffsetMs(naive, timeZone);
  candidates.add(guess);
  guess = naive - zonedOffsetMs(guess, timeZone);
  candidates.add(guess);
  candidates.add(guess - 3600000);
  candidates.add(guess + 3600000);
  const matches = [...candidates].filter((candidate) => {
    const p = zonedParts(candidate, timeZone);
    return (
      p.year === parts.year &&
      p.month === parts.month &&
      p.day === parts.day &&
      p.hour === parts.hour &&
      p.minute === parts.minute
    );
  });
  if (matches.length === 0) return null;
  return Math.min(...matches);
}

/** "YYYY-MM-DD" of an instant in the given zone. */
export function formatDateKey(ms: number, timeZone?: string): string {
  const p = zonedParts(ms, timeZone);
  const pad = (value: number): string => String(value).padStart(2, "0");
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/** UTC instant of local midnight `daysAgo` days before the day containing `ms`. */
export function startOfZonedDay(ms: number, timeZone?: string, daysAgo = 0): number {
  const p = zonedParts(ms, timeZone);
  const target = new Date(Date.UTC(p.year, p.month - 1, p.day - daysAgo));
  const year = target.getUTCFullYear();
  const month = target.getUTCMonth() + 1;
  const day = target.getUTCDate();
  for (let hour = 0; hour < 4; hour += 1) {
    const utc = zonedWallTimeToUtc({ year, month, day, hour, minute: 0 }, timeZone);
    if (utc !== null) return utc;
  }
  return Date.UTC(year, month - 1, day);
}
