# AGENTS.md — rules for an agent working in dirness

Written to be executed, not browsed. Follow it literally; Dika reviews the diff.

## Session start

1. Read, in order: `docs/SPEC.md`, `docs/ARCHITECTURE.md`, `docs/DECISIONS.md` (through the last
   `Dxx`), `docs/PLAN.md`, `docs/PRIOR-ART.md`. `docs/OPERATIONS.md` has the command runbook.
2. `git log --oneline | head` — the latest `feat(phase-N)` is the last finished phase; next is N+1.
3. `git status --short` — uncommitted work may be a finished phase waiting for the commit gate.
4. `export PATH="$HOME/.bun/bin:$PATH"; bun run check` before and after changes.

## Hard gates

- Never commit or push without Dika saying so in this session. When he says `commit is approved`
  (or `commit and push`), run `git add -A && COMMIT_APPROVED=1 git commit -m "feat(phase-N): ..."`.
  One commit per phase. Push only when asked.
- Never write a secret value into a committed file (config, docs, tests, logs, commit message).
  Secrets live in `~/.dirness/secrets.toml` (mode 0600) or `DIRNESS_SECRET_<NAME>` env; config holds
  the secret NAME only. `doctor` and logs list names, never values.
- No new dependency unless pure JS/TS, tiny, pinned exactly (`bun add -d --exact`). Zero runtime
  dependencies. No native build steps, no downloads at boot.
- Do not expand scope silently. Ambiguity → ask Dika (`clarify`) with options and a recommended
  default; then append the answer as the next `## Dnn` to `docs/DECISIONS.md` and patch the
  ambiguous sentence in `docs/SPEC.md`. Accepted decisions are never rewritten; supersede with a
  new entry. `docs/PLAN.md` acceptance checks must pass before the phase commit.

## Build / test / run

```bash
export PATH="$HOME/.bun/bin:$PATH"   # Bun 1.5.0, pinned in .bun-version
bun run check                        # tsc --noEmit + bun test (74 tests at the CLI milestone)
bun run build                        # bun build --compile --target=bun-linux-arm64 src/main.ts --outfile dist/dirness
./dist/dirness --version
```

- Tests use real temp SQLite via `tests/harness.ts` (`makeHarness`, `newRunner`, `bindCliSession`), the scripted
  `tests/fake-provider.ts`, and local `Bun.serve` fixtures for adapters. No live network in tests.
- `bun test` has a 5 s default per-test timeout; pass a third argument (e.g. `15000`) for the bash
  timeout/process-group test.
- Manual real turn: see `docs/OPERATIONS.md`; export the key, never put it in argv/config/docs.

## Where code goes

- `src/platform/` — the ONLY place importing `Bun.*` or `node:*` (fs, path, clock, log, timers,
  spawn, stdio, sqlite, random, hash). Everything else imports our wrappers.
- `src/types.ts` — shared message/session/tool shapes. `src/config/types.ts` — config shape + all
  defaults (`createDefaultConfig`); `config.example.toml` must load through the loader (tested).
- `src/providers/` — wire adapters, registry, retry, errors, affinity; raw `fetch`, no SDKs.
- `src/cli/` — `run.ts` (`runOneShot`, approval prompt helpers), `chat.ts` (`runChat`, `cmdChat`,
  shared line REPL), `doctor.ts`, `skills.ts`, `memory.ts`, `sessions.ts`, `grants.ts`,
  `runtime.ts` (`secretValuesFor`, `reviewProviderFor`), `io.ts`.
- `src/loop/` — `request.ts` (prompt + rendering + transcript text), `stream.ts` (event consumption),
  `tokens.ts` (estimator, budget, per-session `TokenScale`), `compact.ts` (trim/summarize/drop,
  `prepareRequest`), `run-turn.ts` (`TurnRunner`, `compactNow`, `reviewIfDue`), `events.ts`.
- `src/tools/` — one file per tool, `run-tool.ts` pipeline, `approvals.ts`, `registry.ts`, `spill.ts`,
  `validate.ts`; `createCoreTools` is the only core list (six tools built: read, write, edit, bash,
  memory, skill_manage).
- `src/skills/` — `store.ts` (scan/parse/validate/atomic writes + prompt block), `deltas.ts`
  (per-session delta notes), `usage.ts` (batchable usage events), `review.ts` (combined post-turn
  review: JSON parse + apply).
- `src/memory/` — `files.ts` (`MemoryStore`, snapshot cache, caps, `renderMemoryContext`),
  `search.ts` (FTS5 query, snippets, roles).
- `src/gateways/commands.ts` — built-in slash commands shared by interfaces (`executeSlashCommand`,
  `learnPrompt`).
- `src/sessions/store.ts` — entries/bindings/projection/title/`listSessions`; `src/sessions/usage.ts` — usage rows.
- Files around 400 lines; split on a seam. Core modules take plain values and return plain values;
  no hidden singletons except the config object, the logger, and the database handle.

## Adding a config key

1. Default in `createDefaultConfig()` (`src/config/types.ts`).
2. Type + validator in `src/config/load.ts` (`checkKeys` allowlist, type/range checks, secret-shape
   check for secret-name fields).
3. Entry + comment in `config.example.toml`.
4. Tests in `tests/config.test.ts` (example still loads; bad value names the key).
5. Behavior change → append a decision or amend the phase spec before coding.

## Adding a tool

- `src/tools/<name>.ts` exports a `Tool`: `name`, `description`, `parameters` (JSON schema subset),
  `execute(args, ctx)` returning `ToolResult`; optional `requiresApproval`, `approvalPayload`.
