# dirness — Decisions

Append-only. Each entry records one decision, who made it, why, and what was rejected. Never rewrite an accepted entry. To change a decision, append a new entry marked "Supersedes Dxx" and update the old entry's Status line to "Superseded by Dyy" (that one-line change is the only allowed edit).

- **Decided by Dika**: the answer came from Dika in conversation on 2026-12-31.
- **Proposed default**: an implementation detail chosen to make the spec concrete; change it with a new entry if wrong.

---

## D01 — Target is Raspberry Pi 4B, arm64 only

**Status:** Accepted. **By:** Dika.

**Decision:** dirness targets one device: Raspberry Pi 4B on 64-bit Raspberry Pi OS (Linux aarch64), always on. Build output is `bun-linux-arm64`. No x86 release, no other SBC, no macOS/Windows, no platform abstraction layer. Source may run on a Linux dev box for tests.

**Why:** "i'm not making other device supported. this is my personal harness and always will be." One target keeps the code direct: systemd, Linux paths, `/bin/bash`, arm64 binary.

**Rejected:** cross-platform support; x86 build artifacts; container-only deployment.

## D02 — One person, one process

**Status:** Accepted. **By:** Dika (personal harness).

**Decision:** Single user (Dika). One `dirness serve` process per install. No roles, tenants, accounts, or per-user auth.

**Why:** Personal tool. Multi-user machinery costs memory and security surface with no benefit.

**Rejected:** multi-user auth/RBAC; multi-process workers.

## D03 — Gateways are Telegram and web only

**Status:** Accepted. **By:** Dika.

**Decision:** External interfaces are the Telegram bot gateway and a local web gateway. A local CLI remains for development and operations only (`serve`, `run`, `chat`, `doctor`, `skills`, `sessions`, `grants`).

**Why:** "gateway will be telegram and web only."

**Rejected:** Discord, Slack, WhatsApp, Signal, email; treating the CLI as another gateway.

## D04 — Eight core tools

**Status:** Accepted. **By:** Dika (surface and additions).

**Decision:** Core built-in tools are exactly:

`read`, `write`, `edit`, `bash`, `skill_manage`, `memory`, `delegate`, `schedule`.

Extensions may add more at boot. Adding a ninth core tool requires a new entry in this file.

**Why:** "tools as minimal as pi" plus the chosen capabilities: skills need `skill_manage`; Hermes-full memory with session search needs one `memory` tool; subagents need `delegate`; cron needs `schedule`.

**Rejected:** separate `session_search` tool (folded into `memory search`); MCP tools (D13); one tool per memory action.

## D05 — Runtime: Bun + TypeScript, one compiled binary

**Status:** Accepted as proposed default. **By:** proposed default.

**Decision:** TypeScript on Bun (>=1.5 in production; 1.4.4 used during spec drafting, pin at first build in `.bun-version`), compiled with `bun build --compile --target=bun-linux-arm64` to one binary. `Bun.*`/`node:*` imports limited to `src/platform/`. No native modules.

**Why:** The extension API is TypeScript (D11), so the runtime must run TS modules. Bun compiles to one arm64 binary with built-in SQLite (`bun:sqlite`) and HTTP (`Bun.serve`), and Nouride's measured arm64 binary runs in 59-67 MB idle, proving the shape on this class of device. No runtime install on the Pi.

**Rejected:** Node.js (needs Node installed, heavier start); Python (wheel closure, memory, no TS extension API); Rust/Go (rebuild the TS extension story, slower iteration for a solo learning project).

## D06 — One SQLite database for state

**Status:** Accepted. **By:** Dika.

**Decision:** One SQLite file `$DIRNESS_HOME/dirness.db` (WAL) holds sessions, entries (transcripts), FTS5 search index, bindings, skill usage, cron jobs, approvals, grants, usage. Schema in SPEC § 12.1. Markdown stays on disk for skills and memory files; large tool output spills to files under `tool-output/`. No JSONL session files, no JSON state files.

