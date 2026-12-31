import type { SessionReads } from "../types.ts";

/** In-process read-before-write tracking, one set of real paths per session. */
export class ReadTracker {
  private readonly sets = new Map<string, Set<string>>();

  forSession(sessionId: string): SessionReads {
    return {
      has: (realPath: string): boolean => this.sets.get(sessionId)?.has(realPath) ?? false,
      mark: (realPath: string): void => {
        let set = this.sets.get(sessionId);
        if (set === undefined) {
          set = new Set<string>();
          this.sets.set(sessionId, set);
        }
        set.add(realPath);
      },
    };
  }
}
