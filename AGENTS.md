# AGENTS.md — rules for an agent working in dirness

## Session start

1. Read, in order: `docs/SPEC.md`, `docs/ARCHITECTURE.md`, `docs/DECISIONS.md` (through the last
   `Dxx`), `docs/PLAN.md`, `docs/PRIOR-ART.md`. `docs/OPERATIONS.md` has the command runbook and
   `docs/INSTALL.md` the Pi install guide.
2. `git log --oneline | head` — the latest `feat(phase-N)` is the last finished phase. Phases 0–11
   are complete; further work is fixes, measurements, or a new phase only when SPEC/PLAN changes.
3. `git status --short` — uncommitted work may be a finished phase waiting for the commit gate.
4. `export PATH="$HOME/.bun/bin:$PATH"; bun run check` before and after changes.

## Hard gates

- Never write a secret value into a committed file (config, docs, tests, logs, commit message).
  Secrets live in `~/.dirness/secrets.toml` (mode 0600) or `DIRNESS_SECRET_<NAME>` env; config holds
  the secret NAME only. `doctor` and logs list names, never values.
- No new dependency unless pure JS/TS, tiny, pinned exactly (`bun add -d --exact`). Zero runtime
  dependencies. No native build steps, no downloads at boot.
- Do not expand scope silently. Ambiguity → ask user (`clarify`) with options and a recommended
  default; then append the answer as the next `## Dnn` to `docs/DECISIONS.md` and patch the
  ambiguous sentence in `docs/SPEC.md`. Accepted decisions are never rewritten; supersede with a
  new entry. `docs/PLAN.md` acceptance checks must pass before the phase commit.

## Build / test / run

```bash
export PATH="$HOME/.bun/bin:$PATH"   # Bun 1.5.0, pinned in .bun-version
bun run check                        # tsc --noEmit + bun test (178 pass)
bun run build                        # arm64: bun build --compile --target=bun-linux-arm64 src/main.ts --outfile dist/dirness
bun build --compile src/main.ts --outfile dist/dirness-host  # x86 dev smoke build; never shipped
./dist/dirness-host --version
DIRNESS_HOME=~/.dirness ./dist/dirness-host doctor              # read-only checks
DIRNESS_HOME=~/.dirness ./dist/dirness-host doctor --network    # provider + Telegram checks
sh install.sh --help                 # installer; the curl one-liner serves the same script
```

- The arm64 binary cannot run on an x86 dev box; use `dist/dirness-host` for local compiled-binary
  smoke tests (`serve`, `doctor`, `--version`). `dist/` and `node_modules/` are gitignored.
- Tests use real temp SQLite via `tests/harness.ts` (`makeHarness`, `newRunner`, `bindCliSession`),
  the scripted `tests/fake-provider.ts`, and local `Bun.serve` fixtures for adapters, Telegram,
  web, and doctor network checks. No live network in tests.
- `bun test` has a 5 s default per-test timeout; pass a third argument (e.g. `15000`) for the bash
  timeout/process-group test and slow gateway tests.
- Manual real turn: see `docs/OPERATIONS.md`; export the key, never put it in argv/config/docs.
- Installed Pi verification: `scripts/pi-verify.sh`; Pi measurements: `bench/measure-pi.py`
  (pending result file `docs/measurements/2026-12-31-pi-serve.md`).
- `install.sh` is the single-liner installer (POSIX sh, no prompts, arm64 only). It downloads the
  latest GitHub Release assets `dirness-linux-arm64`, its `.sha256`, and `config.example.toml`,
  verifies the checksum, installs to `$DIRNESS_INSTALL_DIR` (default `~/.local/bin`), and creates
  missing `~/.dirness/config.toml` and `secrets.toml` without overwriting. `tests/install.test.ts`
  drives it against local `Bun.serve` fixtures and PATH shims. Release: push a `v*` tag matching
  `package.json`; `.github/workflows/release.yml` runs `bun run check`, builds arm64, and publishes
  the release assets. Never publish an x86 asset (D01, D42).

## Where code goes

- `install.sh` — single-liner installer. `.github/workflows/release.yml` — tag-triggered release build
  and publish. `tests/install.test.ts` — installer behavior tests.

- `src/config/` — `types.ts` (defaults), `load.ts` (strict validation), `secrets.ts`,
  `home.ts`, `toml.ts`, `toml-edit.ts` (`patchTomlRaw`, line patcher preserving comments),
  `edit.ts` (`EDITABLE_SETTINGS`, `setConfigValue` for `/config`), `edit-types.ts`.