**Why:** Chosen over JSONL: one transactional store, FTS5 search needed by D07, simpler crash consistency, matches Hermes/Nouride.

**Rejected:** JSONL sessions + JSON state; hybrid SQLite index; Postgres/Redis.

## D07 — Memory: MEMORY.md + USER.md files, one `memory` tool, FTS5 session search

**Status:** Accepted. **By:** Dika.

**Decision:** `~/.dirness/memory/MEMORY.md` (agent notes; cap 2,200 chars) and `USER.md` (about Dika; cap 1,375 chars), injected at each user turn as a context snapshot stored on that user entry. One `memory` tool handles `add`, `replace`, `remove`, and `search`; `search` queries FTS5 over past session messages. Files are hand-editable and read-only through `read` for the model.

**Why:** "Hermes-full: MEMORY.md/USER.md plus session search"; one tool keeps the count at eight.

**Rejected:** Pi-style no memory; Nouride vault with nightly pass; separate search tool; SQLite-only memory with no files.

**Default to review:** caps 2,200/1,375 chars mirror Hermes; search default 5 results / max 20; snippet <= 300 chars.

## D08 — Combined post-turn review for skills and memory

**Status:** Accepted. **By:** Dika.

**Decision:** One review pass at turn end updates both skills and memory, Hermes-style. Trigger: tool-iteration counter >= `review.after_tool_iterations` (default 10) since the last review or successful `skill_manage`, or `/learn` forcing it. One provider call with no tools, capped input, JSON output applied through the same validators as `skill_manage`/`memory`.

**Why:** One pass, one input cost, one trigger; chosen over two reviews or in-turn-only memory.

**Rejected:** separate skill and memory reviews; no background review (skills only in-turn); agent sending memory edits inline only.

**Default to review:** trigger 10 iterations; `max_input_chars` 60,000; at most 4 operations; review may not patch `created_by: user` skills or `pin: true` unless `review.allow_patch_user_skills = true`; review runs after the reply and is lost on process exit.

## D09 — Subagents: in-process `delegate` tool, max 2, isolated context

**Status:** Accepted. **By:** Dika.

**Decision:** `delegate` takes 1-2 task strings, runs up to two in-process blank helpers concurrently, each with a fresh transcript, a short helper system prompt, tools `read`/`write`/`edit`/`bash` only, max 20 tool iterations, sharing the parent approval gate and grants. One combined tool result returns each helper's final text. Helpers are stored as `sessions.kind = "helper"` rows with `parent_session_id`; their token usage goes under the parent session. Recursion forbidden.

**Why:** Chosen over Pi-style subprocess helpers: each separate process costs a second Bun runtime (Nouride measured ~36 MB shared pages + 14.5 MB heap per extra process), which is a lot on a Pi. In-process keeps memory flat and shares the loop.

**Rejected:** subprocess per helper; persistent peer agents (`ask_agent` style); subagents with full tool access or recursion.

**Default to review:** 20 helper iterations; helpers have no memory/skill/schedule tools; helper scripts still gated by approval.

## D10 — Minimal cron with `schedule` tool, one timer, approval once at creation

**Status:** Accepted. **By:** Dika.

**Decision:** `schedule` actions `create`/`list`/`remove`. A job is a 5-field cron expression plus kind `prompt` (runs a normal turn in session `cron:<jobId>`) or `shell` (runs `/bin/bash -lc payload` in the workspace) and posts output to its chat. Creating a job asks approval once in the originating chat; on approve the job is enabled and runs unattended. One `setTimeout` exists only while enabled jobs exist, armed for the soonest due time capped at 60 s for wall-clock jumps; no ticker. Missed runs while powered off are skipped. No webhooks in v1.

**Why:** Chosen over no cron or propose-then-enable; matches the "approval once" choice. A single timer fits the Pi: no idle wakeups when no jobs exist.

**Rejected:** cron in config/CLI only; webhooks; a fixed 1-minute ticker; every run asking approval.

