import type { Db } from "../platform/sqlite.ts";

export interface SkillUsageEvent {
  kind: "create" | "patch" | "use";
  name: string;
  createdBy?: string;
  at: number;
}

/**
 * Collects skill_usage bumps during a turn in memory. The turn runner writes
 * them with the turn's usage rows in one transaction at turn end.
 */
export class SkillUsageTracker {
  private events: SkillUsageEvent[] = [];
  private readonly usedThisTurn = new Set<string>();
  private readonly clock: () => number;

  constructor(clock: () => number = Date.now) {
    this.clock = clock;
  }

  beginTurn(): void {
    this.usedThisTurn.clear();
  }

  /** Once per turn per skill. */
  noteUse(name: string): void {
    if (this.usedThisTurn.has(name)) return;
    this.usedThisTurn.add(name);
    this.events.push({ kind: "use", name, at: this.clock() });
  }

  noteCreate(name: string, createdBy: string): void {
    this.events.push({ kind: "create", name, createdBy, at: this.clock() });
  }

  notePatch(name: string): void {
    this.events.push({ kind: "patch", name, at: this.clock() });
  }

  takeEvents(): SkillUsageEvent[] {
    const events = this.events;
    this.events = [];
    return events;
  }
}

/** Apply usage events without opening a transaction; callers wrap when needed. */
export function applySkillUsageEvents(db: Db, events: readonly SkillUsageEvent[]): void {
  if (events.length === 0) return;
  const insertCreate = db.query(
    "INSERT INTO skill_usage (name, created_at, created_by, use_count, patch_count) VALUES (?, ?, ?, 0, 0) " +
      "ON CONFLICT(name) DO UPDATE SET created_at = excluded.created_at, created_by = excluded.created_by",
  );
  const bumpUse = db.query(
    "INSERT INTO skill_usage (name, use_count, patch_count, last_used_at) VALUES (?, 1, 0, ?) " +
      "ON CONFLICT(name) DO UPDATE SET use_count = skill_usage.use_count + 1, last_used_at = excluded.last_used_at",
  );
  const bumpPatch = db.query(
    "INSERT INTO skill_usage (name, use_count, patch_count) VALUES (?, 0, 1) " +
      "ON CONFLICT(name) DO UPDATE SET patch_count = skill_usage.patch_count + 1",
  );
  for (const event of events) {
    if (event.kind === "create") insertCreate.run(event.name, event.at, event.createdBy ?? "agent");
    else if (event.kind === "use") bumpUse.run(event.name, event.at);
    else bumpPatch.run(event.name);
  }
}

export function recordSkillUsage(db: Db, events: readonly SkillUsageEvent[]): void {
  if (events.length === 0) return;
  const write = db.transaction(() => {
    applySkillUsageEvents(db, events);
  });
  write();
}