- `src/platform/` — the ONLY place importing `Bun.*` or `node:*` (fs, path, clock, log, timers,
  spawn, stdio, terminal (`openRawTerminal`, `terminalSize`, raw mode/alt screen/SIGWINCH),
  sqlite, random (`newId`, `randomBytesBase64`), hash, `http.ts` for `Bun.serve` + embedded `web/`
  text assets). Everything else imports our wrappers.
- `src/types.ts` — shared message/session/tool shapes. `src/config/types.ts` — config shape + all
  defaults (`createDefaultConfig`); `config.example.toml` must load through the loader (tested).
- `src/providers/` — wire adapters, registry, retry, errors, affinity, `network.ts` (doctor
  reachability + Telegram `getMe`); raw `fetch`, no SDKs.
- `src/cli/` — `run.ts` (`runOneShot`, approval prompt helpers), `chat.ts` (`runChat`, `cmdChat`;
  TUI on a TTY, line REPL otherwise), `chat-runtime.ts` (shared `ChatRuntime`),
  `tui.ts`/`tui-render.ts`/`keys.ts` (TUI state, pure renderer, key parser), `setup.ts`
  (`ensureServeSetup` for interactive `serve`), `serve.ts` (`cmdServe`, `parseServeArgs`),
  `doctor.ts`, `skills.ts`, `memory.ts`, `sessions.ts`, `grants.ts`, `runtime.ts`
  (`secretValuesFor`, `reviewProviderFor`), `io.ts`.
- `src/serve.ts` — `startServe` boot wiring: config/secrets/dirs/SQLite, expiry, logger,
  extensions, providers, `TurnRunner` + `TurnService`, scheduler, Telegram, web, ready line, stop.
- `src/loop/` — `request.ts` (prompt + rendering + transcript text), `stream.ts` (event consumption),
  `tokens.ts` (estimator, budget, per-session `TokenScale`), `compact.ts` (trim/summarize/drop,
  `prepareRequest`), `helpers.ts` (`runHelpers` for `delegate`), `run-turn.ts` (`TurnRunner`,
  `compactNow`, `reviewIfDue`, `emitSessionEnd`), `events.ts`.
- `src/tools/` — one file per tool, `run-tool.ts` pipeline (validate → approval gate → execute →
  before/after tool hooks → cap/spill), `approvals.ts`, `registry.ts`, `spill.ts`, `validate.ts`;
  `createCoreTools` and `CORE_TOOL_NAMES` are the only core list (eight tools built: `read`,
  `write`, `edit`, `bash`, `memory`, `skill_manage`, `delegate`, `schedule`, D04).
- `src/skills/` — `store.ts` (scan/parse/validate/atomic writes + prompt block), `deltas.ts`
  (per-session delta notes), `usage.ts` (batchable usage events), `review.ts` (combined post-turn
  review: JSON parse + apply).
- `src/memory/` — `files.ts` (`MemoryStore`, snapshot cache, caps, `renderMemoryContext`),
  `search.ts` (FTS5 query, snippets, roles).
- `src/cron/` — `expr.ts` (5-field cron parse + timezone next-run, DST gaps skipped), `store.ts`
  (job CRUD/validation), `scheduler.ts` (one timer capped at 60 s, missed runs skipped), `jobs.ts`
  (prompt/shell runners, shell output in `tool-output/cron/`).
- `src/extensions/` — `api.ts` (`ExtApi`, hooks, commands), `hooks.ts` (ordered dispatch,
  block/override, failures ignored + logged), `loader.ts` (`<extensions.dir>/<name>/index.{ts,js}`
  sorted, factory isolation, core-tool/reserved-command/provider collision skips).
- `src/gateways/` — `commands.ts` (built-in slash commands shared by interfaces), `turn-service.ts`
  (single active turn + FIFO queue max 10, `QueueFullError`, `shutdown`), `router.ts` (approval +
  delivery routing by chat key), `telegram.ts` (long poll, allowlist, chunking, typing, inline
  approvals, callback queries, `/approve` `/deny`), `web.ts` (bearer auth, NDJSON stream, approvals,
  sessions/skills/memory/usage, delete session).
- `web/` — `index.html`, `app.js`, `style.css` (vanilla JS five views; no external URLs; embedded
  through `src/platform/http.ts` text imports).
- `src/sessions/store.ts` — entries/bindings/projection/title/`listSessions`; `src/sessions/usage.ts` — usage rows.
- Files around 400 lines; split on a seam. Core modules take plain values and return plain values;
  no hidden singletons except the config object, the logger, and the database handle.

## Adding a config key

1. Default in `createDefaultConfig()` (`src/config/types.ts`).
2. Type + validator in `src/config/load.ts` (`checkKeys` allowlist, type/range checks, secret-shape
   check for secret-name fields). `[extensions]` is the one open-key section: `enabled`/`dir` are
   reserved and any other key must be a per-extension table kept in `config.extensions.settings`
   (do not apply `checkKeys` there).
