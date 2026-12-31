export type SkillDeltaOp = "+" | "~" | "-";

interface RecordedDelta {
  op: SkillDeltaOp;
  name: string;
}

/**
 * In-memory log of skill-index changes per process. Each session gets the
 * consolidated note once on its next user entry, then the marker advances
 * (D29). A session created later in the process also gets the note because
 * its prompt was built before the change.
 */
export class SkillDeltaLog {
  private readonly changes: RecordedDelta[] = [];
  private readonly delivered = new Map<string, number>();

  record(op: SkillDeltaOp, name: string): void {
    this.changes.push({ op, name });
  }

  pendingFor(sessionId: string): string | null {
    const from = this.delivered.get(sessionId) ?? 0;
    if (from >= this.changes.length) return null;
    const slice = this.changes.slice(from);
    this.delivered.set(sessionId, this.changes.length);
    const consolidated = new Map<string, SkillDeltaOp>();
    for (const change of slice) consolidated.set(change.name, change.op);
    const parts: string[] = [];
    for (const [name, op] of consolidated) parts.push(`${op}${name}`);
    return `[skills index changed: ${parts.join("; ")}]`;
  }
}
