# dirness — Build plan

Each phase ends with its acceptance check passing, the docs/tests updated, and one commit (`feat(phase-N): ...`). Do not start the next phase before the check passes. Any decision change is a new entry in `docs/DECISIONS.md` first.

Sources of truth: `docs/SPEC.md` (behavior), `docs/ARCHITECTURE.md` (layout), `docs/DECISIONS.md` (choices).

## Phase 0 — Scaffold, config, secrets, diagnostic shell

Scope:
- `bun init` style scaffold: `package.json` (exact pinned deps; expect zero runtime deps beyond Bun built-ins), `tsconfig.json` strict, `.bun-version` matching the dev Bun, `bun test` script, `check` script (typecheck + tests).
- `src/main.ts` argv dispatch stub, `src/config/load.ts` (TOML parse, defaults, unknown key errors, secret-shape rejection), `src/config/secrets.ts` (env then `secrets.toml`, 0600 check).
- `src/platform/`: fs helpers, clock, log, timers wrapper; `DIRNESS_HOME` resolution and directory creation.
- `config.example.toml` copied into repo and kept in sync with the loader.
- `dirness --version`, `dirness doctor` (version, arch, Bun version, config validity, dir existence, secret names present).

Acceptance check:
- `bun test` passes with config tests: defaults, unknown key names the file and key, secret-looking value in a secret-name field rejected, bad secrets file mode refused.
- `bun run check` passes.
- `bun build --compile --target=bun-linux-arm64 src/main.ts --outfile dist/dirness` produces a binary; `dist/dirness --version` runs.
- Commit: `feat(phase-0): scaffold config, secrets, doctor`.

## Phase 1 — Types, SQLite schema, sessions, loop, core tools

Scope:
- `src/types.ts` with the shapes in ARCHITECTURE § 3.
- `src/platform/sqlite.ts`: open with WAL, busy timeout, foreign keys, `synchronous = NORMAL`, `wal_autocheckpoint = 512`, `user_version` migration runner; `001_init.sql` with every table in SPEC § 12.1 (all tables up front, including memory/search/cron/approval/grant/usage, so later phases add behavior not schema churn; new columns go in later migrations).
- `src/sessions/store.ts`: create session, append entry in a transaction (entry + search row for user/assistant text), load branch projection, bindings get/set/delete, `/new` semantics.
- `src/tools/`: `read`, `write`, `edit`, `bash` with jail, read-before-write, atomic writes, env allowlist, timeout, output cap, spill file.
- `src/tools/run-tool.ts`: validate → before hook seam (no extensions yet) → approval gate (CLI stdin prompt for now; grants table) → execute → after hook seam → cap/spill.
- `src/loop/run-turn.ts` + `request.ts`: system prompt stub with identity + tool rules (skills block empty until Phase 4), request build, provider event consumption from a scripted fake.
- `src/providers/types.ts`, `tests/fake-provider.ts` (records requests, plays scripted turns: text, tool calls, errors, aborts).
- `src/cli/run.ts` one-shot over `cli:default`; `src/gateways/commands.ts` stub.

Acceptance check (tests with fake provider + temp home + real SQLite):
- Scripted turn `write` → `read` → final text writes the file, stores 5+ entries in order with parent chain and seq, and the next `run` on the same session resumes with the prior transcript in the request.
- Request recorded by the fake provider contains: fixed system prompt, the four frozen tool schemas, user entry rendered with timestamp.
- `read` outside allowed roots refused; `write` to existing unread file refused; `edit` with zero/two matches refused; `bash` runs with allowlisted env (assert a secret env var is absent), timeout kills the process group.
- `bash` approval: deny → `isError` tool result, loop continues; `always` grant skips the next identical command; different command asks again.
- `length` stop with tool calls runs none and returns error results per call; `max_tool_iterations` path makes one tools-off call.
- Abort mid-stream stores partial assistant text with `stopReason: "aborted"`.
- SQLite pragmas after open: `journal_mode=wal`, `synchronous=1` (normal), `foreign_keys=1`, `wal_autocheckpoint=512`; a temp-home config override changes the checkpoint and synchronous values.
- Commit: `feat(phase-1): sqlite sessions, loop, core tools`.

## Phase 2 — Real providers, streaming, retries

Scope:
- `src/providers/sse.ts` shared SSE reader; `openai.ts`, `anthropic.ts` with streaming deltas, tool-call argument assembly, finish mapping, usage extraction.
- `src/providers/retry.ts`: pre-delta retry with backoff and Retry-After; no retry after first delta.
- `src/providers/registry.ts`: `openai` and `anthropic` built-ins (extension registration arrives Phase 8).
- Usage rows written per provider call.