3. Entry + comment in `config.example.toml`.
4. Tests in `tests/config.test.ts` (example still loads; bad value names the key).
5. Behavior change → append a decision or amend the phase spec before coding.

## Adding a tool

- `src/tools/<name>.ts` exports a `Tool`: `name`, `description`, `parameters` (JSON schema subset),
  `execute(args, ctx)` returning `ToolResult`; optional `requiresApproval`, `approvalPayload`.
- Use only what `src/tools/validate.ts` supports: type/properties/required/additionalProperties/
  items/enum/minimum/maximum/minLength/maxLength/pattern. Set `additionalProperties: false`.
- Errors are `ToolResult` values (`isError: true`) — runTool never lets errors escape. Do not
  duplicate the pipeline: runTool does validate → approval gate → execute → hooks → cap/spill.
- Paths through `resolveReadablePath` / `resolveWritablePath` (realpath jail); never trust raw paths.
  Read-before-write is `ctx.reads.has(realPath)`; mark reads/writes with `ctx.reads.mark(realPath)`.
- Core tool count is pinned to eight (D04); add to `createCoreTools` only when the phase says so.
  Extension tools (``ExtApi.tools``) may not register a core name (`CORE_TOOL_NAMES`), are
  appended after the core eight in schema order, and are never exposed to `delegate` helpers
  (helpers get only `read`/`write`/`edit`/`bash`).
- `bash` needs `ctx.approve` when `config.tools.bash.approval === "always"`; the approval gate
  passes `scope = realpath(workspace)` and an `always` decision stores a directory-scoped grant for
  that tool in that workspace (D45; bash/schedule/skill delete/helper bash share the rule).
  `--yolo` (`TurnRunner` option) short-circuits the gate with no rows or grants. Never bypass the
  gate otherwise.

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
- Delete session = entries (cascade) + FTS rows + bindings pointing at it + tool-output dir
  (web DELETE also removes the folder); `usage` rows stay (plain-text session_id, D29).
- `meta.telegram_offset` persists the Telegram getUpdates offset across restarts.
- `doctor` is read-only: `inspectDatabase` opens readonly and runs `PRAGMA integrity_check`,
  `PRAGMA foreign_key_check`, row counts, job counts; never create files/dirs in doctor.

## Loop / prompt invariants

- One active turn. System prompt + tool schema list frozen per process; memory/skill deltas ride
  user entries, never rebuild the prompt. Timestamp line is rendered from stored `ts`, not stored.
- `TurnService` owns the process-wide active turn and FIFO queue (max 10); bindings resolve when a
  message arrives, so `/new` affects only later messages and queued entries keep their session
  (D29). `/stop` aborts only the active turn for that chat; `/compact` refuses while its session is
  active. Shutdown aborts the active turn and waits up to 4 s for the partial message before
  closing SQLite.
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
- `agent.thinking` (`off|low|medium|high`) rides `StreamRequest.thinking` only when not `off`:
  OpenAI-compatible sends `reasoning_effort`, Anthropic sends enabled `thinking` with a clamped
  `budget_tokens` (D46). Compaction and review calls omit it.
- `length` stop fails all calls without running them and increments the iteration counter.
- `max_tool_iterations` stores error results for the pending calls, then makes one tools-off status
  request, then stops.
- Abort stores the partial assistant message with `stopReason: "aborted"`.
- `StreamRequest.sessionId` drives `x-opencode-session` for `opencode.ai` hosts (D31).
- Rendering must stay deterministic from stored rows (prefix cache).

## Providers

- Built-in kinds: `openai`, `anthropic`. Built-in provider tables reject unknown keys; other kinds
  collect extra keys into `options` (a nested `options` table merges). No built-in profiles.
  Extension provider kinds cannot reuse `openai`/`anthropic` or an earlier extension's kind.
- Pre-delta retry only: 408/409/429/5xx/network, up to 3 retries (1/2/4 s), Retry-After honored
  ≤30 s; never retry after any text/tool event. Errors name the profile + HTTP status; no keys or
  headers in errors or logs.
- OpenCode hosts (`opencode.ai` or subdomain) get `x-opencode-session: <session id>` from
  `src/providers/affinity.ts`; without it opencode-go returns HTTP 400 `MissingSessionID`.
- `doctor --network`: `GET <base>/models` with profile auth headers (2xx/3xx/404/405 reachable;
  401/403/5xx/network fail); Telegram `getMe` when enabled. Tokens/keys sanitized out of errors.

## Gateways / extensions / serve invariants