**Default to review:** `cron.shell_timeout_seconds` 60 (max 300); shell jobs capped 512 KiB output; prompt job failures post one line.

## D11 — Extension API: Pi-style in-process TypeScript modules

**Status:** Accepted. **By:** Dika.

**Decision:** Extensions are TypeScript modules at `~/.dirness/extensions/<name>/index.ts` (or `index.js`) with a default export factory receiving an API object: `registerTool`, `registerCommand`, `on(hook)`, `registerProvider`, plus config. Loaded once at boot, in-process, full trust, sorted by directory name; a throw logs and skips that extension. Tool schemas freeze with the core eight after loading; adding an extension needs a restart. Hooks: `sessionStart`, `sessionEnd`, `beforeModelCall`, `afterModelCall`, `beforeToolCall` (can block), `afterToolCall` (can override result), `turnEnd`. No UI extension surface. MCP excluded (D22).

**Why:** Chosen over skills-only or external ACP agents. Matches the "everything is an extension" path Dika liked in Pi and gives one place for custom tools/commands/providers without bloating core.

**Rejected:** skills-only; MCP; external coding CLI/ACP backend; sandboxed worker extensions (more machinery than a personal trusted box needs).

**Default to review:** extension API is a stable typed surface in `src/extensions/api.ts`; extension files are trusted code, documented as such; duplicate command names skipped.

## D12 — Richer web app; CLI stays dev/ops

**Status:** Accepted. **By:** Dika.

**Decision:** The web gateway serves a no-build static app with five views: Chat (streaming, tool lines, approval buttons, new session), Sessions (list/open/delete), Skills (read-only list/viewer), Memory (read-only viewer with char counts), Usage (token counts per day/model). API per SPEC § 5.2. The CLI is development/operations only.

**Why:** Chosen over minimal chat only; the views are read-only where writing through the UI would duplicate the agent's tools.

**Rejected:** single chat page only; settings/skill/memory editors in the web app; full third interface in CLI.

## D13 — MCP is excluded

**Status:** Accepted. **By:** Dika.

**Decision:** No MCP client or server in dirness.

**Why:** "personally i never use MCP."

**Rejected:** MCP host like Pi/Nouride/Hermes; MCP server exposing memory.

## D14 — Loop shape: Pi-style, sequential tools, abortable, bounded

**Status:** Accepted as proposed default. **By:** proposed default.

**Decision:** One turn runs one loop: store user entry → (compact if needed) → build request → stream assistant → if tool calls, execute them in order → store results → repeat until text. `max_tool_iterations` default 50, then one final tools-off call for a status. A `length` stop fails all tool calls instead of running truncated arguments. One `AbortSignal` for the turn reaches provider streams, `bash` process groups, and helpers. Sequential tool execution in v1; parallel tools deferred. Extension hooks at the seams in D11.

**Why:** Follows Pi's loop (which uses hooks for every seam) without Pi's parallel-tool complexity; sequential ordering is predictable for file edits and single-user work.

**Rejected:** parallel tool execution in v1; dynamic tool loadouts mid-session; no iteration cap.

## D15 — Providers: two built-in wire formats, raw fetch, registry for extensions

**Status:** Accepted as proposed default. **By:** proposed default.

**Decision:** Built-in adapters: `kind = "openai"` (OpenAI-compatible chat completions) and `kind = "anthropic"` (Anthropic Messages). Both raw `fetch`, no SDKs. Provider profiles live in `[providers.<name>]` with `base_url`, `api_key` (secret name), options. Extension providers register a kind in the same registry. Retry up to 3 times before first delta; never after; no fallback across providers/models in v1.

**Why:** Covers the endpoints Dika uses with the smallest surface; raw fetch matches Pi/Nouride and avoids SDK weight; extension registry satisfies D11 without bloating core.

**Rejected:** provider SDKs; OAuth provider flows; generated model catalog; automatic model fallback chains; one adapter per vendor.