Acceptance check:
- Unit tests against a local fake HTTP server (not the fake Provider) prove both adapters parse SSE fixtures: text deltas, streamed tool-call JSON fragments, finish reasons, usage; Anthropic system block has one cache_control by default.
- A fake server returns 429 with `Retry-After: 0`, then success: one retry, turn completes. 500 three times: turn ends with readable error naming the profile. Error after a text delta: no retry, partial text stored.
- Usage rows are written at turn end in the batched metadata transaction (one row per provider call), not per provider call in flight; a fake provider reports usage and the `usage` table rows match.
- One manual smoke against a real provider key outside tests; note provider/model in commit body (no secrets).
- Commit: `feat(phase-2): openai and anthropic streaming adapters`.

## Phase 3 — Context, compaction, tool output in request

Scope:
- `src/loop/tokens.ts`: estimator + scale tracking from reported usage.
- `src/loop/compact.ts`: request-view tool-result trim; summary call (no tools); append `compaction` entry; projection starts at summary + `firstKeptEntryId`; failure path drops oldest for that request only.
- Tool output inline cap and spill already present from Phase 1; finish the spill format (head/tail + path + sizes) and `read` access to active session spills.
- `/compact` behavior at the CLI/command layer.

Acceptance check (fake provider):
- Feed a long scripted history above budget: compaction entry row exists, next request starts with summary block then kept tail; original rows untouched; a second request does not re-summarize; compaction failure makes the over-budget request still go out with dropped oldest messages and logs.
- A bash result over the inline cap yields head+tail marker with path and measured size; `read` of that path works; nothing is silently empty.
- Scale: fake provider reports input tokens twice the estimate; effective budget uses 2x; restart resets scale.
- Commit: `feat(phase-3): compaction, token budget, tool output caps`.

## Phase 4 — Skills

Scope:
- `src/skills/store.ts`: scan/parse/validate/index; atomic create/patch/delete; read-before-write (check session read set or created-this-session); description/name/body validation; frontmatter written; `pin` honored.
- `src/tools/skill-manage.ts` wired into registry and schema list; delete approval.
- Skills block in the frozen system prompt; delta notes queued on changes and attached to next user entry; `skill_usage` updates on read of skill path and on writes.
- CLI `dirness skills list|show`.

Acceptance check:
- Fake provider calls `skill_manage create`: file exists with frontmatter, next session system prompt includes name/description/path (not body), body loads via `read`.
- Patch without a prior `read` refused; after `read` accepted; description >60 chars refused; duplicate create refused; create invalid name refused.
- Delete asks approval; denied → skill stays.
- Creating a skill mid-session queues `[skills index changed: +name]` on the next user entry and does not change the system prompt of the current session.
- `skill_usage` row shows use/patch counts; `read` of skill body bumps use once per turn.
- Commit: `feat(phase-4): skills store, tool, prompt index`.

## Phase 5 — Memory, FTS5 search, combined review

Scope:
- `src/memory/files.ts`: MEMORY.md/USER.md read, add/replace/remove with exact-match rules and caps (2200/1375 defaults); caps configurable; atomic writes.
- `src/memory/search.ts`: `memory_search` query over `message_search` FTS5 with BM25, limit default 5 max 20, returns session id, entry id, ts, role, snippet; `deleteSession` cleanup.
- `src/tools/memory.ts`: actions add/replace/remove/search; secret-value refusal.
- Memory snapshot in request: at user turn store `context` with rendered MEMORY.md/USER.md + skill delta; request builder renders context before timestamp + text.
- `src/skills/review.ts`: combined review call with no tools, JSON output, apply valid skill ops via skill store and memory ops via memory files; caps; user-skill protection; counters; `/learn` forcing; configured provider/model; failure logging.
- CLI command to print memory files (for tests/doctor).

Acceptance check:
- User message request contains `## MEMORY.md` / `## USER.md` snapshot; a memory add during turn N appears in turn N+1 user context, not in turn N, and the stored older rendered messages do not change (prefix stays stable).
- `memory` add past cap refused with both numbers; replace zero/two matches refused; remove exact once accepted.
- `memory search` returns the seeded past message with snippet and session id. FTS rows exist for user and assistant text, not tool results. Deleting session removes its FTS rows.
- Combined review test: fake provider returns one skill create + one memory add; both applied; counter resets. Returns a patch to a `created_by: user` skill: skipped unless `allow_patch_user_skills`; `pin: true` skipped. Invalid JSON / over-cap op logged, no crash.
- `/learn` marks review due even when the counter is below the threshold.
- Commit: `feat(phase-5): memory tool, FTS5 search, combined review`.