- Use only what `src/tools/validate.ts` supports: type/properties/required/additionalProperties/
  items/enum/minimum/maximum/minLength/maxLength/pattern. Set `additionalProperties: false`.
- Errors are `ToolResult` values (`isError: true`) — runTool never lets errors escape. Do not
  duplicate the pipeline: runTool does validate → approval gate → execute → cap/spill.
- Paths through `resolveReadablePath` / `resolveWritablePath` (realpath jail); never trust raw paths.
  Read-before-write is `ctx.reads.has(realPath)`; mark reads/writes with `ctx.reads.mark(realPath)`.
- Core tool count is pinned to eight (D04); add to `createCoreTools` only when the phase says so.
- `bash` needs `ctx.approve` when `config.tools.bash.approval === "always"`; its grant payload is
  the exact command string (`approvalPayload`). Never bypass the gate.

## Data / SQLite rules

- One file `$DIRNESS_HOME/dirness.db`: WAL, `synchronous` normal/full, `foreign_keys=ON`,
  `busy_timeout=5000`, `wal_autocheckpoint` configurable. Migrations in
  `src/platform/sqlite/migrations/NNN_*.sql`, forward-only via `PRAGMA user_version`.
- Bun sqlite: set pragmas with `db.exec("PRAGMA ...")`; read with `db.query("PRAGMA ...").get()`.
  `db.query("PRAGMA foreign_keys = ON").get()` is NOT a setter.
- Append entry + its `message_search` row in one transaction before the next model call/tool.
  Batch per-turn metadata (`usage` rows and `skill_usage` bumps) in one transaction at turn end;
  the combined review writes its own `turn_id = "review"` usage row. Tool results are never indexed.
- Large output spills to `tool-output/<sessionId>/<toolCallId>.txt` (head+tail marker in DB);
  never store blobs in SQLite. `context.tool_result_inline_chars` (20,000) is the spill boundary.
- Delete session = entries (cascade) + FTS rows + bindings pointing at it + tool-output dir;
  `usage` rows stay (plain-text session_id, D29).

## Loop / prompt invariants

- One active turn. System prompt + tool schema list frozen per process; memory/skill deltas ride
  user entries, never rebuild the prompt. Timestamp line is rendered from stored `ts`, not stored.
- User entries snapshot `MEMORY.md`/`USER.md` (mtime+size cached) and any pending skill delta note
  into `context` before the turn starts; later calls in the turn read the stored snapshot, not disk.
- Context budget: `estimate × per-session TokenScale` vs `context_window × max_context_ratio −
  max_output_tokens`. Over budget → trim old tool results (request view only) → summarize older
  entries into one `compaction` entry → on summary failure drop oldest messages for that request
  only. Original rows are never changed. Budget uses the estimate, never a provider tokenizer.
- Review counter increments once per assistant response that requests tools; it resets on any
  review attempt and after a successful `skill_manage`. Interfaces call `reviewIfDue` after
  delivering the reply (the CLI awaits it so a one-shot process does not lose the review).
- Sequential tools. Every tool failure is a `toolResult` with `isError: true`.
- `length` stop fails all calls without running them and increments the iteration counter.
- `max_tool_iterations` stores error results for the pending calls, then makes one tools-off status
  request, then stops.
- Abort stores the partial assistant message with `stopReason: "aborted"`.
- `StreamRequest.sessionId` drives `x-opencode-session` for `opencode.ai` hosts (D31).
- Rendering must stay deterministic from stored rows (prefix cache).

## Providers

- Built-in kinds: `openai`, `anthropic`. Built-in provider tables reject unknown keys; other kinds
  collect extra keys into `options` (a nested `options` table merges). No built-in profiles.
- Pre-delta retry only: 408/409/429/5xx/network, up to 3 retries (1/2/4 s), Retry-After honored
  ≤30 s; never retry after any text/tool event. Errors name the profile + HTTP status; no keys or
  headers in errors or logs.
- OpenCode hosts (`opencode.ai` or subdomain) get `x-opencode-session: <session id>` from
  `src/providers/affinity.ts`; without it opencode-go returns HTTP 400 `MissingSessionID`.

## Testing conventions

- Every behavior change gets a test that fails on the old behavior (SPEC §19). Do not mark a phase
  done on typecheck alone.
- Fakes record what the loop sends (`FakeProvider.requests`); approvals via a fake `ApprovalAsk`;
  adapters via a local HTTP server that captures request body/headers.
- Store tests use real SQLite in temp homes; never mock the DB.
- Update this file and `docs/OPERATIONS.md` when commands/conventions change.

## Benchmarking

- Runner: `bench/bench.py` (wall, direct RSS, sampled process-tree RSS, CPU, disk delta). Raw rows
  in `bench/results/YYYY-MM-DD-*.jsonl`; write-up in `docs/measurements/YYYY-MM-DD-*.md` with host,
  build, method, run count, spread.
- Same model/prompt/provider for both harnesses. A fresh `HERMES_HOME` does a one-time dependency
  install (exclude and note it). `hermes chat` leaves a gateway daemon alive; measure it separately.
- Don't benchmark while heavy jobs run. Read `docs/measurements/2026-12-31-dirness-vs-hermes.md`
  before changing the method.

## Scope don'ts

No MCP, no gateways beyond Telegram + web, no multi-user, no x86 artifacts, no auto-update, no
telemetry, no model catalog, no dollar cost (SPEC §3, D13, D22).