**Default to review:** Anthropic system prompt gets one `cache_control` breakpoint; OpenAI-compatible sends `stream_options.include_usage`.

## D16 — Prompt and prefix policy: frozen system prompt and tools; memory and skill deltas ride user messages

**Status:** Accepted as proposed default. **By:** proposed default.

**Decision:** The system prompt and tool schema list are built once per process and frozen for the session. Per-turn context (MEMORY.md, USER.md, skill index delta note) is stored on the user entry and rendered deterministically before its text, with the timestamp line. Only compaction changes how old history is seen. Compaction summary replaces older history in the request projection; originals stay in SQLite.

**Why:** Prefix stability is the main cost lever (Hermes "prompt caching is sacred"; Pi keeps the system prompt stable). Memory "every turn" is honored without rewriting the system prompt.

**Rejected:** rebuilding system prompt every turn with fresh memory (breaks cache); storing memory as ephemeral tail messages (breaks cached prefix); no memory in prompt (only tool search).

**Default to review:** token estimate chars/4 + framing + schemas/4, scaled by last provider input-token ratio clamped [0.5, 4]; budget 0.80 of context window minus max output; keep recent 16k tokens; summary max 800 tokens; inline tool result cap 20,000 chars.

## D17 — Skill store: markdown files, prompt index, `skill_manage` validation

**Status:** Accepted. **By:** Dika (system) + proposed defaults.

**Decision:** Flat `~/.dirness/skills/<name>/SKILL.md`. Prompt lists name + description (<= 60 chars) + path; bodies load through `read`. `skill_manage` handles create/patch/delete with validation: name regex, <=64 chars; description <=60 chars ending in a period; body <=40,000 chars; atomic writes; read-before-write for patches; delete asks approval. Frontmatter carries `created_by` (`agent`/`review`; absent = `user`) and optional `pin: true`. Usage counters live in SQLite `skill_usage`. No auto-delete or archive in v1.

**Why:** Hermes's skill model was the requested system; its validation, read-before-write and no-delete rules keep an autonomous writer from corrupting the library.

**Rejected:** skill bodies inline in system prompt; executable skills; built-in/bundled skill library in v1; categories (flat is enough at personal scale); auto-archival.

## D18 — Approval policy

**Status:** Accepted as proposed default. **By:** proposed default (cron approval choice by Dika in D10).

**Decision:** Approval required for every `bash` call, every `skill_manage delete`, every `schedule create`, and helper `bash`. `tools.bash.approval = "always"` default, can be `"never"`. Decisions `allow_once`/`always`/`deny`; `always` stores an exact-payload grant in `grants`. Timeout 300 s denies. Pending approvals expire on restart. Approvals are one at a time per turn, delivered to the originating chat/page; helper approvals are labelled.

**Why:** The model is untrusted and `bash` is not jailed. The Pi holds real credentials. Exact-command grants reward repetition without opening the whole tool.

**Rejected:** no approvals (Pi default, rejected for an always-on device); per-tool policy editor; approving every write/edit (workspace jail already bounds them); wildcard grants.

## D19 — Workspace jail and secrets

**Status:** Accepted as proposed default. **By:** proposed default.

**Decision:** `read` can reach workspace, skills, memory, active session tool-output. `write`/`edit` are confined to workspace. `bash` runs unjailed as the daemon user, with an allowlisted environment (`PATH`, `HOME=workspace`, `LANG`; no `DIRNESS_*`). Secrets live in env or `$DIRNESS_HOME/secrets.toml` (0600), referenced by name in config; values never enter prompts, logs, sessions, or errors. A skill/memory write containing a known secret value is refused.

**Why:** File tools cannot be used to exfiltrate or corrupt config; `bash` is the only escape hatch and is gated; secrets never reach model context.

**Rejected:** chroot/container sandbox per tool (out of scope on a personal Pi); per-agent Linux users (Nouride-style, needs root helper); storing secrets in config.