- Gateways share `TurnService`; approval and delivery routing goes through `GatewayRouter` by chat
  key (`tg:*` → Telegram, `web:*` → web). No chat key (cron job without delivery chat) or unknown
  interface logs and denies. Cron prompt turns submit with `sessionId = cron_<jobId>` and
  `chatKey = job.chatKey` (explicit null when absent).
- Telegram: raw Bot API, private chats from `allow_users` only, plain chunked replies ≤4000 chars,
  typing every 4 s on `turn_start`..`turn_end`, inline approval buttons with exact labels
  (`Allow once`, `Always allow`, `Deny`), callback answers, shared slash commands + `/approve`
  `/deny`; approval message shows `dir: <scope>` and is edited in place on decision/timeout/abort
  (`editMessageText`, keyboard removed; D49). Never log or include the bot token in errors.
- `dirness serve` on a TTY runs `ensureServeSetup` first: prompts only for missing provider key,
  web token (generated), Telegram token (getMe) and `allow_users` (getUpdates or typed id), writing
  config/secrets at 0600; `--setup` forces the Telegram prompt; non-TTY keeps exit 2 (D48).
- Shared slash commands include `/config [key] [value]`: persists via `config.toml` patch (0600)
  and mutates live config (model, context_window, max_output_tokens, thinking, bash approval; D47).
  TUI `/config` opens the settings panel.
- Web: static assets without auth; every `/api/*` route checks `Authorization: Bearer <token>`
  before routing. `POST /api/chat` streams NDJSON `TurnEvent` lines plus `approval_request` and
  stays open until `turn_end`; approvals wait for `POST /api/approvals/:id`. No web push delivery
  for cron when no stream is open (logs `web_deliver_no_stream`).
- Extensions: failures discard staged registrations and log `extension_failed`; duplicate core
  tools/commands/provider kinds log and skip. Hooks run in registration order; `beforeToolCall` can
  block before approval/execution; `afterToolCall` can override content/isError; handler throws log
  `hook_failed` and are ignored. `api.config` is the frozen `[extensions.<name>]` table.
- `serve` boot order: config → secrets (enabled gateway secrets required, exit 2) → dirs → SQLite →
  expire approvals → logger → extensions → providers → runner/service → scheduler → Telegram →
  web → one ready line (`dirness <version> ready port=<p|-> telegram=<on|off> web=<on|off>
  skills=<N> extensions=<N> jobs=<N>`) → SIGTERM/SIGINT shutdown (exit 0).

## Testing conventions

- Every behavior change gets a test that fails on the old behavior (SPEC §19). Do not mark a phase
  done on typecheck alone.
- Fakes record what the loop sends (`FakeProvider.requests`); approvals via a fake `ApprovalAsk`;
  adapters, Telegram, web, and doctor network via local `Bun.serve` fixtures that capture
  path/body/headers. `tests/tui.test.ts` drives `TuiSession` with key chunks and captures rendered
  frames (pure `renderTui` assertions too); `tests/setup.test.ts` drives `ensureServeSetup` against
  a `getMe`/`getUpdates` fixture; `tests/config-edit.test.ts` covers the TOML patch and live
  config/secrets writes. Store tests use real SQLite in temp homes; never mock the DB. `doctor` tests
  assert it creates nothing and reports integrity/foreign keys/rows/size/skills/extensions/jobs.
- Update this file and `docs/OPERATIONS.md` when commands/conventions change; update
  `docs/INSTALL.md` for deployment changes and append a `Dnn` for defaults.

## Benchmarking

- Runner: `bench/bench.py` (wall, direct RSS, sampled process-tree RSS, CPU, disk delta). Raw rows
  in `bench/results/YYYY-MM-DD-*.jsonl`; write-up in `docs/measurements/YYYY-MM-DD-*.md` with host,
  build, method, run count, spread.
- Always-on Pi measurements: `bench/measure-pi.py` (cold start, idle RSS/CPU/context switches,
  per-turn RSS/write_bytes/DB growth over web chat turns). Results go to
  `docs/measurements/2026-12-31-pi-serve.md`; it is explicitly pending until run on the Pi — do not
  invent numbers.
- Same model/prompt/provider for both harnesses. A fresh `HERMES_HOME` does a one-time dependency
  install (exclude and note it). `hermes chat` leaves a gateway daemon alive; measure it separately.
- Don't benchmark while heavy jobs run. Read `docs/measurements/2026-12-31-dirness-vs-hermes.md`
  before changing the method.

## Scope don'ts

No MCP, no gateways beyond Telegram + web, no multi-user, no x86 artifacts, no auto-update, no
telemetry, no model catalog, no dollar cost (SPEC §3, D13, D22).
