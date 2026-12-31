import { zonedParts, zonedWallTimeToUtc } from "../platform/clock.ts";

export interface CronSpec {
  minutes: number[];
  hours: number[];
  daysOfMonth: number[];
  months: number[];
  daysOfWeek: number[];
  domRestricted: boolean;
  dowRestricted: boolean;
}

interface FieldBounds {
  min: number;
  max: number;
  /** Convert 7 to 0 for day-of-week. */
  sundaySeven?: boolean;
}

const FIELDS: Array<{ name: string; bounds: FieldBounds }> = [
  { name: "minute", bounds: { min: 0, max: 59 } },
  { name: "hour", bounds: { min: 0, max: 23 } },
  { name: "day-of-month", bounds: { min: 1, max: 31 } },
  { name: "month", bounds: { min: 1, max: 12 } },
  { name: "day-of-week", bounds: { min: 0, max: 7, sundaySeven: true } },
];

const MAX_SEARCH_DAYS = 8 * 366 + 2;

function fullRange(bounds: FieldBounds): number[] {
  const max = bounds.sundaySeven === true ? 6 : bounds.max;
  const values: number[] = [];
  for (let v = bounds.min; v <= max; v += 1) values.push(v);
  return values;
}

function parseField(text: string, bounds: FieldBounds): { values: number[]; error?: string } {
  const values = new Set<number>();
  const segments = text.split(",");
  if (segments.some((segment) => segment === "")) return { values: [], error: `empty list item in "${text}"` };
  const maxRaw = bounds.max;
  for (const segment of segments) {
    const [rangeText, stepText, extra] = segment.split("/");
    if (extra !== undefined) return { values: [], error: `too many "/" in "${segment}"` };
    let step = 1;
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText)) return { values: [], error: `invalid step "${stepText}"` };
      step = Number(stepText);
      if (step < 1) return { values: [], error: `step must be >= 1 in "${segment}"` };
    }
    let start: number;
    let end: number;
    if (rangeText === "*") {
      start = bounds.min;
      end = maxRaw;
    } else if (rangeText !== undefined && rangeText.includes("-")) {
      const [a, b, more] = rangeText.split("-");
      if (more !== undefined || a === undefined || b === undefined || !/^\d+$/.test(a) || !/^\d+$/.test(b)) {
        return { values: [], error: `invalid range "${rangeText}"` };
      }
      start = Number(a);
      end = Number(b);
    } else if (rangeText !== undefined && /^\d+$/.test(rangeText)) {
      const single = Number(rangeText);
      if (stepText !== undefined) {
        // "a/n" means from a to max in steps of n (vixie cron style).
        start = single;
        end = maxRaw;
      } else {
        start = single;
        end = single;
      }
    } else {
      return { values: [], error: `invalid field value "${rangeText ?? ""}"` };
    }
    if (start < bounds.min || end > maxRaw || start > end) {
      return {
        values: [],
        error: `value out of range in "${segment}" (allowed ${bounds.min}-${maxRaw})`,
      };
    }
    for (let v = start; v <= end; v += step) {
      values.add(bounds.sundaySeven === true && v === 7 ? 0 : v);
    }
  }
  return { values: [...values].sort((a, b) => a - b) };
}

export function parseCron(expression: string): { ok: true; spec: CronSpec } | { ok: false; error: string } {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    return { ok: false, error: `cron expression must have 5 fields, got ${fields.length}` };
  }
  const parsed: number[][] = [];
  for (let i = 0; i < 5; i += 1) {
    const field = FIELDS[i] as { name: string; bounds: FieldBounds };
    const result = parseField(fields[i] as string, field.bounds);
    if (result.error !== undefined) {
      return { ok: false, error: `invalid ${field.name} field "${fields[i]}": ${result.error}` };
    }
    parsed.push(result.values);
  }
  const [minutes, hours, daysOfMonth, months, daysOfWeek] = parsed as [
    number[],
    number[],
    number[],
    number[],
    number[],
  ];
  const domRestricted = daysOfMonth.length !== 31;
  const dowRestricted = daysOfWeek.length !== 7;
  return {
    ok: true,
    spec: { minutes, hours, daysOfMonth, months, daysOfWeek, domRestricted, dowRestricted },
  };
}

function dayMatches(spec: CronSpec, day: number, weekday: number): boolean {
  const dom = spec.daysOfMonth.includes(day);
  const dow = spec.daysOfWeek.includes(weekday);
  if (spec.domRestricted && spec.dowRestricted) return dom || dow;
  if (spec.domRestricted) return dom;
  if (spec.dowRestricted) return dow;
  return true;
}

/**
 * Earliest instant strictly after `after` matching the cron expression in
 * `timeZone` (system zone when empty). Returns null when nothing matches in
 * the next 8 years (e.g. Feb 30).
 */
export function computeNextRun(spec: CronSpec, after: number, timeZone?: string): number | null {
  const startMs = Math.floor(after / 60000) * 60000 + 60000;
  const startParts = zonedParts(startMs, timeZone);
  const startNaive = Date.UTC(
    startParts.year,
    startParts.month - 1,
    startParts.day,
    startParts.hour,
    startParts.minute,
  );
  const baseDay = Date.UTC(startParts.year, startParts.month - 1, startParts.day);
  for (let offset = 0; offset < MAX_SEARCH_DAYS; offset += 1) {
    const cursor = new Date(baseDay + offset * 86400000);
    const year = cursor.getUTCFullYear();
    const month = cursor.getUTCMonth() + 1;
    const day = cursor.getUTCDate();
    if (!spec.months.includes(month)) continue;
    const weekday = cursor.getUTCDay();
    if (!dayMatches(spec, day, weekday)) continue;
    for (const hour of spec.hours) {
      for (const minute of spec.minutes) {
        const naive = Date.UTC(year, month - 1, day, hour, minute);
        if (naive < startNaive) continue;
        const utc = zonedWallTimeToUtc({ year, month, day, hour, minute }, timeZone);
        if (utc === null || utc < startMs) continue;
        return utc;
      }
    }
  }
  return null;
}

export function nextRunAt(expression: string, after: number, timeZone?: string): number | null {
  const parsed = parseCron(expression);
  if (!parsed.ok) return null;
  return computeNextRun(parsed.spec, after, timeZone);
}