## D20 — Config, paths, logs, deployment

**Status:** Accepted as proposed default. **By:** proposed default.

**Decision:** One TOML `~/.dirness/config.toml`; unknown keys are a startup error; values that look like secrets in secret-name fields are rejected. Runtime home `~/.dirness` override `DIRNESS_HOME`. systemd unit runs `~/.local/bin/dirness serve` as the owner; logs to stderr/journald; no own log file, no auto-update, no telemetry. CLI `dirness doctor` for checks.

**Why:** A Pi should log to journald (SD-card friendly, survives reboots), use one hand-editable config, and update by replacing a binary.

**Rejected:** YAML/JSON config; env-only config; rotating log files; auto-update daemon.

## D21 — Testing and measurement

**Status:** Accepted as proposed default. **By:** proposed default.

**Decision:** Tests run `bun test` against a fake provider, fake transport, fake clock, and a temp home with real SQLite. Behavior assertions only. Every phase in `docs/PLAN.md` ends with its acceptance check and a commit. On the Pi, measure idle RSS, cold start, idle CPU, per-turn RSS, and disk writes; numbers recorded with host/build/method under `docs/measurements/`.

**Why:** Proves each unit of work before the next; avoids the Hermes/not-measured trap where arm64 artifacts exist but the Pi was never checked.

**Rejected:** live-network tests; implementation-detail tests; tuning without a recorded baseline.

## D22 — Open points

**Status:** Open.

- Chat platforms other than Telegram and web.
- Devices other than the Pi 4B.
- Image, audio, video input/output.
- Additional built-in provider adapters.
- Dollar cost display (needs a price source).
- Automatic retention/deletion of old sessions.
- Skill consolidation/archive pass; supporting-file writes via `skill_manage`.

Ask Dika with options before adding any of these.

## D23 — Storage I/O profile for the SD card

**Status:** Accepted as proposed default. **By:** proposed default (requested check by Dika: memory and SQLite must not bottleneck the Pi's SD-card storage).

**Decision:** The database runs in WAL mode with `synchronous = NORMAL` (configurable to `full`), `busy_timeout = 5000`, `foreign_keys = ON`, and `wal_autocheckpoint = 512` pages (~2 MiB). No `fsync` per commit by default. Transcript entries, their FTS5 `message_search` rows, and approval rows commit immediately in their own transactions; per-turn metadata (`usage` rows, `skill_usage` bumps) is batched into one transaction at turn end. `MEMORY.md` and `USER.md` are cached in process memory, stat-checked per user turn, and snapshotted once into the user entry; model calls in a turn do not re-read them. FTS5 indexes user and assistant text only, never tool results or context snapshots. Large tool output goes to files, never database blobs. No automatic `VACUUM`; no integrity scan at boot (`dirness doctor` only).

**Why:** On a Pi 4B the SD card is the slowest part: random small writes and fsync latency hurt, while total bytes are tiny. Estimates from the schema (not yet measured on the Pi): a typical turn writes ~10-100 KB, 50 turns a day is ~5-15 MB/day, ~2-5 GB/year, far inside any card's rated write endurance; the risk is fsync stalls and cheap-card failure, not wear. WAL + `NORMAL` removes per-commit fsync and keeps the DB consistent (a power cut can drop the last few transactions). Batching per-turn metadata removes one write per tool read or provider call. Caching and snapshotting memory makes memory cost zero reads per model iteration after the turn snapshot. The tradeoff is explicit: `[storage] synchronous = "full"` gives per-commit durability for an fsync on every write. Recommended hardware: an A1/A2 or high-endurance card, or better a USB SSD holding `DIRNESS_HOME` (Pi 4 USB 3.0).

**Rejected:** `synchronous = FULL` as default (slow on card); FTS over tool results (large, duplicated writes); storing tool output as SQLite BLOBs; per-read skill usage writes; automatic VACUUM; full integrity check at boot (reads the whole DB on every start).