## CLI mode milestone (phases 0–5 complete)

Scope:
- `dirness chat [--session <id>]`: line REPL over one `TurnRunner` (`cli:chat` by default). Streams assistant text to stdout; banner, prompt, tool lines (`[tool] name {args}` preview), errors, and approval prompts on stderr; one shared stdin line reader for the REPL and approvals.
- Shared built-in slash commands in `src/gateways/commands.ts`: `/new`, `/compact`, `/stop`, `/status`, `/skills`, `/learn <text>`, plus `/title [text]`, `/help`, and `/exit`/`/quit` in chat.
- Sessions: `dirness sessions list` (id, source, kind, entries, bytes, last activity, binding, title), `sessions delete <id>` (also removes the tool-output folder), `sessions rename <id> <title>`. Titles start from the first user line and can be replaced.
- `dirness grants list|revoke <key|all>`, `dirness memory show`.
- `dirness run` awaits the combined review after printing so a one-shot process does not lose it.

Acceptance check:
- Chat: a plain line runs a turn and streams text; the session title is its first line; `/status` shows model, session, title, turn, queue, skills, jobs, version.
- `/title` sets and shows the title; `/new` removes the binding and the next message starts a new titled session; `/help`, unknown commands, and `/stop` answer with no model call.
- A bash tool call prompts for approval through the same line reader; `y` runs it, `a` stores a grant and the next identical call skips the prompt; `grants list` / `grants revoke` show and remove it.
- `/skills` lists the live index; `/learn <text>` runs a turn with the learn prompt and forces the combined review below the threshold; `/compact` summarizes older history now.
- `sessions list|delete|rename`, `grants list|revoke`, `memory show` behave as described; the arm64 binary builds and the CLI runs end-to-end against a local mock provider.
- Commit: `feat(cli): chat repl, slash commands, session manager, titles`.

## Phase 6 — `delegate`

Scope:
- `src/tools/delegate.ts` + helper runtime in `src/loop/run-turn.ts` (helper flag): 1-2 tasks, concurrently, fresh transcripts, helper system prompt, tool subset `read/write/edit/bash`, 20 iterations, no recursion.
- Helpers stored as sessions kind `helper` with parent_session_id; usage rows under parent session/turn; shared approval gate with helper label and serialized prompts; abort propagation; combined tool result format.
- Core tool count becomes 7 here; `schedule` in Phase 7 makes it 8.

Acceptance check (fake provider with per-session scripting):
- Two tasks run concurrently (fake provider records overlapping in-flight streams), each helper sees only its own task in its first message and no parent history; parent gets both results in one tool result.
- Helper attempting `memory`, `skill_manage`, `delegate`, `schedule` gets unknown-tool error (schema absent).
- Helper `bash` requires approval and appears labelled `helper`; deny is an error result to the helper only.
- Parent abort mid-helper aborts both helpers and the parent turn stores an aborted assistant message.
- Helper rows exist with kind helper and parent id; usage rows count.
- Commit: `feat(phase-6): delegate tool and in-process helpers`.

## Phase 7 — `schedule` and scheduler

Scope:
- `src/cron/store.ts`: 5-field cron parser in timezone, `next_run_at`, CRUD, validation (`cron` string, kind, payload non-empty, `chat` binding valid).
- `src/tools/schedule.ts`: create (approval in originating interface showing full spec; on approve insert enabled, return id), list, remove.
- `src/cron/scheduler.ts`: single timer while enabled jobs exist, cap 60 s, fire due jobs, recompute; startup pick-up with missed runs skipped; no timer when none.
- `src/cron/jobs.ts`: prompt job turn in session `cron_<jobId>` delivered to chat; shell job via platform spawn, capture to file, post output/exit; failure line.
- Approvals for prompt-job turns route to the job's chat.

Acceptance check (fake clock + fake provider + temp DB):
- Creating a job without approval leaves no row; approval inserts row with correct next_run_at; identical second create with a stored grant skips the prompt (if implemented as grant; else exact behavior of D10/D18 stated in test).
- Scheduler: with one job due in 2 minutes, timer armed for <= 60 s; advancing fake clock fires it once at due time, sets last_run/status, arms next. With zero jobs, no timer armed.
- Prompt job: fake provider receives the payload as user text in a new cron session; final text is posted to the bound chat; failure records last_status error and posts one line.
- Shell job: `echo hello` posts `hello`; non-zero exit posts exit code and stderr; output >512 KiB capped with file path; env lacks secrets.
- Missed run while "down" is skipped, next run computed from now.
- Commit: `feat(phase-7): scheduler and schedule tool`.

