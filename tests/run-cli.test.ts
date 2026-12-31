import { describe, expect, test } from "bun:test";
import { parseRunArgs, runOneShot } from "../src/cli/run.ts";
import { createLogger } from "../src/platform/log.ts";
import { getBinding, getSession } from "../src/sessions/store.ts";
import { makeHarness } from "./harness.ts";

describe("cli run", () => {
  test("parseRunArgs handles flags", () => {
    expect(parseRunArgs(["hello", "world"])).toEqual({
      ok: true,
      value: { session: "default", newSession: false, prompt: "hello world" },
    });
    expect(parseRunArgs(["--new", "--session", "work", "do it"])).toEqual({
      ok: true,
      value: { session: "work", newSession: true, prompt: "do it" },
    });
    expect(parseRunArgs(["--yolo", "x"])).toEqual({
      ok: true,
      value: { session: "default", newSession: false, yolo: true, prompt: "x" },
    });
    expect(parseRunArgs(["--session=other", "x"]).ok).toBe(true);
    expect(parseRunArgs([]).ok).toBe(false);
    expect(parseRunArgs(["--bogus", "x"]).ok).toBe(false);
    expect(parseRunArgs(["--session"]).ok).toBe(false);
  });

  test("runOneShot binds cli:<id>, prints the final text, and --new starts a fresh session", async () => {
    const h = await makeHarness();
    try {
      const logger = createLogger({ level: "error", write: () => undefined });
      const lines: string[] = [];
      const errors: string[] = [];
      const base = {
        db: h.db,
        config: h.config,
        paths: h.paths,
        logger,
        provider: h.provider,
        ask: async () => "allow_once" as const,
        modelLimits: h.modelLimits,
        out: (line: string) => lines.push(line),
        err: (line: string) => errors.push(line),
        session: "default",
        newSession: false,
      };

      h.provider.enqueueText("hello cli");
      const code = await runOneShot({ ...base, prompt: "hi" });
      expect(code).toBe(0);
      expect(lines).toEqual(["hello cli"]);
      expect(errors).toEqual([]);
      const firstSession = getBinding(h.db, "cli:default");
      expect(firstSession).toBeDefined();

      h.provider.enqueueText("second");
      await runOneShot({ ...base, prompt: "again" });
      expect(getBinding(h.db, "cli:default")).toBe(firstSession);

      h.provider.enqueueText("fresh");
      await runOneShot({ ...base, prompt: "new", newSession: true });
      const freshSession = getBinding(h.db, "cli:default");
      expect(freshSession).not.toBe(firstSession);
      expect(getSession(h.db, firstSession ?? "")).toBeDefined();
      expect(h.provider.requests).toHaveLength(3);
    } finally {
      await h.cleanup();
    }
  });
});
