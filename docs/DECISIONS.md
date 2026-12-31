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

## D24 — MIT license and third-party attribution

**Status:** Accepted. **By:** Dika.

**Decision:** dirness is MIT licensed (`LICENSE`). `THIRD_PARTY_NOTICES.md` lists prior art with repository, commit, license, and what was taken. Pi (MIT, Earendil Inc.) and Hermes Agent (MIT, Nous Research) may be reused with attribution. Nouride is FSL-1.1-ALv2, not MIT: it stays a reference for ideas and measurements only, and no Nouride code is used.

**Why:** Asked directly ("all is MIT iirc"). Pi and Hermes are MIT; Nouride is not, so the license boundary has to be explicit before any code is shared.

**Rejected:** no license yet; copying from Nouride; treating Nouride as MIT.

## D25 — Cron prompt jobs keep one session per job

**Status:** Accepted. **By:** Dika.

**Decision:** A prompt job runs in the session id `cron_<jobId>` (kind `chat`, source `cron`), created on its first run, bound as `cron:<jobId>`. Later runs append to that same session; normal compaction applies. Shell jobs create no session.

**Why:** Chosen over a fresh session per run. The job's history and earlier results stay available across runs.

**Rejected:** a fresh session per run (`cron_<jobId>_<ts>` ids).

## D26 — Compaction summary rides the request system block; firstKeptEntryId is inclusive

**Status:** Accepted. **By:** Dika.

**Decision:** When a compaction is active, the request's system content is the frozen base prompt plus an appended summary block (not a message in the message list). Active history then starts at `firstKeptEntryId` and includes it and every later message entry. The stored base system prompt is unchanged; only request rendering appends the summary.

**Why:** "system-side summary block" in SPEC § 10.2; inclusive because the field is named `firstKeptEntryId`.

**Rejected:** summary as a leading user message; excluding the entry named firstKeptEntryId.

## D27 — `schedule` create honors exact-payload grants

**Status:** Accepted. **By:** Dika.

**Decision:** `schedule` `create` goes through the approval gate; a stored grant for the same full job spec skips the prompt exactly as `bash` grants do. SPEC § 8.9's "always asks" means it is never stored without a decision — `allow_once` still asks next time, `always` does not.

**Why:** Consistency with D18; "Always allow" has to mean always.

**Rejected:** always prompting even after an exact grant.

## D28 — Telegram is private chat only in v1

**Status:** Accepted. **By:** Dika.

**Decision:** Telegram handles private chats with users in `telegram.allow_users` only. The group-chat sentence in SPEC § 5.1 is removed; groups are deferred. The binding is `tg:<private_chat_id>`.

**Why:** No config key for groups existed in the spec; group support is scope that can wait.

**Rejected:** any group where the owner mentions the bot; a `telegram.allow_groups` list in v1.

## D29 — v1 clarifications chosen during spec review

**Status:** Accepted as proposed defaults. **By:** proposed default (reported in the Phase 0 summary; supersede with a new entry if any turns out wrong). The thinking-never-sent-back bullet is superseded by D46 for signed Anthropic thinking blocks.

**Decision:** Where the spec was ambiguous, v1 does this:

- Usage rows survive session deletion: `usage.session_id` is plain text (no FK). Deleting a session removes its entries, FTS rows, bindings pointing at it, and its `tool-output` folder; usage rows stay.
- Every provider call writes a usage row. Compaction calls use the turn id they run in; the combined review uses turn id `review` under the reviewed session; helper calls use the parent session and the shared turn id.
- Reasoning/thinking deltas a provider sends are stored in the assistant message's `thinking` field and never sent back in a request in v1.
- `message_search` indexes the text of every user and assistant message (chat, cron, helper), never tool results or context snapshots.
- Skill-index delta notes are per session: after an index change, each session gets the consolidated note once on its next user entry, then it clears for that session.
- A prompt cron job with no delivery chat auto-denies approval requests (error tool result) and logs it.
- The web API includes `DELETE /api/sessions/:id`; deleting clears bindings pointing at the session.
- Usage ranges: `day` = today, `week` = last 7 days, `month` = last 30 days, `all` = everything; day buckets follow `agent.timezone`.
- `read` marks a path as read for the session even when its output was truncated; read-before-write accepts it.
- The `context.tool_result_inline_chars` cap (20,000) is what spills any large tool result to a file. `bash`'s 64 KiB streaming threshold and `read`'s 64 KiB page cap only bound capture, not the model-visible result.
- `skill_manage` `patch` requires `oldString` to occur exactly once; zero or several occurrences are refused.
- `/compact` refuses while a turn is active in that session. `/new` affects messages received after it; queued messages keep the session resolved when they arrived. `/stop` only aborts the active turn when it belongs to this chat.
- `dirness run --new` replaces the `cli:<id>` binding with a fresh session; `dirness chat` uses `cli:chat`.
- For provider kinds other than `openai` and `anthropic`, remaining provider-table keys arrive as `options` (a nested `options` table is merged into it). Built-in kinds reject unknown keys.
- Missing secrets for enabled gateways refuse `serve` at boot with exit 2; `dirness doctor` reports them as failures and exits 1; `dirness run` and `dirness chat` do not require gateway secrets.
- Assistant tool calls whose arguments are not valid JSON become an error tool result paired with the call; the turn continues.
- The review response is parsed defensively (first JSON object); at most 4 operations apply, extras and invalid ops are logged and skipped.
- The memory/skill secret-value refusal checks resolved secret values of 8 or more characters.
- `dirness doctor` creates nothing: missing directories are warnings and `dirness serve` creates them.
- `/learn <text>` sends a turn with an adapted Hermes learn prompt (dirness tools: `read`, `skill_manage`) and marks the combined review due after the turn.
- The Telegram update offset lives in `meta`, so a restart does not re-handle old updates.

## D30 — Phase 1 default clarifications

**Status:** Accepted as proposed defaults. **By:** proposed default.

**Decision:** Small choices made while building the loop and tools:

- A successful `write` marks the target as read for the session, so a following `edit` needs no separate `read`.
- A `length` stop increments the tool-iteration counter before continuing, so repeated truncated tool calls cannot loop forever (the SPEC § 7 pseudocode's `continue` would otherwise skip the increment).
- The final tools-off status request after `max_tool_iterations` appends one sentence to the request's system prompt ("Tool iteration limit reached. Reply with a short status and no tool calls.") without storing a user message.
- `dirness run` ensures the home directories and opens (creating) the database like `serve` does.

**Rejected:** forcing a read-back after `write`; leaving the `length` path uncounted.

## D31 — OpenCode hosts get an `x-opencode-session` affinity header

**Status:** Accepted as proposed default. **By:** proposed default (needed for Dika's opencode-go provider smoke test).

**Decision:** `StreamRequest` carries the dirness session id. When a provider's `base_url` host is `opencode.ai` or a subdomain, both built-in adapters send `x-opencode-session: <session id>` (or a `oneshot_...` value when there is no session). Other hosts get no extra header. OpenCode Go rejects requests without the header with HTTP 400 `MissingSessionID`.

**Why:** opencode-go is Dika's configured provider; the relay requires it and pins prompt cache affinity by it.

**Rejected:** requiring a static header in config; hardcoding only on an `opencode-go` provider name (custom profile names also need it).

## D32 — Context budget and compaction defaults

**Status:** Accepted as proposed defaults. **By:** proposed default (SPEC § 10.3–10.5 made concrete).

**Decision:**

- Token estimate is `ceil(chars / 4)` for the system string and for each message's text (assistant messages include each tool call's id, name, and argument text; tool results include the tool name and content), plus 8 tokens per message, plus `ceil(JSON.stringify(tools).length / 4)`. An empty tool list still counts its `[]`. Budget is `floor(context_window * max_context_ratio) - max_output_tokens`; the keep window is `min(keep_recent_tokens, floor(0.4 * context_window))`.
- The scale updates from the loop's conversation requests (the main call and the tools-off status call) when the provider reports input tokens. Compaction and review calls do not move it. A new process starts every session at 1.
- The no-model trim pass replaces old tool-result content in the request view with `[old tool output trimmed: <path>]` (path parsed from a spill marker) or `[old tool output trimmed: not spilled]`, keeping the newest two tool results. Stored rows never change.
- Compaction summary input is rendered `[user]` / `[assistant]` / `[tool result: name]` text. If it would exceed the context budget, the newest characters are kept and `compaction_input_trimmed` is logged. `tokensBefore` is the summed estimate of the active branch entries. The compaction entry stores `createdAt` in its data.
- When the summary call fails, or the request is still over budget after compaction, the request view drops oldest messages until it fits and never starts with a non-user message (`context_dropped_messages` logged). Nothing is appended on failure.
- Every summary provider call writes one usage row: an automatic compaction call uses the turn id it ran in; `/compact` uses a fresh turn id. `/compact` reports `compacted N entries into a summary (kept M)` or `nothing to compact: <reason>`.

## D33 — Skills store and delta-note defaults

**Status:** Accepted as proposed defaults. **By:** proposed default.

**Decision:**

- Frontmatter is a simple `key: value` block. A missing or unrecognized `created_by` is `user`; `pin: true` (or `yes`) pins. Scanning validates the name regex/length, that the directory name matches the skill name, and a non-empty single-line description within `skills.description_max_chars`; scanning does not require the trailing period, while writes (create, and patch after re-parse) do.
- Create stores the body with one trailing newline. Patch applies one exact occurrence to the raw SKILL.md, then re-validates frontmatter and body before the atomic write.
- A successful create marks its SKILL.md as read in the current session, so the same session can patch it without another read. Delete's approval grant payload is `stableJson({action:"delete", name})`.
- Skill usage bumps collect in memory and join the turn's usage rows in the one metadata transaction at turn end. A `read` of any file under `skills/<name>/` bumps that skill once per turn through the tool-context `onRead` hook.
- The delta log is per process plus a per-session marker: each session gets a consolidated `[skills index changed: +name; ~name; -name]` note (latest op per name, first-seen order) on its next user entry, then the marker advances. A session created later in the same process also receives it because the frozen prompt predates the change.
- `dirness skills list` prints `- name: description (uses=N, patches=N[, last=YYYY-MM-DD HH:MM])`; `dirness skills show <name>` prints the raw SKILL.md.

## D34 — Memory, search, and combined review defaults

**Status:** Accepted as proposed defaults. **By:** proposed default.

**Decision:**

- Memory writes: `add` appends trimmed content as a paragraph (one blank line between paragraphs; file ends with a newline). `remove` deletes the matched text and collapses the seam (leading blank lines stripped, 3+ newlines collapsed to 2, trailing blank lines reduced to one newline). A cap refusal names the would-be size, the cap, and the current size. The process cache checks mtime and size; every write invalidates that file's cache entry.
- The user-entry context renders memory blocks first (`## MEMORY.md`, then `## USER.md`, empty files omitted), then the skill delta note. The memory tool is always in the core list after phase 5 (six tools: `read`, `write`, `edit`, `bash`, `memory`, `skill_manage`).
- `memory search`: the query is tokenized on Unicode letters/digits/underscore and each token is quoted for FTS5 (implicit AND); punctuation-only queries match nothing. Hits use `bm25` ascending then `ts` descending, default limit 5 (schema max 20). Snippets come from FTS5 `snippet()` with `[ ]` markers, whitespace collapsed, clipped to 300 chars; role is read from the entry row. Output is `N. session=<id> entry=<id> ts=<YYYY-MM-DD HH:MM> role=<role>` with an indented snippet. No hits returns the non-error text `no matches for: <query>`; an empty query is an error.
- The review counter increments once per assistant response that requests tools. It resets to 0 after any review attempt (success or not) and after any successful `skill_manage` call. `reviewIfDue(sessionId, signal, {force?})` runs when forced (option, `/learn`'s `forceReview` turn input) or when `review.enabled` and the counter reached `review.after_tool_iterations`; an explicit force overrides `review.enabled`.
- Interfaces call `reviewIfDue` after the reply is delivered. The CLI awaits it after printing because a one-shot process would otherwise lose the review.
- Review request: no tools, `max_output_tokens = agent.max_output_tokens`, model `review.model || agent.model`, provider profile `review.provider || agent.provider` (a missing or broken review profile logs `review_provider_fallback` and uses the agent's provider). One usage row is written with `turn_id = "review"` under the reviewed session, provider profile name and model. The transcript is the active branch rendered as `[user]` / `[assistant]` / `[tool result: name]` blocks, keeping the newest blocks up to `review.max_input_chars` (trim marker when older blocks are dropped; an oversized newest block keeps its tail). The system block holds the instructions, the current skill index (name + description), and the rendered memory files (or `(empty)`).
- Review reply parsing tries the full text, a fenced block, then the first balanced `{...}` object. Failure logs `review_invalid_json` and applies nothing. Ops are processed skills-first then memory; at most 4 are attempted, extras log `review_op_skipped` and are skipped. Skill patch is skipped for pinned skills and for `created_by: user` skills unless `review.allow_patch_user_skills`; delete and unknown actions are skipped. Review-created skills carry `created_by: review`; review skill usage bumps `skill_usage` and queues delta notes. Log events: `review_failed`, `review_invalid_json`, `review_op_skipped`, `review_done`.

## D42 — Distribution: install.sh and GitHub Releases

**Status:** Accepted. **By:** Dika (asked for a one-line install and a product README); the details below are proposed defaults.

**Decision:**

- `install.sh` at the repo root is the install entry point: `curl -fsSL https://raw.githubusercontent.com/viandikafauzi/dirness/main/install.sh | sh`. It is POSIX sh (runs under dash, the Pi's `/bin/sh`) and never prompts, because stdin is the script when piped from curl.
- It validates the host at the boundary: Linux arm64 only (D01; x86 and other architectures get an error and no download). Release mode downloads `dirness-linux-arm64`, `dirness-linux-arm64.sha256`, and `config.example.toml` from the latest GitHub Release (or `--version <tag>`), verifies the SHA-256 before touching `$DIRNESS_INSTALL_DIR/dirness`, executes the downloaded file once with `--version`, then replaces the binary with an atomic rename.
- The installer bootstraps a missing runtime home: `$DIRNESS_HOME` (default `~/.dirness`, mode 0700), `config.toml` (0600) copied from the release's `config.example.toml`, and an empty `secrets.toml` (0600). Existing files are never overwritten; a rerun replaces the binary and leaves config, secrets, and data alone. It does not edit shell rc files or install a systemd unit; the tutorial keeps the unit as a documented step.
- `--from-source` clones the repo (`DIRNESS_SOURCE_REF`, default `main`) and builds with `bun run build` for a checkout install. `--version <tag>`, `--install-dir <dir>`, and env `DIRNESS_HOME`, `DIRNESS_INSTALL_DIR`, `DIRNESS_RELEASE_BASE`, `DIRNESS_SOURCE_REF`, `DIRNESS_REPO_URL` are supported; `DIRNESS_RELEASE_BASE` also serves mirrors and tests.
- `.github/workflows/release.yml` runs on a `v*` tag push: `bun install --frozen-lockfile`, `bun run check`, a check that the tag equals `package.json` `version`, `bun run build`, checksum generation, then `gh release create` (or `gh release upload --clobber` when the release exists) with `dirness-linux-arm64`, `dirness-linux-arm64.sha256`, and `config.example.toml`. No x86 asset is built or published (D01).
- `tests/install.test.ts` drives `install.sh` against a local `Bun.serve` release fixture and PATH shims (`uname`, `bun`): release install and home bootstrap, rerun idempotency, checksum mismatch, non-arm64 rejection, `--help`, and `--from-source`. `bun run check` is 119 tests after this entry.
- README.md is a product page (pitch, one-line install, what it does, documents, development). `docs/INSTALL.md` is the install tutorial: one-liner, provider and secrets, doctor, web app, Telegram, systemd unit, update, installer options, build from source, troubleshooting.

**Rejected:** manual `scp` of `dist/dirness` as the only install path; a hosted binary CDN; package-manager distribution; publishing x86 assets; an installer that prompts, edits rc files, or runs `sudo`.

## D41 — Phase 11 doctor and deployment defaults

**Status:** Accepted as proposed defaults. **By:** proposed default (SPEC §5.3, §12.3, §16, §20 made concrete).

**Decision:**

- `doctor` keeps its read-only guarantee and now also reports: skill count (index scan), extension count and per-extension `warn extension <name> failed: <error>` lines, `sqlite <file> schema=<N> integrity=ok foreign_keys=ok size=<bytes>`, a `rows` line with counts for `meta sessions entries message_search bindings skill_usage cron_jobs approvals grants usage`, and `jobs <enabled> enabled (<total> total)`; when no DB exists it prints `rows (no database yet)` and `jobs 0 enabled (0 total)` instead of creating anything. `PRAGMA foreign_key_check` violations fail doctor. SQLite `inspectDatabase` opens readonly and returns `schemaVersion`, `integrity`, `foreignKeyViolations`, `counts`, `jobs`.
- `doctor --network` checks the agent provider (`config.providers[agent.provider]`, `fail` if missing): `GET <base_url>/models` with `Authorization: Bearer` for openai-style kinds or `x-api-key` + `anthropic-version: 2023-06-01` for anthropic, plus the opencode `x-opencode-session` header for opencode hosts (D31). 2xx/3xx/404/405 count as reachable (`ok network provider <name> reachable (HTTP <code>)`); 401/403 fail `HTTP <code>: authentication rejected`; 5xx and network errors fail; timeout 10 s. When `telegram.enabled`, validates the bot token via `getMe` (`ok network telegram token valid (@username)` or `fail network telegram <description>`); missing referenced secrets skip with a `warn network ... skipped` line (the missing secret is already a failure). The provider key and bot token are never printed or included in errors (sanitized). `runDoctor` takes test-only `fetchImpl`, `telegramBaseUrl`, `networkTimeoutMs`; the CLI uses real fetch and `https://api.telegram.org`.
- Deployment: `docs/INSTALL.md` covers build/verify, copying the arm64 binary, runtime home/config/secrets, `doctor` + `doctor --network`, the systemd unit, post-boot smoke checks (SSH tunnel for web), update procedure, the SPEC §20 checklist, and measurement commands. `deploy/dirness.service` stays `Type=simple`, `Restart=on-failure`, `KillMode=control-group` (default), optional `MemoryHigh/MemoryMax` commented until measured. `scripts/pi-verify.sh` runs the non-destructive definition-of-done CLI checks on the Pi and prints the manual Telegram/web/cron/extensions/delegate/compaction/measurement checklist. `bench/measure-pi.py` measures cold start, idle RSS/CPU/context switches, per-turn RSS/`write_bytes`/DB growth over N web chat turns and writes raw JSONL + a Markdown summary.
- Measurement status: the Pi-only numbers (idle RSS ≤80 MiB, cold start ≤1 s, +≤10 MiB over 20 turns, idle wakeups with/without a cron job) are **pending**; the committed `docs/measurements/2026-12-31-pi-serve.md` states that explicitly with method and targets, with no estimated values. The code is complete through phase 11; the remaining acceptance step is running `bench/measure-pi.py` on the Pi and replacing the pending record.

## D40 — Phase 10 web defaults

**Status:** Accepted as proposed defaults. **By:** proposed default (SPEC §5.2, D12 made concrete).

**Decision:**

- Static assets (`web/index.html`, `web/app.js`, `web/style.css`) are imported as text by `platform/http.ts` and embedded in the binary; `Bun.serve` lives only in that platform file (`startHttpServer`). Any `GET` for a static asset serves without auth; non-`/api/*` paths return `404 not found` without auth. Every `/api/*` request requires `Authorization: Bearer <web token>` (exact string match, checked before routing) and otherwise gets `401 {"error":"unauthorized"}`.
- `POST /api/chat` body is JSON `{text, sessionId?}`. Invalid JSON or missing/blank `text` → `400 {"error":"text is required"}`; non-string `sessionId` → 400; unknown `sessionId` → 404. It returns HTTP 200 with `Content-Type: application/x-ndjson`, streaming `JSON.stringify(event) + "\n"` lines from the harness `TurnEvent` union (`turn_start`, `text_delta`, `tool_start`, `tool_end`, `turn_end`, `error`) plus `approval_request` injected by the web approval handler. The response stays open until `turn_end` (or a queue-full/error event then close). Binding defaults to `web:main`; an explicit `sessionId` runs the turn in that session while approvals still use `web:main`. Queue-full rejects with an `error` event `queue full, wait a moment`. Client cancel aborts the active `web:main` turn via `stopActiveTurn` (queued requests cannot be cancelled separately in v1).
- Web approvals: `handleApproval` finds the open stream whose current `turnId` matches the pending approval, writes `{"type":"approval_request","approvalId","tool","args"}` (exact SPEC shape) and waits. No matching stream logs `web_approval_no_stream` and denies (covers cron jobs targeting `web:main` with no open chat). `POST /api/approvals/:id` validates `decision` in `allow_once|always|deny` (400 otherwise), resolves a pending approval (404 when unknown) and returns `{"ok":true}`; the turn abort signal resolves deny. `deliverToChat` has no web push channel: cron/job deliveries to `web:*` log `web_deliver_no_stream` (prompt-job transcripts remain visible in Sessions; shell output is stored in `tool-output/cron/`).
- `GET /api/sessions` → `{sessions:[{id,title,kind,source,parentSessionId,messageCount,entryCount,bytes,lastActivity,createdAt,bindings}]}` ordered by last activity. `GET /api/sessions/:id` → `{session, compaction, messages, usage}` where messages are the active branch (compacted view) as `{entryId,seq,...storedMessage}` and usage rows aggregate `usage` by `turn_id/provider/model` with summed token fields and `startedAt = min(created_at)`.
- `POST /api/sessions/new` deletes the `web:main` binding, creates a fresh `source:"web"` session with the agent provider/model, binds `web:main` to it, and returns `{sessionId, id}`. `DELETE /api/sessions/:id` removes the row (cascade entries/FTS/bindings), removes its `tool-output/<id>` folder, keeps usage rows, and returns `{"ok":true}`; unknown id 404.
- `GET /api/skills` → `{skills:[{name,description,path,createdBy,pinned,useCount,patchCount,lastUsedAt}]}` from the live index + `skill_usage`. `GET /api/skills/:name` → `{name,description,body,files}` with `files` = sorted relative paths under the skill dir (depth ≤ 3) excluding `SKILL.md`; unknown 404.
- `GET /api/memory` → `{memory:{file:"MEMORY.md",content,size,cap}, user:{file:"USER.md",content,size,cap}}` using the cached disk snapshot (sizes in chars).
- `GET /api/usage?range=day|week|month|all` (default `day`, invalid 400) uses `agent.timezone` day buckets: `day` = today local midnight; `week` = today and previous 6 local days; `month` = today and previous 29 local days; `all` = everything (`from: null`). Response `{range, from, totals, byDay, byModel, byDayModel}`; each bucket has `inputTokens`, `outputTokens`, `cacheReadTokens`, `cacheWriteTokens`, and `turns` = distinct `turn_id` count in that bucket; `byDay` sorted by day, `byModel` by provider then model, `byDayModel` by day then provider/model.
- The static page is vanilla JS with five top-bar views: Chat (session picker, New session, message list, streamed assistant text, a line per tool call, approval cards with Allow once / Always allow / Deny, composer), Sessions (list, Open into Chat, Delete), Skills (list + read-only body/supporting-file viewer), Memory (both files with char counts/caps), Usage (range picker, totals, by-day and by-model token tables). The bearer token is stored in `localStorage` under `dirness_token`; a token panel appears when unauthenticated or 401. No settings/skill/memory editors, no framework/build step, no external URLs in any web file.
- `dirness serve` starts the web gateway after Telegram when `web.enabled`; `StartServeOptions.webPort` overrides the configured port for tests (port 0 allowed). The ready line reports the actual port and `web=on|off`. Shutdown stops the web server (closes streams, denies pending approvals) before aborting the active turn and closing SQLite.

## D39 — Phase 9 gateway and serve defaults

**Status:** Accepted as proposed defaults. **By:** proposed default (SPEC §5.1, §6, §15, D28, D29 made concrete).

**Decision:**

- `TurnService` owns the single active turn and FIFO queue (max 10; no config key added). `submit()` resolves the binding (or validates an explicit `sessionId`) synchronously when a message arrives, so `/new` affects only later messages and queued entries keep their session (D29). A queue beyond 10 rejects with `queue full, wait a moment`. One `AbortController` per turn; `stopActiveTurn(bindingKey)` aborts only when the active turn belongs to that binding; `isActiveSession` feeds `/compact` refusal; `queueLength()`/`isActive()` feed `/status`. `shutdown(timeoutMs = 4000)` aborts the active turn, rejects queued entries with `shutting down`, and waits for the active promise to settle so partial output is stored before the database closes.
- `GatewayRouter` routes approvals and deliveries by chat key: `tg:*` to the Telegram handler, `web:*` to the web handler (phase 10). Approvals with no chat key log `approval_denied_no_chat` and deny (covers cron jobs with no delivery chat); `cli:*` or unknown keys log `approval_denied_no_interface` and deny. Cron prompt turns are submitted through `TurnService` with `sessionId = cron_<jobId>`, `bindingKey = cron:<jobId>`, and `chatKey = job.chatKey` (explicit `null` when the job has no chat, so approvals auto-deny). Cron deliveries go through the router (`deliver`), and `afterDeliver` triggers `reviewIfDue` in the background.
- Telegram gateway uses raw `POST` JSON calls to `<baseUrl>/bot<token>/<method>` (`getUpdates`, `sendMessage`, `sendChatAction`, `answerCallbackQuery`) with default `https://api.telegram.org`. The bot token never appears in logs or error messages (errors are sanitized). `getUpdates` sends `offset`, `timeout: 25`, `allowed_updates: ["message","callback_query"]`; the next offset is persisted in `meta.telegram_offset` so restarts do not re-handle updates (D29). Poll failures log `telegram_poll_error` and wait 1 s before retrying.
- Only private chats (`chat.type === "private"`) from ids in `telegram.allow_users` are handled; every other message or callback is dropped silently. Binding is `tg:<chat_id>`.
- Replies are plain text (no `parse_mode`), chunked by `splitTelegramMessage`: chunks are at most 4000 chars, split after newline boundaries; a single line longer than 4000 is hard-split; joining the chunks reconstructs the text exactly. Empty replies send nothing.
- While a turn runs for a chat, `sendChatAction("typing")` is sent immediately on `turn_start` and then every 4 s (`typingIntervalMs` override for tests); it stops on `turn_end` and when the turn promise settles. Queued turns do not type until their `turn_start`.
- Commands: `/approve` and `/deny` resolve the pending approval in that chat (`allow_once` / `deny`), reply `approved`/`denied`, and reply `no pending approval` when none or expired. All other slash lines go through the shared `executeSlashCommand` (built-ins + extension commands); output lines are joined into one reply; `/learn` starts a turn with `forceReview`. Any other `/name` gets the shared unknown-command reply and makes no model call.
- A plain message starts a turn without blocking the poll loop; the final reply is delivered when the turn promise settles. A provider error appends `[error: <message>]` to any partial text (or sends it alone). A queue-full rejection sends `queue full, wait a moment`. `reply` delivery failure logs `telegram_send_failed`.
- Approval delivery: plain-text message with `[dirness] approval needed`, `tool: <name>` plus ` (helper)` when labelled, `queued: N` when > 0, the full command (or JSON args), and an inline keyboard with exactly `Allow once`, `Always allow`, `Deny`; `callback_data` is `ap:<approvalId>:<decision>`. Callback queries from allowed users resolve the pending approval and call `answerCallbackQuery` (`approved`/`denied`/`no pending approval`/`invalid decision`/`unknown action`). A turn abort resolves the pending approval as deny. No callback message edit is made in v1.
- `dirness serve` boot order: config → secrets (+ enabled gateway secrets present, else exit 2) → directories → SQLite open/migrate → expire pending approvals (D13.1) → secret-redacting logger → extension load → provider/review provider → `TurnRunner` + `TurnService` → `Scheduler.start()` (no timer when zero enabled jobs; missed runs skipped) → Telegram poller when enabled → ready line on stdout → signal handlers. The ready line is `dirness <version> ready port=<port|-> telegram=<on|off> web=<on|off> skills=<N> extensions=<N> jobs=<N>`; the web server/port lands in phase 10 (reported `web=off`, `port=-` here).
- Shutdown on SIGTERM/SIGINT stops the scheduler, stops the Telegram poller (aborts the in-flight long poll, clears typing timers, denies pending approvals), aborts the active turn and waits up to 4 s for its partial message, then closes SQLite; the command resolves exit 0. Boot errors (`ConfigError`, `SecretsError`, `ProviderError`) exit 2 naming the problem; other boot errors exit 1.

## D38 — Phase 8 extension defaults

**Status:** Accepted as proposed defaults. **By:** proposed default (SPEC §8.6, §3, D11 made concrete).

**Decision:**

- `[extensions] dir` is a new config key (default `""` = `$DIRNESS_HOME/extensions`, resolved like `agent.workspace`). `[extensions.enabled]` boolean stays; every other key under `[extensions]` must be a table passed to that extension as frozen `api.config` (`[extensions.<name>]`). `config.example.toml` and `resolvePaths` carry the new setting.
- Loader scans the extensions dir sorted by directory name, skips dot entries and non-directories, and takes `index.ts` then `index.js`. The module's default export must be a (sync or async) factory taking `ExtApi`; a missing/invalid default export or a throw logs `extension_failed` and discards every registration the extension staged (its tools/commands/hooks/providers are not committed). Success logs `extension_loaded` with counts. `api.config` is a frozen shallow copy of the extension's settings table.
- Tools registered by extensions are validated (string name, description, object parameters, function execute) and appended after the eight core tools in schema order; a duplicate of a core or earlier-extension tool logs `extension_tool_duplicate` and is skipped. Helpers in `delegate` still get only the four core working tools, never extension tools. Extension tool calls do go through extension tool hooks (`beforeToolCall`/`afterToolCall`).
- Commands: leading `/` is stripped; names must match `^[A-Za-z0-9][A-Za-z0-9_-]*$`; collisions with built-ins (`new`, `compact`, `stop`, `status`, `skills`, `learn`, `title`, `help`, `approve`, `deny`, `exit`, `quit`) or earlier extensions log `extension_command_duplicate` and are skipped. Invocation goes through the shared `executeSlashCommand` before the unknown-command answer; a returned string is split into output lines, void returns nothing, a thrown error becomes one output line (`/name: message`). No model call. `ExtCommandContext` has `args`, `raw`, `bindingKey`, `sessionId`, `db`, `config`.
- Hooks dispatch in registration order (extension load order, then registration order within an extension). `beforeToolCall` runs after argument validation and before approval; the first `{block: true, reason?}` stops the chain and returns an error tool result without approval or execution. `afterToolCall` runs after execute and before the inline cap/spill; `{content?, isError?}` overrides accumulate in order (later wins). Other hooks (`sessionStart`, `sessionEnd`, `beforeModelCall`, `afterModelCall`, `turnEnd`) are notification-only. A hook throw logs `hook_failed` and is ignored. `sessionStart` fires once per process per session before its first user entry; `sessionEnd` fires from `/new` via `CommandContext.endSession` (`TurnRunner.emitSessionEnd`); `beforeModelCall`/`afterModelCall` wrap every conversation provider call; `turnEnd` fires before `turn_end`.
- Providers: extension kinds register through the existing provider registry; kinds `openai`/`anthropic` or an already-registered kind log `extension_provider_duplicate` and are skipped. The factory receives the profile (including `options`) and resolved API key, same as built-ins.
- `CommandContext` gained optional `extensionCommands`, `turnActiveFor`, `turnInfo`, and `endSession`. `/compact` refuses with `cannot compact while a turn is active in this session` when `turnActiveFor` says so (D29). `/status` reads `turnInfo` (`turn: active|idle`, `queue: N`); CLI chat passes idle/0 as before.
- CLI `run` and `chat` load extensions from `paths.extensionsDir` before creating the single `TurnRunner` (an `extensions` option can override in tests); `dirness doctor` loads them too, prints `ok extensions <N> loaded`, and prints `warn extension <name> failed: <error>` for each load failure without failing doctor (exit 0 unless other checks fail).

## D37 — Phase 7 cron defaults

**Status:** Accepted as proposed defaults. **By:** proposed default (SPEC §8.9, §12.4 made concrete).

**Decision:**

- Cron expressions are standard 5 fields (minute, hour, day-of-month, month, day-of-week) with `*`, lists, ranges, steps, and `7` as Sunday. Names/macros are not supported. When both day-of-month and day-of-week are restricted they combine with OR (vixie cron); otherwise the restricted one applies. `next_run_at` is the earliest matching minute strictly after the reference instant in `agent.timezone` (system zone when empty); DST gaps are skipped and a fall-back overlap uses the earlier instant. Expressions that match nothing within 8 years (e.g. Feb 30) are rejected at create with "never matches a time".
- Timezone wall-clock helpers live in `platform/clock.ts` (`zonedParts`, `zonedWallTimeToUtc`, `formatDateKey`, `startOfZonedDay`) and are shared by cron and usage grouping.
- `schedule create` validates name, kind, payload, chat binding, cron and a computable next run before asking approval. It asks through `ctx.approve` with args `{name, cron, kind, payload, chat}` (resolved chat included) and grant payload `stableJson({action:"create", name, cron, kind, payload, chat})`, so an exact full-spec grant skips later prompts (D27). Deny stores nothing and returns `schedule: approval denied`. On approve the row is inserted with `next_run_at` computed at creation; the tool calls the runner's `onJobsChanged` callback so `serve` re-arms its timer. `remove` needs no approval and also calls `onJobsChanged`. `list` prints `id=… name="…" cron="…" kind=… enabled=… next=YYYY-MM-DD HH:MM last=… status=…` (or `no scheduled jobs`).
- Default `chat` for `schedule create`: explicit `chat` argument; else the originating chat binding when it is not `cli:`; else `web:main` when `[web] enabled = true`; else none. CLI turns therefore default to `web:main` when web is configured and to no chat otherwise (SPEC §8.9).
- Prompt jobs use session id `cron_<jobId>` (created on first run, kind `chat`, source `cron`) and binding `cron:<jobId>`; later runs append to the same session (D25). Their turn gets the job's chat key for approvals; with no delivery chat approvals are denied. Final text posts to the job's chat; a failed/aborted turn returns error with `cron job "<name>" failed: <message>` posted and `last_status = "error"`.
- Shell jobs run `/bin/bash -lc payload` in the workspace with the shared `bashAllowlistEnv` (PATH allowlist, HOME=workspace, LANG; never `DIRNESS_*`), timeout `cron.shell_timeout_seconds` clamped to max, capture up to 512 KiB in `tool-output/cron/<jobId>/<runTs>.txt` every run, post the output (head/tail via `spillSummary` with the file path when longer than `context.tool_result_inline_chars`), post nothing for empty successful output, and on failure append `exit code N`/timeout and a stderr excerpt (stderr is now captured separately on `SpawnResult`). Failure sets last_error to the short cause.
- The scheduler keeps one timer only while enabled jobs exist: `min(soonest - now, 60_000)`. `start()` calls `skipMissed()` first: enabled jobs with `next_run_at <= now` get their next run recomputed from now and are not replayed. On fire, every enabled job with `next_run_at <= now` runs sequentially; the row records `last_run_at = clock()` after the run, `last_status` (`ok`/`error`), `last_error`, and the next run computed strictly after that instant; then the timer re-arms. `stop()` clears the timer. `armedDelayMs()` and `whenIdle()` exist for tests.
- `schedule` is the eighth core tool: read, write, edit, bash, memory, skill_manage, delegate, schedule.

## D36 — Phase 6 helper defaults

**Status:** Accepted as proposed defaults. **By:** proposed default (SPEC §8.8 made concrete).

**Decision:**

- A helper session row is created before its first user entry with `kind = "helper"`, `parent_session_id` = the parent session, `source` = the parent session's source, and `model`/`provider` from the agent config. Its transcript starts with the task as a plain user message (no memory snapshot, no skills block, no parent history) and a frozen helper system prompt naming the workspace and the four tools.
- Helper tools are exactly core `read`, `write`, `edit`, `bash`; extension tools are never added to a helper's registry. Helpers get their own read tracker and their own `tool-output/<helperSessionId>` folder.
- Helper provider calls are collected into the parent turn's batched metadata write with `session_id` = the parent session and the parent's turn id; helper tokens also add to the parent turn's usage totals.
- `PendingApproval` carries optional `label` (`"helper"` for helper calls), `chatKey` (originating binding), and `queued` (other approvals waiting behind it). The approval gate serializes requests FIFO one at a time and re-checks grants when a request becomes active. A helper `bash` approval is labelled `helper` in the originating chat and shares the parent's grants.
- If the turn signal aborts between model requests, the loop stores an empty assistant message with `stopReason: "aborted"` so an aborted turn always has one.
- A helper that reaches `[delegate] max_tool_iterations` stores error results for its pending tool calls and stops (no extra tools-off status request). Its result is labelled error with the message when that happened, when the stop reason is error/aborted, or when it returned no text.
- Phase 6 adds `delegate` as the seventh core tool; `schedule` in Phase 7 brings the count to eight (PLAN Phase 6 wording corrected).

## D35 — CLI chat, slash commands, sessions, and titles

**Status:** Accepted as proposed defaults. **By:** proposed default (the CLI-mode scope Dika asked for: session manager, slash commands, session titles).

**Decision:**

- `dirness chat [--session <id>]` binds `cli:<id>` (default `chat`). One `TurnRunner` lives for the REPL process (frozen prompt and tools, in-memory token scale, skills index, read tracker). Plain lines run turns; empty lines are ignored.
- Output: streamed assistant text and command output go to stdout (a newline is appended when a streamed reply does not end with one; when no deltas arrived the final text prints as a line). The banner, prompt (`dirness> `), tool lines (`[tool] <name> <args JSON preview, 160 chars>`, plus `[tool] <name> failed` for error results), errors, and approval prompts go to stderr. Approvals reuse the `y`/`yes` = allow once, `a`/`always` = always, anything else or EOF = deny mapping.
- The REPL and approval prompts share one stdin line reader (`platform/stdio.ts` `createLineReader`); a line that arrives before it is asked is queued. `dirness run` keeps its one-shot `askLine`.
- Slash commands (answered with no model call except `/learn`'s turn): `/new` deletes the binding; `/compact` calls `compactNow` on the bound session (or says no session yet); `/stop` aborts the active turn if there is one (CLI turns run synchronously, so it normally says `no active turn`); `/status` prints `model: <provider>/<model>`, `session: <id|(none)>`, `title: <title|(untitled)>`, `turn: idle`, `queue: 0`, `skills: <N>`, `jobs: <enabled cron_jobs>`, `version: <VERSION>`; `/skills` lists `- name: description`; `/learn <text>` runs a turn whose text is the learn prompt with `Keyword: <text>` and `forceReview`; `/title` shows the title or sets it (trimmed, max 120 chars); `/help` lists commands; `/exit` and `/quit` leave the REPL. An unknown `/name` prints `unknown command /name (try /help)`.
- Titles: `appendEntry` already sets the title from the first non-empty line of the first user message (trimmed, 80 chars) when empty; `/title <text>` and `dirness sessions rename <id> <title>` replace it; nothing rewrites it afterwards.
- `dirness sessions list` prints one line per session sorted by last activity desc: `id=… source=… kind=… entries=… bytes=… last=YYYY-MM-DD HH:MM binding=…|- title="…"` (`no sessions` when empty). `sessions delete <id>` removes the row (cascade entries/FTS, bindings) and the `tool-output/<id>` folder; unknown id exits 1. `sessions rename` needs an id and a non-empty title. `dirness grants list` prints `key=… tool=… payload=<JSON string> created=…` (`no grants` when empty); `revoke <key|all>` prints how many were revoked, exit 1 for an unknown key. `dirness memory show` prints `## MEMORY.md (N/cap chars)`, the content or `(empty)`, a blank line, then `USER.md`.
- CLI state commands (`sessions`, `grants`, `skills`, `chat`, `run`) ensure the home dirs and open the database; usage errors exit 2, missing ids exit 1.
- `dirness run` awaits `reviewIfDue` after printing its reply (a one-shot process would otherwise lose the review). CLI `run` and `chat` build the review provider and secret-value list through `cli/runtime.ts` (`reviewProviderFor`, `secretValuesFor`).

## D43 — Interactive TUI is the default local interface

**Status:** Accepted. **By:** Dika (2026-12-31 feedback: "typing dirness should enter the dirness chat", "let's use TUI"). The header stats layout is updated by D51.

**Decision:**

- `dirness` with no arguments enters interactive chat (`dirness chat` is the same entry point). On a TTY (stdin and stdout) it runs a full-screen TUI; when either stream is not a TTY (pipes, scripts, tests injecting `readLine`) it runs the existing line REPL unchanged.
- The TUI is built in-process with zero dependencies: `platform/terminal.ts` handles raw mode, alternate screen, SIGWINCH and output; `cli/keys.ts` parses raw key chunks; `cli/tui-render.ts` is a pure renderer producing exactly `rows` styled lines; `cli/tui.ts` is the `TuiSession` state machine plus `runTui`, sharing `cli/chat-runtime.ts` with the line REPL.
- Layout: a reverse-video header shows `dirness <version> · provider/model · ctx <context_window> · think <thinking> · <workspace directory> · cli:<session>` optionally followed by `YOLO`; narrow terminals drop version/session and left-truncate the directory with `…` so the tail stays visible. Below is the wrapped transcript (`you:` / `dirness:` blocks, `[tool]` lines, dim system lines, red errors), then a bordered input box with a block cursor and a one-line footer (status + key hints). An approval replaces the area above the input with a box showing tool, `dir`, command/args and `y allow once · a always allow (this dir) · n deny`.
- Keys: printable UTF-8 characters, Enter sends, Backspace/Delete, arrows, Home/End, Ctrl+A/E/U/K/W edit the line; Ctrl+C aborts the active turn or exits when idle; Esc aborts the active turn; Ctrl+D exits on empty input. Messages typed while a turn is active queue FIFO (slash commands still run immediately). Exiting aborts the active turn and waits for its partial message to be stored before returning.
- `/config` with no arguments opens the settings panel (↑/↓ select, Enter edits, Esc closes) backed by the same `setConfigValue` as `/config <key> <value>`.

**Rejected:** a TUI dependency (keeps runtime deps at zero and idle memory flat); replacing the line REPL for pipes/tests; building the TUI in the web app (web is not the focus now).

## D44 — `--yolo` skips the approval gate

**Status:** Accepted. **By:** Dika (2026-12-31 feedback: "we need to have yolo flag to allow everything").

**Decision:** `--yolo` is accepted by `dirness` / `dirness chat`, `dirness run`, and `dirness serve`. With yolo on, `TurnRunner` constructs its `ApprovalGate` with `yolo: true`; `ApprovalGate.request` returns `allow_once` before any grant lookup, pending row, ask call, or grant write. Every gated tool (bash, schedule create, skill delete, helper bash) runs without a prompt. The TUI header shows a `YOLO` badge. `tools.bash.approval = "never"` remains the persisted config-level equivalent; `--yolo` is a per-invocation override and is never written to config.

**Rejected:** treating `always` as auto-approve (it would persist grants the user never chose); hiding yolo from the TUI header.

## D45 — "Always allow" grants are directory-scoped per tool

**Status:** Accepted. **By:** Dika (2026-12-31 feedback: "if I allow in this project e.g. bash call, it should be always allow in that dir. will re-ask if directory in different, just like pi"). **Supersedes:** the exact-payload grant scope in D18 and D27.

**Decision:**

- Every approval request carries `scope` = the real path of the turn's workspace directory. An `always` decision stores one grant `(tool, payload = scope)` in `grants`; any later call of that tool in that workspace directory skips the prompt, regardless of command string or schedule spec. A different workspace directory asks again. This is uniform across `bash`, `schedule` create, `skill_manage` delete, and helper `bash` (helpers share the parent's scope).
- Pending approvals carry `scope`; CLI prompts show `dir: <scope>` and `[a] always (this dir)`; Telegram approval text includes `dir: <scope>` and the decided message says `approved (always allow in this dir)`; `grants list` shows the directory as the payload. Existing pre-D45 exact-payload grants no longer match; clear them with `dirness grants revoke all`.
- `ApprovalGate` gives each pending approval a derived `AbortSignal` that aborts on turn abort and on approval timeout, so gateways can clear their prompt in both cases.

**Rejected:** exact command/spec grants (the reported problem: always vs once looked identical for bash); per-command prefix grants (ambiguous); session-only grants (not durable); per-tool config allowlists.

## D46 — `agent.thinking` reasoning level

**Status:** Accepted as proposed default. **By:** proposed default (requested "thinking level" in the TUI/config). **Supersedes:** the thinking-replay clause of D29 for signed Anthropic thinking blocks.

**Decision:** New config key `agent.thinking` = `off | low | medium | high`, default `off`, validated by the loader and shown in `config.example.toml`. `buildRequest` attaches `thinking` to `StreamRequest` only when not `off`. The OpenAI-compatible adapter sends `reasoning_effort: <level>`; the Anthropic adapter sends `thinking: {type: "enabled", budget_tokens}` with budget `min({low: 1024, medium: 4096, high: 8192}, max_tokens - 1024)` only when that budget is at least 1024 (Anthropic requires `max_tokens > budget_tokens`). Anthropic `thinking_delta` text and `signature_delta` are stored on the assistant entry (`thinking`, `thinkingSignature`) and replayed as a leading `thinking` block before tool use, which Anthropic requires for extended thinking with tools; this supersedes the "thinking never sent back" clause of D29 for Anthropic signed thinking blocks only (OpenAI `reasoning_content` is still not replayed). Compaction and review calls omit thinking. The TUI header shows `think <level>`; `/config thinking <level>` changes it live and persists it.

**Rejected:** provider-specific config keys; defaulting to a non-off level (providers that reject reasoning fields would break); enabling Anthropic thinking without replaying signed blocks (Anthropic rejects the next tool-loop request).

## D47 — `/config` slash command edits live settings

**Status:** Accepted. **By:** Dika (2026-12-31 feedback: "add slash config on TUI to change configs on the fly").

**Decision:** `/config` is a shared built-in command (`config` added to the reserved command names). No arguments lists editable settings; `/config <key>` shows one; `/config <key> <value>` validates, persists to `config.toml` through a line-based TOML patch that preserves comments and other keys (`config/toml-edit.ts`, written atomic mode 0600), then mutates the live `Config` object. Accepted keys are the dotted path or the short name: `agent.model` / `model`, `agent.context_window` / `context_window`, `agent.max_output_tokens` / `max_output_tokens`, `agent.thinking` / `thinking`, `tools.bash.approval` / `approval`. The loop reads model, context window, max output tokens, thinking, bash approval, and review model/provider from the live config each turn, so changes apply without a restart. Provider profile/secret changes are not editable here (edit config.toml/secrets.toml and restart). The TUI `/config` panel calls the same `setConfigValue`.

**Rejected:** rewriting the whole TOML file (loses comments/order); requiring a restart; editing providers or secret values from chat.

## D48 — Interactive `dirness serve` setup

**Status:** Accepted. **By:** Dika (2026-12-31 feedback: "dirness serve should set up the whole thing and ask for things if it's not there yet in the config/secret").

**Decision:** When `dirness serve` runs with stdin and stdout both TTYs, it first calls `ensureServeSetup`, which asks only for missing pieces and makes no changes/network calls when everything is present:

- Provider: if the agent provider profile names an `api_key` secret absent from env and `secrets.toml`, prompt and write it to `secrets.toml` (0600).
- Web: if enabled and its token secret is missing, generate a 32-byte base64url token, store it as the configured secret, and print it once so it can be pasted into the web page.
- Telegram: if enabled, prompt for the bot token when missing (validate via `getMe`; up to 3 tries; empty skips and writes `[telegram] enabled = false`; a valid token is saved and re-enables Telegram). If `allow_users` is empty, ask the user to send a private message to the bot and press Enter (discover the first private message's `from.id` via `getUpdates` for up to 20 s) or type their numeric id; save `[id]` to `config.toml`.
- It never echoes the provider key or bot token. `--setup` requires a TTY (exit 2 otherwise) and forces the Telegram prompt even when `telegram.enabled = false`. `--yolo` on serve passes yolo to every turn. Non-TTY behavior is unchanged: missing enabled-gateway secrets still exit 2 naming the secret.

**Rejected:** a separate `dirness setup` command as the only path; prompting from systemd/non-TTY; storing token values in config.

## D49 — Telegram approval messages edit in place on decision

**Status:** Accepted. **By:** Dika (2026-12-31 feedback: "telegram bot should change the message once it's approved/rejected").

**Decision:** The Telegram gateway records each approval's `message_id` and text. On a decision from inline buttons, `/approve`/`/deny`, turn abort, approval timeout (via the derived approval signal), or server stop, it calls `editMessageText` with the original text plus `\n\n→ <outcome>` and an empty inline keyboard. Outcome labels: `approved (allow once)`, `approved (always allow in this dir)`, `denied`, `denied (expired)`, `cancelled (expired or stopped)`, `cancelled (server stopped)`. Edit failures log `telegram_edit_failed` and never block the decision or turn. The approval message text includes `dir: <scope>` when available.

**Rejected:** sending a second message (leaves stale buttons); deleting the approval message (loses the audit trail); editing only on callback but not on timeout/abort.

## D50 — `dirness update` and `dirness uninstall`

**Status:** Accepted. **By:** Dika (2026-12-31 feedback: "add dirness update and dirness uninstall").

**Decision:**

- `dirness update [--version <tag>]` is an explicit manual update, not auto-update (D20 still stands). It uses the same release assets and URL rules as `install.sh`: `DIRNESS_RELEASE_BASE` wins when set (mirrors/tests), otherwise a `--version` tag selects `releases/download/<tag>` and no tag selects `releases/latest/download`; assets are `dirness-linux-arm64` and `dirness-linux-arm64.sha256`. The binary SHA-256 is verified before use, then the bytes are staged next to the target as `.dirness.new.<id>` (mode 0755), executed with `--version` to prove the download runs on this machine, and atomically renamed over the running executable (`process.execPath`). It refuses non-Linux/non-arm64 hosts (exit 2) and refuses when `process.execPath` is `bun` (source run, exit 1). Any download/checksum/verify/rename failure exits 1, removes the staging file, leaves the installed binary untouched, and prints `dirness update: <reason>`. Config, secrets, and data are never touched by update.
- `dirness uninstall [--yes] [--keep-data]` removes the installed binary (`process.execPath`; skipped with a note when running from `bun`) and the runtime home (`DIRNESS_HOME`, including config, secrets, database, sessions, skills, memory). On a TTY it asks `Remove <paths>? [y/N]`; non-interactive runs require `--yes` (exit 2 otherwise); declining prints `cancelled` and exits 1 with nothing removed. `--keep-data` removes only the binary. It refuses when the runtime home resolves to `/` or `$HOME` (exit 1, nothing removed). It never runs `sudo` or edits systemd; after removing a binary it prints the `systemctl disable --now dirness && rm /etc/systemd/system/dirness.service` cleanup command.

**Rejected:** silent background auto-update (D20, unattended restarts); invoking `install.sh` from the binary via a shell (needs curl/sh and bypasses in-process tests); deleting data without confirmation or `--yes`; removing a `bun` executable on source runs; editing systemd units as root from the binary.

## D51 — TUI context gauge and TPS stats

**Status:** Accepted. **By:** Dika (2026-12-31 feedback: "add TPS stats", "also add total token in current context window. so user know how far they are from auto compaction"). **Updates:** the header layout in D43.

**Decision:**

- Context gauge: the header shows `ctx <used>/<window> · auto <budget>`. `used` is the scaled token estimator of the next prompt (`estimateRequestTokens(buildRequest(...)) * TokenScale` over the active branch), the same rule `prepareRequest` uses to decide compaction; `budget` is `contextBudgetTokens(config)` = `floor(context_window * max_context_ratio) - max_output_tokens`. It refreshes at session start (existing binding), after each turn, after slash commands, and after `/config` edits. Token counts display as `12.4k`, `98.3k`, `1M`. On narrow terminals the `auto` segment is dropped before the thinking level, and version/session drop first; the directory tail always stays.
- TPS: `TurnRunner` measures wall time around each `streamAssistant` call that reports output tokens and sums it into `TurnResult.generationMs`; `TurnResult` also carries the `context` snapshot. After a normal turn the TUI footer shows `tokens <in> in / <out> out · <tps> tok/s` (`tok/s` is output tokens divided by summed model streaming time, excluding tool and approval time; omitted when either number is zero).
- `TurnRunner.contextUsage(sessionId)` exposes the same snapshot for startup and refresh. No database schema change.

**Rejected:** estimating TPS from streamed character deltas (provider usage is authoritative); including tool/approval time in TPS (distorts generation speed); showing only the configured window without the compaction threshold (users could not see how close auto-compaction is).

## D52 — Slash aliases and Telegram `/restart`

**Status:** Accepted. **By:** Dika (2026-12-31 feedback: "i need is new, compact, model, thinking/reasoning (both should point to same function), quit/exit. and restart for telegram to restart the service remotely, not the machine").

**Decision:**

- Shared built-in commands now include `/model [name]` (reads/sets `agent.model`), `/thinking [level]` and `/reasoning [level]` (both call the same `applyConfigSetting("agent.thinking")` function), `/exit` and `/quit` (listed by `/help`; leave the local chat and return a local-only notice from Telegram). `/model` and the thinking aliases reuse `/config`'s `setConfigValue` path: validate, patch `config.toml`, apply live, so they work in TUI, line chat, and Telegram when `configFile` is available. All new names are reserved against extension collisions.
- `/restart` works only in a host that supplies `CommandContext.restartService` (Telegram under `dirness serve`). `executeSlashCommand` returns `restarting dirness service…` with `restart: true`; Telegram sends that reply first, then calls `onRestartRequested`. `cmdServe` waits for the outcome, stops the serve handle cleanly, then:
  - under systemd (`INVOCATION_ID` or `JOURNAL_STREAM` present) exits with code 1 so the unit's `Restart=on-failure` starts a fresh process (loading a new binary/config);
  - otherwise spawns a detached copy of this program (`selfCommand()`, detached stdio) and exits 0.
  It restarts only the dirness service, never the machine. TUI/line chat reply `restart is only available in dirness serve (Telegram)`.

**Rejected:** rebooting or rebooting via systemctl; running sudo/systemctl from the service; an in-process reload that would miss a newly updated binary; restarting before the Telegram reply is delivered.

## D53 — TUI `/model` picker queries the provider's `/models`

**Status:** Accepted. **By:** Dika (2026-12-31 feedback: "slash model should open the model picker. and we should do query to opencode since i'm not enabling every model").

**Decision:**

- Model listing lives in `providers/network.ts`: `listProviderModels(profile, apiKey)` sends `GET <base>/models` with the same auth headers as `doctor --network` (Bearer for OpenAI-compatible profiles including opencode, plus `x-opencode-session` affinity; `x-api-key` + `anthropic-version` for Anthropic), a 10s timeout, and key sanitization in errors. It parses OpenAI `{ data: [{ id }] }`, `{ models: [...] }`, and bare arrays, dedupes and sorts ids, and returns `no models returned` for empty lists. `listAgentModels(config, secrets)` resolves the active `agent.provider` profile and its secret name before calling it.
- `cmdChat` injects `listModels: () => listAgentModels(config, store)` into `ChatRuntime`; `startServe` injects the same into `TelegramGateway`; tests inject stubs. In the TUI, `/model` with no arguments opens a `model` panel that shows `loading models…`, then the provider list with the active model marked `(current)`. Up/Down/Home/End move the selection through a scrolling window; Enter saves the choice through `setConfigValue` (updates `config.toml` live) and closes; Esc closes and invalidates a pending load. Errors render inside the panel. In Telegram, `/model` with no arguments sends an inline keyboard (one button per model, capped at 90 shown, current marked `✓`); clicking answers `model set: <name>`, saves through `setConfigValue`, edits the picker message, and expires the per-chat choice list. `/model <name>` remains a direct set in every interface; `--model` is not added.
- Model listing only runs when the picker opens, never at startup. No model catalog is stored.

**Rejected:** a hardcoded or config-limited model list; querying every provider profile instead of the active one; making `/model` require network access for direct sets; caching results across process runs.

## D54 — Web chat parity with the TUI (mobile viewport)

**Status:** Accepted. **By:** Dika (2026-12-31: "before bumping, can you open the web UI from device with mobile viewport? I want to see how it look like first. it should more or less have the same information as the TUI").

**Decision:**

- `GET /api/status` (bearer-gated) returns `version`, `provider`, `model`, `thinking`, `workspace`, `contextWindow`, `budgetTokens`, `context: { usedTokens, budgetTokens, contextWindow }`, `sessionId`, `bindingSessionId`, and `yolo`. An optional `?session=<id>` computes context for that session via `runner.contextUsage`; otherwise it uses the `web:main` binding. With no session it returns used 0 at the configured window/budget. `WebGatewayOptions.yolo` is passed from `startServe`.
- `turn_end` events now carry `generationMs` and `context` (same values as `TurnResult`), so gateways can show tokens/s and live context without another request. The web chat header mirrors the TUI header: `dirness <version>`, `provider/model`, `ctx <used>/<window> · auto <budget>`, `think <level>`, `dir <workspace>`, `session <id>`, and a `YOLO` badge when active. The status footer shows `turn active…` during streaming, then `tokens <in> in / <out> out · <tps> tok/s`; the approval card shows label, queued count, and `dir: <scope>`.
- Mobile layout: `viewport-fit=cover`, flex column filling `100dvh`, safe-area bottom padding, horizontally scrollable tab row, touch-sized controls, no horizontal overflow at 390x844. On load the chat restores the session bound to `web:main` so the transcript is not blank. Auth view is visible when `.hidden` is removed (`.auth` display fix). Static assets stay dependency-free with no external URLs.
- Preview verification uses the real `web/` files with a mock API at 390x844 in headless Chromium; backend behavior is covered by web gateway tests.

**Rejected:** a separate mobile-only page; duplicating the context estimator in browser JS; hiding status info on phones; adding polling/SSE just for status (the status endpoint plus turn_end context is enough).

## D55 — TUI chat style, numbered approval selection, `/yolo`, cache hit rate

**Status:** Accepted. **By:** Dika (2026-12-31: "remove the you and dirness; made it chat style. my prompt is on the right, What your reply and all the tool calls is happening on the left; approval should record the keyboard on input, no need for pressing enter; approval should also be selectable by using number, tart from 1; approval should be allow to be selected using arrow and enter key; add slash yolo command, this should available in telegram as well. it's a yolo toggle, off by default" + "add cache hit rate on percentage using XX.X% style next to TPS").

**Decision:**

- TUI transcript drops the `you:` / `dirness:` speaker labels. User blocks are right-aligned bubble blocks (max 78% width, 2-col margin, cyan bold); assistant text is left-aligned with a 2-col margin; tool lines remain left `[tool] <name> ...`; system/error lines stay left. The framing is purely presentational; stored messages do not change.
- Approval panel lists three numbered choices: `1 Allow once`, `2 Always allow (this dir)`, `3 Deny`. Pressing `1`/`2`/`3` resolves immediately without Enter (as do `y`/`a`/`n`); Up/Down (also Left/Right/Home/End) move the highlighted selection and Enter confirms it; Esc denies; Ctrl+C denies and aborts. Selection starts on `Allow once`; single-key input is handled by the approval panel, never typed into the input box.
- `/yolo` is a shared built-in command (`/yolo` toggles; `/yolo on|off` sets) wired to a live in-memory `ApprovalGate` toggle via `TurnRunner.setYolo/toggleYolo`; default off (except `--yolo`), not persisted to config, resets on restart. Available in TUI, line REPL, and Telegram `/yolo`; TUI header shows `YOLO` live. `yolo` is a reserved extension command name.
- The TUI footer is `tokens <in> in / <out> out · <tps> tok/s · cache hit XX.X%` (tokens/s omitted when unmeasurable; cache hit rate = `cacheReadTokens / inputTokens * 100`, clamped 0-100, one decimal, `0.0%` when input tokens is zero). `turn_end` events now carry `usage.cacheReadTokens` so the web app shows the same footer stat.
- `/api/status` now reads YOLO through a live `yoloEnabled` callback (startServe passes `runner.yoloEnabled`), superseding the static-flag wiring described in D54.

**Rejected:** background-color chat bubbles (not portable across terminals); requiring Enter for number keys; making `/yolo` persist across restarts; rebooting/restarting on `/yolo`; changing stored transcripts to embed alignment.

## D56 — Model limits come from provider `/models`, not config

**Status:** Accepted. **By:** Dika (2026-12-31: "why context_window is something configurable? and max output token too? that's not something user configurable right?" … "yes do that instead of what we're doing now. we do not need that. this is my personal harness. opencode-go already provide those values").

**Decision:**

- Remove `agent.context_window` and `agent.max_output_tokens` from `Config`, `createDefaultConfig`, the `config.toml` loader allowlist, `EDITABLE_SETTINGS`/`/config`, and `config.example.toml`. Legacy `agent.context_window`/`agent.max_output_tokens` keys in existing files are accepted and ignored (no validation, no effect) so existing homes boot; `/config` rejects them as unknown settings.
- `ProviderModelList` now parses and carries per-model limits in `limits?: Record<string, ModelLimits>` where `ModelLimits = {contextWindow, maxOutputTokens}`. Opencode's `limit: { context, output }` is the primary shape; common OpenAI-compatible fallbacks (`limit.context_length`/`max_output_tokens`, top-level `context_length`/`max_output_tokens`/`max_completion_tokens`, `top_provider.max_completion_tokens`) are also read. Both numbers must be positive integers; entries missing either carry no limits.
- A new `providers/model-limits.ts` owns `ModelLimits`, `ModelLimitsError`, `resolveListedModelLimits(provider, model, list)` and `lookupModelLimits`. Missing limits, a missing model, or a failed listing is an explicit `ModelLimitsError`; no 128k/4096 fallback exists.
- `TurnRunner` requires `modelLimits` (or a lazy `resolveModelLimits` for line REPL) and exposes `modelLimits`, `setModelLimits`, `ensureModelLimits`, `baseContextUsage`. All loop consumers (`contextBudgetTokens`, `keepRecentBudgetTokens`, compaction, helpers, review, `contextUsage`, request `max_tokens`) read these limits, not config. Summary output is capped by `min(context.summary_max_tokens, limits.maxOutputTokens)`.
- Boot resolution: `startServe`, `cmdRun`, and interactive `cmdChat` fetch `/models` and resolve the active model before constructing the runtime (missing/unknown limits exit 2). Non-TTY line chat resolves lazily on first turn or on a `/model` change via the same resolver. Tests inject `modelLimits` through the harness/options.
- Model changes resolve limits before saving: `/model <name>` and `/config model` use a command-context `resolveModelLimits` hook when the host has `listModels`; TUI/Telegram pickers carry each entry's limits from the listing and reject models without limits. Applying a model change calls `runner.setModelLimits(limits)` so the same live model change updates the header/status budget and next request immediately. Web `/api/status` and TUI header read runner limits; `/api/status` keeps the same fields.
- Tests: `tests/models.test.ts` covers opencode limits and resolution errors; TUI/Telegram tests assert picker/direct model changes update `runner.modelLimits`; config tests assert legacy keys are ignored and `/config` rejects removed settings.

**Rejected:** keeping configurable fallbacks (128k/4096); silently defaulting when the provider lacks limits; requiring restart after `/model`; fetching limits on every turn or storing them in `config.toml`; a provider-specific hardcoded model table.

## D57 — Remove web bearer token; Tailscale access via `web.bind`

**Status:** Accepted. **By:** Dika (2026-12-31: "what does it need to open the dirness using tailscale network? the random api key that serve as a secret? i don't think I need security at this point. let's remove that!").

**Decision:**

- Remove the web bearer token completely: `WebConfig` drops `token`; `createDefaultConfig` drops it; `config.example.toml` drops `[web] token`; the loader accepts legacy `web.token` keys and ignores them so existing homes boot; `/config` never had it; setup no longer generates or prints a web token; `secretValuesFor`, serve redaction/secret-scan, and `doctor` no longer reference `web.token`. Existing `web` entries in `secrets.toml` are harmless and unused.
- `WebGateway` takes no `token`; all `/api/*` routes are open with no `Authorization` check or 401 path. Static assets remain open. Network exposure is the access-control boundary (loopback, Tailscale, SSH tunnel, or whatever bind the owner chooses).
- Web UI removes the token button, auth panel, `localStorage` token, `Authorization` headers, and 401 handling; it opens straight to Chat and shows API errors inline. CSS for the auth panel and token button is removed.
- Keep `web.bind` default `127.0.0.1` (least surprise for localhost) and document Tailscale setup: set `[web] bind = "0.0.0.0"` or the Pi's `tailscale ip -4` address, restart `dirness serve`, and open `http://<tailscale-ip>:8787` from any tailnet device; alternatively leave loopback and run Tailscale Serve. README/INSTALL/OPERATIONS call this out.
- Tests: web gateway tests assert open API without auth and that a bogus Authorization header is ignored; setup tests assert no web secret is generated; config tests assert legacy `web.token` is ignored; static page tests assert no token UI/`dirness_token` remain.

**Rejected:** keeping the token as optional (still required a key/secret step); binding `0.0.0.0` by default without asking (changes existing localhost exposure); removing `web.bind` config (Tailscale users still need to choose an interface); OAuth/Tailscale identity middleware in-app (out of scope; network provides it).