## Phase 8 — Extension API

Scope:
- `src/extensions/api.ts` types (`ExtApi`, hooks payloads), `loader.ts` (glob `~/.dirness/extensions/*/index.{ts,js}`, sorted, factory call, error isolation, collected registrations), `hooks.ts` (ordered dispatch, block/override semantics for tool hooks), `registry` integration for tools/commands/providers.
- Tools/schemas frozen after load. Commands collide-check with built-ins and each other. Providers usable via `[providers.x] kind`.
- `[extensions]` config: dir, enabled; per-extension config table `[extensions.<name>]`.
- `dirness doctor` counts extensions and logs load failures.

Acceptance check (fixture extension in temp home):
- Extension registers tool `hello`, command `/hello`, hook `beforeToolCall` that blocks `bash` commands containing `forbidden`, hook `afterToolCall` that rewrites a result, and provider kind `echo` with a fake stream: each works through the loop.
- Registered tool appears in the frozen schema list in recorded requests; command answered without a model call; hook order matches load/registration order; a blocked call never executes and becomes an error tool result.
- Extension that throws at load is logged; other extensions load. Duplicate command name is skipped with a log line.
- Provider kind `echo` selectable from config and driven end-to-end with a fake stream fixture.
- Commit: `feat(phase-8): extension api, hooks, providers`.

## Phase 9 — Telegram gateway

Scope:
- `src/gateways/telegram.ts`: getUpdates long poll (25 s), offset persistence in memory (re-fetch from 0 on boot? Store offset in `meta`), allowlist, text messages, `/commands`, callback_query for approvals, typing interval 4 s while turn active, 4000-char chunking on newlines, no Markdown parse mode.
- Bindings `tg:<chat_id>`; approvals routed to originating chat with buttons; queue replies when busy ("queued" maybe not; spec says queue silently and answer later; `/status` shows queue length).
- Start/stop in `serve`.

Acceptance check (fake Telegram HTTP server):
- Poll loop consumes an update from allowlisted user → turn → sendMessage with final text; non-allowed sender ignored (no send).
- `/new` rebinds; `/status` fields; `/stop` aborts active turn; `/skills` lists; `/learn` sets the review due; callback_query approve/deny resolves a pending approval and answers the callback.
- Long message split into chunks <=4000; typing timer started when turn active and cleared after.
- Commit: `feat(phase-9): telegram gateway`.

## Phase 10 — Web gateway and app

Scope:
- `src/gateways/web.ts`: Bun.serve routes from SPEC § 5.2, bearer auth middleware, NDJSON turn stream, approval endpoint, sessions/skills/memory/usage endpoints, static assets embedded.
- `web/`: index.html, app.js, style.css; five views; no build step; vanilla JS; fetch streaming reader; approval buttons; token prompt stored in localStorage.

Acceptance check:
- HTTP tests with `fetch`: auth required (401 without token); chat NDJSON yields turn_start/text_delta(s)/tool_start/tool_end/turn_end for a fake provider turn; approval_request + POST decision unblocks; sessions list shows the new session; GET skills/memory/usage return expected shapes; usage aggregation by day/model correct.
- Static page served at `/`; assets present; no external URLs in html/js/css (grep test).
- Commit: `feat(phase-10): web gateway and app`.

## Phase 11 — Pi deployment and measurement

Scope:
- `deploy/dirness.service` final; README install steps in `docs/INSTALL.md` (build, copy, systemd, config, first run); `dirness doctor --network`.
- Build arm64 binary, install on the Pi 4B, configure a provider + Telegram + web token, run definition-of-done script (SPEC § 20).
- Measure per SPEC § 16: idle RSS (Telegram + web connected), cold start, idle CPU/wakeups (no jobs and one job), per-turn RSS over 20 turns, disk writes per turn (`/proc/<pid>/io` `write_bytes`, `/proc/<pid>/io` `wchar`, database growth, WAL checkpoint count) against the SPEC § 16.1 estimates; record host, build, method, runs, spread under `docs/measurements/2026-…md`.
- Tune only from measurements; any change appends a decision or updates defaults with numbers.

Acceptance check:
- SPEC § 20 checklist all checked on the Pi; measurement file committed; `journalctl -u dirness` clean of secret values and message bodies (grep test on a sample log? manual check recorded).
- Commit: `docs(phase-11): pi deployment, measurements, install guide`.
