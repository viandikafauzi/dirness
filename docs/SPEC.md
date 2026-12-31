# dirness — Specification

Version 1 (draft, 2026-12-31). This file is the behavior contract. `docs/DECISIONS.md` holds the why, the rejected alternatives, and which choices Dika made versus which are proposed defaults.

## 1. Purpose

dirness is Dika's personal agent harness. It runs on a Raspberry Pi 4B, always on, reachable from Telegram and from a local web page. It gives one model a small set of tools, a durable session history, memory, a skill library it can write and improve itself, helpers, and scheduled work.

The shape comes from three ideas:

1. **Pi-style core.** A small prompt, a small tool list, append-only history, and the model figures out the rest through `bash`. Extensions are TypeScript modules in the same process that add tools, commands, hooks, and providers.
2. **Hermes-style skills and memory.** Markdown skills advertised by a short description and loaded on demand. Markdown `MEMORY.md` and `USER.md` injected every turn. A combined post-turn review updates both.
3. **Pi constraints first.** One process, one runtime binary, one SQLite file, no fixed-interval tickers, no native modules, no feature that costs idle memory or SD-card writes without a reason.

## 2. Target and constraints

- Hardware: Raspberry Pi 4B only. 64-bit Raspberry Pi OS (Debian family, Linux aarch64). 2 GB RAM or more. systemd.
- Build artifact: one compiled binary for `bun-linux-arm64`, placed at `~/.local/bin/dirness`.
- Source may run on a Linux development machine for tests. x86 builds are not released, supported, or made compatible on purpose.
- Single user: Dika. Single process. No multi-tenant concepts, no roles, no accounts.
- Runtime home: `~/.dirness/`, overridable with `DIRNESS_HOME`. State is one SQLite file plus markdown files (skills, memory), extension modules, and tool-output files.
- Network: outbound HTTPS to the configured provider and to `api.telegram.org`; inbound only the loopback web port. No telemetry, no auto-update, no remote service.

## 3. Decided scope

Pinned by Dika or chosen by Dika when asked:

- **Target:** Raspberry Pi 4B (arm64), always on. No other device.
- **User:** one person, Dika.
- **Gateways:** Telegram and web only. A local CLI remains a development and operations tool.
- **Tool surface:** as minimal as Pi's. Core tools are exactly:
  `read`, `write`, `edit`, `bash`, `skill_manage`, `memory`, `delegate`, `schedule`.
- **Skills:** Hermes-style markdown skill system that creates and improves skills on the fly.
- **Memory:** Hermes-full. `MEMORY.md` and `USER.md` markdown files injected into every request, edited through the `memory` tool, plus FTS5 search over past sessions through the same tool. No separate session-search tool.
- **Review:** one combined post-turn review updates both skills and memory, Hermes-style, on one trigger and one input cap.
- **Subagents:** a `delegate` tool. Blank in-process helpers with isolated context, up to two at once, running to completion and returning their results.
- **Cron:** a minimal scheduler plus a `schedule` tool. One timer set for the next due job. A job is a prompt or a shell command and posts its output back to its chat.
- **Extensions:** skills plus a Pi-style in-process TypeScript extension API loaded from `~/.dirness/extensions/`, able to register tools, commands, hooks, and providers.
- **Storage:** one SQLite database for sessions, search index, bindings, cron, approvals, grants, usage, skill usage. Markdown stays on disk for skills and memory; large tool output spills to files.
- **Web:** a richer web app (chat, sessions, skills viewer, memory viewer, usage numbers).
- **MCP:** excluded. Dika does not use it.
- **Decisions live in this repo.** Every choice is recorded in `docs/DECISIONS.md`.

## 4. Open questions

Anything not in section 3 is still open and is not excluded silently. Known open points:

- Any SaaS or chat platform other than Telegram and web.
- Any device other than the Pi 4B.
- Images, audio, or video input and output.
- Multiple model providers beyond the two built-in wire formats and extension-registered providers.
- Additional built-in personas or themes (a local TUI exists; see 5.3).
- Cost estimation in dollars (v1 shows token counts only).

When one of these matters, add a question and a `Dxx` entry before building it.

## 5. Interfaces

### 5.1 Telegram gateway

- Long polling with `getUpdates` only. No webhook mode.
- One bot. Token is a secret name in config. Only user IDs listed in `telegram.allow_users` are accepted. Every other message is dropped silently.
- A session is bound to the private chat id: `tg:<chat_id>`. Only private chats with an allowed user are handled in v1; groups are deferred (D28).
- Replies are plain text (no Markdown parse mode). Long replies are split on newline boundaries into chunks under 4000 characters and sent in order.
- While a turn runs for a chat, the bot sends `sendChatAction("typing")` every 4 seconds. The timer is cleared when the turn ends.
- Partial streamed text is not edited into messages in v1. The user sees typing, then the final reply.
- Built-in commands, answered by the harness with no model call except `/learn`:
  - `/new` — end the binding's current session and start a fresh one on the next message.
  - `/compact` — run compaction now on the bound session.
  - `/model [name]` — with no argument, query the active provider's `GET /models` (opencode included) and open a picker: a selectable panel in the TUI (`↑/↓`, Enter saves) and an inline keyboard in Telegram (`✓` marks current, clicking saves); with a name, resolve that model's context/output limits from `/models`, then set `agent.model` directly (saved live to config.toml; D52, D53, D56). Model limits are never config: they come from the provider listing (`limit.context`/`limit.output` etc.) and apply live with the model (D56).
  - `/thinking [level]` and `/reasoning [level]` — show or change `agent.thinking`; both call the same function (D52).
  - `/stop` — abort the active turn in this chat.
  - `/status` — model, session id, active turn state, queue length, skill count, scheduled job count, version.
  - `/skills` — list skill names and descriptions.
  - `/approve` and `/deny` — answer the pending approval in this chat; inline buttons do the same.
  - `/learn <text>` — start a turn with the skill-writing instruction and keyword `text`, and mark the combined review due after it.
  - `/config [key] [value]` — list, show, or change a live setting (D47).
  - `/yolo [on|off]` — toggle the process-wide approval bypass live; off by default, not persisted (D55; TUI, line REPL, Telegram).
  - `/restart` — in `dirness serve` (Telegram), reply `restarting dirness service…` and restart the dirness service process only, not the machine (D52).
  - `/exit` and `/quit` — leave the local chat; from Telegram they reply that exit is local-only (D52).
- Approval requests use inline keyboard buttons: `Allow once`, `Always allow`, `Deny`. The message shows the tool, the workspace directory (`dir: ...`), and the full command/args. After the decision (button, `/approve`/`/deny`, timeout, abort, or stop) the message is edited in place to show the outcome and its keyboard is removed (D49).
- Extension commands are invoked with the same `/name` syntax. An extension cannot register a name that collides with a built-in command; the collision is logged and the extension command skipped.

### 5.2 Web gateway

- One HTTP server bound to `127.0.0.1:<port>` by default. There is no app-level web auth (D57); access control is the network's job (loopback-only, SSH tunnel, `tailscale serve`, or set `web.bind` to `0.0.0.0` / the Tailscale interface IP).
- Static single page app at `/`: `index.html`, `app.js`, `style.css`, no build step, no framework, no external CDN. Assets are embedded in the binary. The chat view is mobile-first with `viewport-fit=cover`, a horizontally scrollable tab row, and a TUI-style status header (`provider/model`, `ctx used/window · auto budget`, `think level`, workspace dir, session id, `YOLO`) plus a `turn active…` / `tokens N in / M out · T tok/s · cache hit XX.X%` footer (D54, D55). On load it restores the `web:main` bound session.
- API routes are open (no bearer token): `GET /api/status[?session=<id>]` returns the TUI-header values and context estimate; `turn_end` events carry `generationMs` and `context` (D54).
- `POST /api/chat` with `{sessionId?, text}` starts a turn or queues it. Response is HTTP 200 with `Content-Type: application/x-ndjson`, a stream of harness events until the turn ends:
  - `{"type":"turn_start","turnId":"...","sessionId":"..."}`
  - `{"type":"text_delta","delta":"..."}`
  - `{"type":"tool_start","toolCallId":"...","tool":"bash","args":{...}}`
  - `{"type":"approval_request","approvalId":"...","tool":"bash","args":{...}}`
  - `{"type":"tool_end","toolCallId":"...","isError":false,"durationMs":120}`
  - `{"type":"turn_end","stopReason":"end_turn","usage":{"inputTokens":0,"outputTokens":0}}`
  - `{"type":"error","message":"..."}`
- `POST /api/approvals/:id` with `{"decision":"allow_once"|"always"|"deny"}` resolves a pending approval.
- `GET /api/sessions` lists sessions (id, title/first line, source, binding, message count, last activity).
- `GET /api/sessions/:id` returns the compacted message view, tool calls, and turn usage.
- `POST /api/sessions/new` starts a fresh session for the web binding.
- `GET /api/skills` lists skills from the live index (name, description, path, use count, last used).
- `GET /api/skills/:name` returns the skill body and supporting file names.
- `GET /api/memory` returns `MEMORY.md` and `USER.md` contents with their sizes against their caps.
- `GET /api/usage?range=day|week|month|all` returns token counts grouped by day and model (input, output, cache read, cache write, turn count). No dollar estimates in v1.
- The page has five views in a top bar: **Chat**, **Sessions**, **Skills**, **Memory**, **Usage**.
  - Chat: session picker, message list, input box, streamed assistant text, a line per tool call, approval buttons, New session button.
  - Sessions: list, open a session into Chat, delete.
  - Skills: read-only list and body viewer.
  - Memory: read-only view of both files with their character counts and caps.
  - Usage: token tables per day and per model, totals for the selected range.
- No settings editor, no skill editor, no memory editor in the web page in v1. Changes go through the agent, the filesystem, or the CLI.

### 5.3 Local CLI (development and operations)

- `dirness` with no arguments enters interactive chat on a local session (the same entry point as `dirness chat`). On a TTY it runs the TUI; when stdin or stdout is not a TTY it runs the line REPL. `--yolo` skips every approval (D44).
- `dirness serve [--yolo] [--setup]` — run the always-on process: Telegram poller, web server, turn queue, scheduler. On a TTY it first runs interactive setup for missing config/secret values (provider key, Telegram bot token and allowed user; D48, D57); `--setup` requires a TTY and also prompts for Telegram when it is currently disabled. Non-TTY runs keep the exit-2 behavior for missing enabled-gateway secrets.
- `dirness run [--session <id>] [--new] [--yolo] "<prompt>"` — one turn on a local session (`cli:<id>`, default `cli:default`), print the final text to stdout; tool/approval prompts on stderr/stdin.
- `dirness chat [--session <id>] [--yolo]` — interactive chat over the same loop (`cli:<id>`, default `cli:chat`). On a TTY the full-screen TUI shows a header with model, context usage (`ctx <used>/<window> · auto <compaction budget>`), thinking level, workspace directory, session id (and `YOLO` when active), a scrollable chat-style transcript (no `you:`/`dirness:` labels; user blocks right-aligned, assistant text and tool calls left-aligned, D55), an input box, and a status/hint footer; a completed turn's footer shows `tokens <in> in / <out> out · <tps> tok/s · cache hit XX.X%` (D51, D55); approvals appear as a numbered panel (`1`/`2`/`3` resolve immediately, arrows + Enter select, `y`/`a`/`n` shortcuts, `2` = always allow in this dir, D55) and `/config` with no arguments opens a settings panel. When stdin or stdout is not a TTY it is the minimal line REPL: plain lines run turns, assistant text streams to stdout, the banner, `dirness> ` prompt, tool lines, errors, and approval prompts go to stderr. Built-in slash commands (`/new`, `/compact`, `/model`, `/thinking`, `/reasoning`, `/stop`, `/status`, `/skills`, `/learn`, `/config`, `/yolo`, `/title`, `/help`, `/exit`/`/quit`); an unknown `/name` prints an error and makes no model call.
- `dirness doctor [--network]` — version, `process.arch`, Bun version, config validity, secret presence, directory checks, SQLite integrity and schema version, skill count, extension count, scheduled job count; with `--network` also validates provider reachability and the Telegram token.
- `dirness skills list` / `dirness skills show <name>`.
- `dirness update [--version <tag>]` — download the latest (or tagged) release binary, verify its SHA-256, verify the staged binary runs, and atomically replace the installed executable; Linux arm64 only; refuses source (`bun`) runs; failures leave the binary untouched (D50).
- `dirness uninstall [--yes] [--keep-data]` — confirm (or require `--yes` non-interactively), then remove the installed binary and runtime home; `--keep-data` keeps the home; refuses to remove `/` or `$HOME`; never edits systemd (D50).
- `dirness memory show` — print `MEMORY.md` and `USER.md` with char counts against their caps.
- `dirness sessions list` / `dirness sessions delete <id>` / `dirness sessions rename <id> <title>` — the list shows id, source, kind, entry count, data bytes, last activity, binding, and title.
- `dirness grants list` / `dirness grants revoke <key|all>`.

## 6. Turn lifecycle

1. An interface receives user text plus a binding key (`tg:<chat>`, `web:main`, `cli:<id>`).
2. The binding resolves to a session, or a new session row is created and the binding stored.
3. If a turn is already active, the message waits in a single FIFO queue (default max 10; beyond that the user gets "queue full, wait a moment"). There is one active turn in the whole process.
4. Before storing the user message, the harness snapshots `MEMORY.md` and `USER.md` and collects any pending skill-index delta. It stores the user entry with:
   - `text`: exactly what the user typed;
   - `context`: the memory blocks (and skill delta note, if any) as of this turn.
   The user entry is appended before any model call.
5. The loop runs (section 7) and emits harness events. Gateways translate events for their transport. Gateways show `text`, never `context`.
6. The final assistant text is appended as an assistant message. On error or abort the partial text is appended with the matching `stopReason`.
7. The interface delivers the reply. The turn ends and the queue advances.
8. After delivery, if the combined review trigger fired (section 9.4), the review runs without blocking the reply.

The timestamp line `[<YYYY-MM-DD HH:MM> <timezone>, <platform>]` is added in the request rendering (section 10.2) from the entry timestamp, not stored in the user text.

## 7. Agent loop

One `runTurn(session, userText, signal)`:

```
store user message (text + context snapshot)
iterations = 0
loop:
  if signal aborted: stop
  compactIfNeeded()                    # section 10; may append a compaction entry
  request = buildRequest(session)      # static system prompt + active history + tool schemas
  assistant = streamAssistant(request) # retries before first delta; stored when finished
  store assistant message
  if assistant.stopReason in {error, aborted}: stop
  calls = assistant.toolCalls
  if calls is empty: stop
  if assistant.stopReason == length:
      store an error tool result per call ("response hit the output limit; re-issue with full arguments")
      continue
  if iterations >= agent.max_tool_iterations:
      store an error tool result per call
      make one final request with tools disabled asking for a short status
      stop
  for each call, in order (sequential in v1):
      result = runTool(call)           # validate args, hooks, approval gate, execute, cap output
      store toolResult message
  iterations += 1
```

Rules:

- Tool schemas are built at process start from the eight core tools plus tools registered by loaded extensions, and are frozen for the session.
- Tool execution is sequential in v1. The loop shape leaves room to execute independent tools concurrently later without changing transcript rules.
- A tool argument validation failure, unknown tool, denied approval, timeout, or thrown error becomes a `toolResult` with `isError: true` and a readable message. The loop continues so the model can recover.
- `max_tool_iterations` is `agent.max_tool_iterations`, default 50.
- The entire turn shares one `AbortSignal`. `/stop`, web cancel, shutdown, and a parent abort (for helpers) abort it. The signal reaches provider streaming and tool execution; `bash` kills its whole process group.
- A provider failure before the first streamed delta is retried per section 11.4. A failure after the first delta is not retried; the partial message is stored and the turn ends with an error.
- Hooks registered by extensions run at the seams listed in section 8.6. A hook failure is logged and the step continues; a hooks that blocks a tool (before-tool hook) follows the same path as a denied call and returns an error tool result.

## 8. Tools

All tools return a `ToolResult`: `{content: string, isError?: boolean, details?: unknown}`. `content` is what the model sees. Errors are results, never exceptions out of `runTool`.

### 8.1 `read`

- Arguments: `{path: string, offset?: number, limit?: number}` (1-based line offset, default 1; default limit 2000 lines).
- Path resolution: absolute, or relative to the workspace root. The real path must stay inside an allowed root: the workspace, `~/.dirness/skills`, `~/.dirness/memory`, or the active session's tool-output folder. Symlinks are resolved before the check and refused if they escape.
- Returns numbered lines. Output is capped at 64 KiB or the line limit, whichever comes first. A cut result names the next offset.
- Reading a file marks its real path as read for this session (needed by `write`, `edit`, and skill patches).

### 8.2 `write`

- Arguments: `{path: string, content: string}`.
- Target must resolve inside the workspace; parents are created. Maximum 1 MiB.
- If the target exists and the path was not read in this session, refuse with "file exists; read it first" and touch nothing.
- Atomic write: temp file in the same directory, then rename. No partial file.

### 8.3 `edit`

- Arguments: `{path: string, oldString: string, newString: string}`.
- The path must have been read in this session and exist. `oldString` must occur exactly once; otherwise refuse, naming the count. Exact replacement, no regex.
- Atomic temp-plus-rename write. Empty `newString` deletes the matched text.

### 8.4 `bash`

- Arguments: `{command: string, timeoutSeconds?: number}`.
- Runs `/bin/bash -lc command` with `cwd` = workspace root, `timeoutSeconds` default 30 and max 300. On timeout or abort, kill the process group (SIGTERM, then SIGKILL after 2 s).
- Environment is allowlisted: `PATH` (system dirs plus `~/.local/bin`), `HOME` = workspace root, `LANG`, and nothing else. `DIRNESS_*`, provider keys, and the Telegram token are never passed.
- Output streams into a spill file when it exceeds 64 KiB. The result returned to the model is the full output when small; when large, a whole-line head (6000 chars) plus tail (4000 chars), plus line count, byte count, and the path of the full file under `tool-output/<session-id>/<toolCallId>.txt`.
- Total captured output is capped at 512 KiB; past that the process keeps running but the file records where it stopped.
- Every `bash` call goes through the approval gate unless `tools.bash.approval = "never"`, the invocation uses `--yolo`, or a directory-scoped grant for `bash` exists for the workspace directory. An `always` grant covers `bash` in that workspace directory, not one command string (D45).

### 8.5 `skill_manage`

- The only writer of `~/.dirness/skills/`. Actions:
  - `{action: "create", name, description, body}` — new skill; fails if it exists.
  - `{action: "patch", name, oldString, newString}` — exact single replacement in the skill's `SKILL.md`; requires the skill to have been read this session (or created this session).
  - `{action: "delete", name}` — removes the skill directory; asks for approval like `bash`; the post-turn review never deletes.
- Validation before any write:
  - `name` matches `^[a-z0-9][a-z0-9._-]*$`, max 64 chars, one directory under the skills root.
  - `description` is one line, <= 60 chars, does not end empty, and ends with a period.
  - `body` is non-empty markdown, <= 40,000 chars.
- The tool writes frontmatter itself:

  ```
  ---
  name: <name>
  description: <description>
  created_by: agent
  created_at: <ISO timestamp>
  ---
  <body>
  ```

  `created_by` is `agent` on in-turn writes and `review` on review writes. A hand-written `SKILL.md` with no `created_by` is treated as `user`. `pin: true` set by hand keeps the review away.
- Writes are mutex-protected in-process and atomic. After success the in-memory skill index is rebuilt and a delta note is queued for the next user message.
- `skill_manage` is allowed without an approval prompt except `delete`. Anything a skill says to run goes through `bash` and its gate.

### 8.6 Extension tool hooks

Extensions can register tools that follow the same `Tool` contract and the same validation, approval, and result-capping rules as core tools. An extension tool executes in-process with the daemon's permissions. Before- and after-tool hooks can inspect arguments and override a result; a before-tool block becomes an error tool result.

### 8.7 `memory`

One tool, four actions:

- `{action: "add", file: "memory"|"user", content}` — appends `content` as a new paragraph (blank line separated) to `MEMORY.md` or `USER.md`. Refused if it would exceed the file cap (section 9.1), naming the cap and current size; the model must replace or remove first.
- `{action: "replace", file, oldText, newText}` — `oldText` must occur exactly once in that file; replace it. Refused on zero or multiple matches, or if the cap would be exceeded.
- `{action: "remove", file, oldText}` — `oldText` must occur exactly once; delete it (and one adjacent blank line). Refused otherwise.
- `{action: "search", query, limit?}` — FTS5 search over past session messages, default 5 results, max 20. Returns for each hit: session id, entry id, timestamp, role, and a snippet around the match (<= 300 chars). Ranking is BM25, newest first on ties. Current session messages are included.

Memory writes apply immediately to files but become visible to the model only in the next user message's context snapshot (section 10.2). `memory` never asks for approval; every write is validated and logged, never truncated silently.

### 8.8 `delegate`

- Arguments: `{tasks: string[]}` with 1 or 2 strings.
- Runs up to two blank helpers at once, in-process. Each helper gets a fresh transcript and a short helper system prompt (task, workspace path, return a concise result, no chatter). Helper tools are `read`, `write`, `edit`, `bash` only. Helpers cannot call `memory`, `skill_manage`, `delegate`, or `schedule`.
- Helpers share the workspace and the parent's approval gate and grants. A helper `bash` call asks in the originating chat labelled "helper"; approvals are serialized one at a time. A denied or timed-out helper call is an error tool result to that helper.
- Each helper runs its own loop with `[delegate] max_tool_iterations` (default 20). Recursion is forbidden. Parent abort aborts all helpers immediately.
- The tool returns one `toolResult` containing each task's final text (or its error/abort message), labelled `helper 1` / `helper 2`. Helper token usage is recorded in the `usage` table under the parent session and the shared turn id.
- A helper session is stored as a row in `sessions` with `kind = "helper"` and `parent_session_id`; it is listed in Sessions and Usage but never bound to a chat. Only one `delegate` call is in flight at a time because tools run sequentially; within it two helpers run concurrently.

### 8.9 `schedule`

- Actions:
  - `{action: "create", name, cron, kind: "prompt"|"shell", payload, chat?}` — `cron` is a 5-field cron expression evaluated in `agent.timezone` (or the system zone). `chat` defaults to the current chat binding; for a CLI turn it defaults to `web:main` if configured, else the job is stored without a delivery chat and only runs. **Creation asks for approval in the originating chat (or web prompt)** showing name, cron, kind, and payload in full, unless a directory-scoped grant for `schedule` exists in this workspace (D45). On approve, the job is stored with `enabled = 1`, `next_run_at` computed; the tool returns the job id. On deny, nothing is stored.
  - `{action: "list"}` — jobs with id, name, cron, kind, enabled, next run, last run and status.
  - `{action: "remove", id}` — delete a job; no approval.
- Job execution (section 12.4): prompt jobs run as a normal agent turn in their own session (`cron_<jobId>`, D25) and post their final text to the job's chat. Shell jobs run `/bin/bash -lc payload` in the workspace with the bash allowlist environment and `[cron] shell_timeout_seconds` (default 60, max 300), and post the captured output (capped like `bash`) to the chat.
- Jobs store in SQLite. One timer exists only while at least one enabled job exists (section 15).

## 9. Skills and memory

### 9.1 Files and caps

- Skills: flat layout `~/.dirness/skills/<name>/SKILL.md`; optional supporting files beside it (`references/`, `scripts/`, `templates/`) created by the user with the shell or `write`? The workspace jail means `write` cannot reach the skills dir. Supporting files are user-managed in v1; `skill_manage` supports `write_file` only if added by a later decision.
- Memory: `~/.dirness/memory/MEMORY.md` and `~/.dirness/memory/USER.md`. Markdown, hand-editable. Caps: `memory.max_chars_memory` default 2,200 chars, `memory.max_chars_user` default 1,375 chars. Missing files are treated as empty. Both files are readable by `read` and writable only by the `memory` tool (the workspace jail does not cover them; no other tool writes there).

### 9.2 Skill discovery and prompt index

- At boot, after every skill mutation, and after a review, scan `~/.dirness/skills`, parse frontmatter, skip and log invalid entries.
- The system prompt carries a skills block:

  ```
  ## Skills

  Before replying, check the skill list. When one matches the task, load it with `read` and follow it. If a skill turns out wrong or incomplete, fix it with `skill_manage`. After a non-trivial reusable workflow, record it with `skill_manage`.

  <available_skills>
  - name: one-sentence description. (/home/pi/.dirness/skills/name/SKILL.md)
  </available_skills>
  ```

- Only name, description, and path ride the prompt. Bodies load on demand through `read`. Skill bodies are never inlined.
- The tool list (core + extensions) and the system prompt are built once per process and frozen for sessions. When the skill index changes, a delta note is queued per session and rendered once on that session's next user message as `[skills index changed: +name; ~name; -name]` (D29). The system prompt is not rebuilt.

### 9.3 Skill usage metadata

- Stored in SQLite table `skill_usage`: `name`, `created_at`, `created_by`, `use_count`, `patch_count`, `last_used_at`.
- A `read` of a path inside the skills dir bumps `use_count` and `last_used_at` once per turn per skill. A `skill_manage` create/patch updates usage. Best-effort: metadata failure never fails the tool or read.
- `dirness skills list` and the web Skills view read this table.

### 9.4 Combined post-turn review (skills + memory)

- A per-session counter counts tool-calling iterations since the last review or explicit `skill_manage` call. It increments once per assistant response that requests tools. It resets on process restart.
- When a turn ends and the counter >= `review.after_tool_iterations` (default 10), and `review.enabled` is true, the review runs. `/learn` forces it due after its turn.
- The review is one provider call with **no tools** and a capped input:
  - system: review instructions, the current skill index (name + description only), and the current memory files;
  - user: the transcript since the last compaction rendered as text, trimmed from the oldest to at most `review.max_input_chars` (default 60,000 chars);
  - output must be JSON only:

    ```json
    {
      "skills": [
        {"action": "create", "name": "...", "description": "...", "body": "..."},
        {"action": "patch", "name": "...", "oldString": "...", "newString": "..."}
      ],
      "memory": [
        {"action": "add", "file": "memory", "content": "..."},
        {"action": "replace", "file": "user", "oldText": "...", "newText": "..."},
        {"action": "remove", "file": "memory", "oldText": "..."}
      ]
    }
    ```

  Either list may be empty. At most 4 operations in total. No skill delete.
- Rules given to the reviewer, following Hermes:
  - Skills: prefer patching a skill that was used or an existing umbrella; create a new class-level skill only when nothing fits; name at the class level, never an incident, date, or PR number; description trigger-first within 60 chars; distill rules, not narrative. `Nothing to save` is a valid outcome for a routine turn.
  - Memory: only stable facts about Dika (`USER.md`) or durable environment facts and conventions (`MEMORY.md`). Skills capture procedures, not memory. No secrets, no one-session trivia, no narrative. Removal/replacement only for an entry that clearly changed or is wrong.
- Apply rules: every operation goes through the same validation and atomic write functions as `skill_manage` and `memory`. A review may patch only skills with `created_by` in `{agent, review}` and not `pin: true`, unless `review.allow_patch_user_skills = true`. It may create skills freely and edit memory files within caps. Invalid operations are skipped and logged; valid ones apply. A failed review call logs once and never reaches the user.
- Model/provider: `review.provider` and `review.model`, falling back to the agent's own.
- The trigger resets after the review runs (success or not) and after any successful `skill_manage` call.
- Review runs after the reply is delivered, as a background promise in the same process. A process exit before it finishes loses that review; nothing is queued for later.

### 9.5 Maintenance

- No automatic deletion or archiving in v1. `dirness skills list` and the web viewer show use counts and last-used dates. The owner removes a skill with the shell or by asking the agent (`skill_manage delete`, approved).
- When a loaded skill was wrong, the system prompt tells the model to patch it in the same turn. That is the self-improvement path.
- Deferred: consolidation pass, archive states, supporting-file writes through `skill_manage`. Constraints for a later version, if added: archive only, never delete; never touch pinned or user-created skills; one umbrella before adding a new skill.

## 10. Context and prompt assembly

### 10.1 System prompt

- Fixed for the life of the process (sessions built later read the same prompt); a request with an active compaction appends a summary block (§ 10.2, D26). Built from:

1. Identity: "You are dirness, Dika's personal agent running on a Raspberry Pi 4B." Tone: direct, concise, no filler. Answer in the user's language.
2. Environment: Linux aarch64, workspace path, runtime home, platform-independent facts only.
3. Tool rules: read before changing a file; prefer `bash` for everything else; approval is external; `memory` for durable facts; `delegate` for messy side work; `schedule` for repeated work.
4. Skill guidance and the `<available_skills>` block.
5. Nothing volatile. No memory, no date, no clock. Memory rides on each user message.

### 10.2 Request shape and prefix stability

- Request = system prompt + active history message entries + eight core tool schemas (+ extension tools) .
- A stored user entry renders as:

  ```
  [<YYYY-MM-DD HH:MM> <timezone>, <platform>]

  <context: memory blocks and any skill delta, if present>

  <text: what the user typed>
  ```

  `context` is:

  ```
  ## MEMORY.md
  <contents>

  ## USER.md
  <contents>
  ```

  Empty files are omitted. The rendered string is deterministic from stored data, so history is append-only and prefix-stable. Writes during a turn become visible in the next user entry.
- Active history = latest `compaction` entry's summary (appended to the request's system block after the frozen base prompt, not a message; D26) plus every message entry from `firstKeptEntryId` onward, in order.
- Tool schemas are identical every request; no per-turn toolset changes. Extensions load at boot; adding one requires restart.

### 10.3 Token estimate and budget

- Estimate: `ceil(chars / 4)` per text, plus 8 tokens per message for framing, plus tool schema JSON length / 4. Counts system prompt, skills block, rendered context, history, and the request.
- After each provider response, compute `scale = reportedInputTokens / estimateForThatRequest` when input tokens were reported; clamp to `[0.5, 4]`. Budget decisions use `estimate * scale`. Scale is per session in memory; a restart starts at 1.
- Budget = `contextWindow * context.max_context_ratio` (default 0.80) minus `maxOutputTokens`, where both come from the active model's provider `/models` metadata (D56), not config. The runner resolves them at boot and on every model change; a provider that does not report both is an error, never a silent fallback.
- The keep-window clamp (40% of the provider context window) uses the same derived number.

### 10.4 Compaction

Runs before every provider request when the estimate is over budget.

1. No-model pass: replace the content of old `toolResult` entries (oldest first, keeping the newest 2) with `[old tool output trimmed: <path or "not spilled">]` in the request view only.
2. If still over, summarize. Keep the newest entries worth `context.keep_recent_tokens` (default 16,000, clamped to 40% of `context_window`) verbatim. Send everything older, plus any previous summary, to the agent's provider with no tools and a strict prompt ("summarize this conversation for another model continuing it; keep goals, decisions, files touched, open tasks, errors; add no facts"), capped at `context.summary_max_tokens` (default 800).
3. Append a `compaction` entry: `{summary, firstKeptEntryId, tokensBefore, createdAt}`. Originals remain in SQLite.
4. If the summary call fails, the request is built with the oldest messages dropped to fit and the failure is logged. Nothing is appended.

### 10.5 Tool output in context

- Inline tool results are capped at `context.tool_result_inline_chars` (default 20,000 chars). Larger results go to files under `tool-output/` and are replaced by whole-line head/tail plus the path and measured size, as in section 8.4.
- Trimming never silently replaces a result with an empty string; the marker names the size and path.

## 11. Providers

### 11.1 Interface

```
interface Provider {
  stream(request: StreamRequest, signal: AbortSignal): AsyncIterable<ProviderEvent>
}
```

`StreamRequest`: `{model, system: string, messages: Message[], tools: ToolSchema[], maxOutputTokens, thinking?: "off"|"low"|"medium"|"high", sessionId?}`. `thinking` is present only when not `"off"` (D46).

`ProviderEvent`:

- `{type:"start"}`
- `{type:"text_delta", delta}`
- `{type:"toolcall_start", index, id, name}`
- `{type:"toolcall_delta", index, argsDelta}`
- `{type:"toolcall_end", index}`
- `{type:"finish", stopReason: "end_turn"|"tool_calls"|"length"|"content_filter"|"error"|"aborted", usage?: {inputTokens?, outputTokens?, cacheReadTokens?, cacheWriteTokens?}, errorMessage?}`

The loop consumes only these events. Wire-format details stay inside the adapter. Provider kinds register in a registry: `openai`, `anthropic` built in; extensions may call `registerProvider(kind, factory)` at boot.

### 11.2 OpenAI-compatible adapter (`kind = "openai"`)

- `POST <base_url>/chat/completions`, `Authorization: Bearer <key>`, body `{model, messages, tools, tool_choice:"auto", stream:true, max_tokens, stream_options:{include_usage:true}}`.
- When the `base_url` host is `opencode.ai` or a subdomain, also send `x-opencode-session: <session id>` (a `oneshot_...` fallback when no session id is present); OpenCode rejects requests without it (D31).
- System prompt as first `system` message; assistant tool calls as `tool_calls`; tool results as `role:"tool"` with `tool_call_id`.
- When `thinking` is set (not `"off"`), the body carries `reasoning_effort: <level>`; when off or absent, the field is omitted (D46).
- SSE parsing: `data: ` lines. Deltas carry `choices[0].delta.content` or `delta.tool_calls[]` (index, id, function.name, function.arguments fragments). Final chunk carries `finish_reason` and optionally `usage`.
- Stop reason map: `stop`→`end_turn`, `tool_calls`→`tool_calls`, `length`→`length`, `content_filter`→`content_filter`.

### 11.3 Anthropic adapter (`kind = "anthropic"`)

- `POST <base_url>/messages`, headers `x-api-key`, `anthropic-version: 2023-06-01`, `content-type: application/json`. Body `{model, system:[{type:"text", text, cache_control?:{type:"ephemeral"}}], messages, tools, max_tokens, stream:true}`.
- OpenCode hosts (`opencode.ai` or a subdomain) also get `x-opencode-session: <session id>` (D31).
- System prompt is one text block with one `cache_control` breakpoint when `providers.<name>.prompt_cache` is true (default true).
- When `thinking` is set (not `"off"`), the body carries `thinking: {type:"enabled", budget_tokens}` with budget `min({low:1024, medium:4096, high:8192}, max_tokens - 1024)` only when that budget is at least 1024; otherwise the field is omitted (D46). `thinking_delta` and `signature_delta` are stored (`thinking`, `thinkingSignature`) and a signed thinking block is replayed first in later assistant messages (D46).
- Events map: `content_block_start` tool_use → `toolcall_start`; `content_block_delta` `text_delta` → `text_delta`, `input_json_delta` → `toolcall_delta`; `content_block_stop` → `toolcall_end`; `message_delta` stop_reason → finish; usage from `message_start` and `message_delta`.
- Stop reason map: `end_turn`/`stop_sequence`→`end_turn`, `tool_use`→`tool_calls`, `max_tokens`→`length`, `refusal`→`content_filter`.
- Model listing and limits: `GET <base>/models` with the profile's auth headers returns ids sorted/selected for `/model`; entries carrying `limit: { context, output }` (opencode) or common `context_length`/`max_output_tokens`/`max_completion_tokens` fields yield the active model's context window and output limit (D56). The active model's `max_tokens` is its provider output limit. The TUI/Telegram pickers reject a model whose entry lacks limits; direct `/model <name>`, `/config model`, and `/model` picker changes resolve limits before saving (D56).

### 11.4 Errors and retries

- A request-level failure reported before any streamed delta is retried up to 3 times with 1 s, 2 s, 4 s waits. `Retry-After` / `retry-after-ms` is honored up to 30 s per wait. Abort ends a wait immediately.
- Retry on network failures, 408, 409, 429, and 5xx. Never retry 400, 401, 402, 403, 404, 422, or a context-window overflow.
- After the first text or tool delta, no retry. Emit `finish` with `stopReason:"error"` and `errorMessage`, storing whatever partial text arrived.
- Error messages name the provider profile and HTTP status or error class. Keys and headers never appear in errors or logs.

## 12. Storage

### 12.1 One SQLite database

- File: `$DIRNESS_HOME/dirness.db`, opened with `bun:sqlite`. Pragmas: `journal_mode = WAL`, `synchronous = NORMAL` (configurable to `full` via `[storage]`), `busy_timeout = 5000`, `foreign_keys = ON`, `wal_autocheckpoint = 512` pages (~2 MiB, via `[storage]`). No `fsync` per commit in the default mode.
- Schema version: `PRAGMA user_version`, forward-only migrations in `src/platform/sqlite/migrations/`.
- One writer: the process. No other process opens the file except the CLI commands, which wait on the busy timeout.

Tables (v1):

- `meta(key TEXT PRIMARY KEY, value TEXT)`.
- `sessions(id TEXT PRIMARY KEY, kind TEXT NOT NULL, parent_session_id TEXT, source TEXT NOT NULL, created_at INTEGER NOT NULL, model TEXT, provider TEXT, title TEXT)`.
  `kind`: `chat` or `helper`. `source`: `telegram`, `web`, `cli`, `cron`.
- `entries(id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, parent_id TEXT, seq INTEGER NOT NULL, type TEXT NOT NULL, ts INTEGER NOT NULL, data TEXT NOT NULL, UNIQUE(session_id, seq))`.
  `type`: `message` or `compaction`. `data` is JSON: normalized message (`role`, `text`, `context`, `toolCalls[]`, `toolCallId`, `toolName`, `content`, `isError`, `stopReason`, `usage`) or compaction (`summary`, `firstKeptEntryId`, `tokensBefore`).
- `message_search` FTS5 virtual table: `text`, `session_id UNINDEXED`, `entry_id UNINDEXED`, `ts UNINDEXED`, tokenizer `unicode61`. One row per user or assistant message with text (not tool results, not context snapshots). Written in the same transaction as the message entry; deleted with its entry/session.
- `bindings(key TEXT PRIMARY KEY, session_id TEXT NOT NULL, updated_at INTEGER NOT NULL)`.
- `skill_usage(name TEXT PRIMARY KEY, created_at INTEGER, created_by TEXT, use_count INTEGER DEFAULT 0, patch_count INTEGER DEFAULT 0, last_used_at INTEGER)`.
- `cron_jobs(id TEXT PRIMARY KEY, name TEXT NOT NULL, cron TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL, chat_key TEXT, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, last_run_at INTEGER, next_run_at INTEGER, last_status TEXT, last_error TEXT)`.
- `approvals(id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn_id TEXT NOT NULL, tool TEXT NOT NULL, args TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, decided_at INTEGER, decision TEXT)`.
- `grants(key TEXT PRIMARY KEY, tool TEXT NOT NULL, payload TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL)`.
- `usage(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, turn_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, input_tokens INTEGER DEFAULT 0, output_tokens INTEGER DEFAULT 0, cache_read_tokens INTEGER DEFAULT 0, cache_write_tokens INTEGER DEFAULT 0, created_at INTEGER NOT NULL)`.

### 12.2 Session model

- A session is a row in `sessions` plus entries in `entries`. The active branch is the chain from the latest entry (`max seq`) up `parent_id`; v1 writes linear chains only, the fields leave branching possible later.
- Projection: load the branch entries ordered by `seq`; find the latest `compaction` type entry; if present, active history starts with its summary followed by every message entry after `firstKeptEntryId`; otherwise all message entries.
- Every entry and its `message_search` row are written in one transaction before the next model call or tool action. A failed write aborts the turn.
- Write batching: transcript entries, their `message_search` rows, and approval rows commit immediately, because the next step depends on them. Per-turn metadata (`usage` rows and `skill_usage` bumps) is collected in memory and committed in one transaction when the turn ends. A crash can lose that turn's metadata, never a committed transcript entry.
- Memory reads: `MEMORY.md` and `USER.md` are kept in process memory and re-read only when their file mtime changes. A turn snapshots them once into its user entry; later model calls in the same turn read the stored snapshot, not the files.
- Bindings resolve `tg:<chat>`, `web:main`, `cli:<id>` to a session id. A binding with no session creates one on the next message. `/new` removes the binding; the session stays in the database until deleted.
- `title` is set from the first non-empty line of the first user message (trimmed, at most 80 chars) when it is empty. `/title <text>` and `dirness sessions rename <id> <title>` replace it; nothing rewrites it afterwards.
- Delete session (`dirness sessions delete <id>`, web Sessions view, `DELETE /api/sessions/:id`): removes the session row (cascade entries), its search rows, bindings pointing at it, and its tool-output folder; usage rows are kept with the session id string (D29).
- `state` JSON files are gone. Everything listed in 12.1 is SQLite. Markdown files stay for skills (`skills/`) and memory (`memory/`); tool output stays on disk (`tool-output/`).

### 12.3 Retention

- No automatic retention sweep in v1. Sessions, entries, and usage rows stay until deleted by command, web, or `/new` + delete.
- `dirness sessions list` shows size (entry count, bytes of data) and last activity.
- `dirness doctor` runs `PRAGMA integrity_check` and `PRAGMA foreign_key_check`, and reports row counts and the database file size. No automatic `VACUUM`; deleted pages are reused by SQLite. Boot does not run these scans.

### 12.4 Scheduler

- `dirness serve` starts a scheduler only if at least one enabled row exists in `cron_jobs`.
- One `setTimeout`, never a fixed ticker. On start and after every job create/remove/fire, compute the soonest `next_run_at`; set the timer for `min(soonest - now, 60_000)` when a future job exists (the 60 s cap keeps a Pi with no RTC honest across wall-clock jumps); when no enabled job exists, no timer is set.
- When the timer fires: for every enabled job with `next_run_at <= now`, run it (prompt jobs enqueue a turn; shell jobs spawn the command), set `last_run_at`, `last_status`, `next_run_at` from its cron expression after now, then re-arm the single timer.
- Missed occurrences while the daemon was down are skipped, not replayed. The job's next run is computed from now.
- Prompt job: reuse session id `cron_<jobId>` (kind `chat`, source `cron`), created on the first run and bound as `cron:<jobId>`; later runs append to it (D25). Run a normal turn with payload as the user text. Approval requests during that turn post to the job's chat. Deliver the final text to the chat (Telegram chunks or web session view). A failed/aborted job records `last_status = "error"` and posts a short failure line to the chat.
- Shell job: spawn `/bin/bash -lc payload` in workspace with the bash allowlist environment, timeout `[cron] shell_timeout_seconds`, capture up to 512 KiB in `tool-output/cron/<jobId>/<runTs>.txt`. Post the output text (head/tail if long) to the chat; empty output posts nothing; non-zero exit posts the exit code and stderr excerpt. No interactive approval at run time: creating the job was approved once.

## 13. Approvals and security

### 13.1 Approval gate

- Applies to: every `bash` call (unless `tools.bash.approval = "never"`, a `--yolo` invocation, or a directory-scoped grant matches), `skill_manage` with `action:"delete"`, every `schedule` `create`, and every helper `bash` call in the parent turn.
- A pending approval: `{id, sessionId, turnId, tool, args, scope, createdAt, expiresAt}` stored in `approvals` with status `pending`. `args.command` (or schedule payload) is shown in full, together with `dir: <scope>` (the real workspace directory).
- Delivery: Telegram message plus inline buttons (`Allow once`, `Always allow`, `Deny`; the message is edited to show the outcome once decided, D49); web `approval_request` event plus buttons; TUI numbered approval panel (1/2/3 immediate, arrows+Enter, y/a/n shortcuts, D55); CLI line prompt on stderr reading stdin. Approvals are serialized one at a time per turn; a queue of pending requests shows a count on the message. `/yolo` toggles the process-wide bypass live from TUI, line REPL, and Telegram (D55).
- Decision: `allow_once`, `always`, `deny`. `always` records a directory-scoped grant in `grants` keyed by tool + the workspace directory real path (`bash`, `schedule`, `skill_manage`, helper `bash` all share the rule): every later call of that tool in that directory skips the question, while another workspace directory asks again (D45). Each pending approval gets a derived signal that aborts on timeout or turn abort so gateways clear their prompts. Grants are listed and revoked by CLI.
- `--yolo` on `dirness`/`chat`/`run`/`serve` bypasses the gate entirely: no prompt, no pending row, no grant (D44).
- Timeout `tools.approval_timeout_seconds` default 300. On timeout: deny. On process start: any `pending` row becomes `expired` and is treated as denied; the turn was already aborted with the process.
- Denial/timeout/block is a `toolResult` with `isError: true`, so the model can adapt.

### 13.2 File access

- `read`: workspace, `~/.dirness/skills`, `~/.dirness/memory`, active session tool-output. Realpath check.
- `write`/`edit`: workspace only. Realpath check. `memory` tool is the only writer of memory files; `skill_manage` the only writer of skills.
- `bash`: not jailed. Runs as the daemon user and can read anything that user can. Every call is gated by default. The daemon runs as a dedicated unprivileged user or the Pi owner, never root.
- Extension code runs in-process with the daemon's permissions. Only install extensions you trust; loading errors are logged and the extension is skipped.

### 13.3 Secrets

- Config stores secret names only. Resolution order: environment `DIRNESS_SECRET_<NAME uppercased, - to _>`, then `~/.dirness/secrets.toml`.
- `secrets.toml` must be mode 0600; runtime refuses to start if it is group- or world-readable.
- Values never enter prompts, sessions, logs, tables, HTTP responses, or errors. Startup logs list secret names present, never values.

### 13.4 Web and Telegram

- Web binds loopback (`127.0.0.1:8787`) by default and has no app-level auth (D57). Expose it on a trusted network by setting `web.bind` to the Tailscale interface IP or `0.0.0.0` (or proxy it with `tailscale serve`). The page stores no token and opens straight to Chat.
- Telegram accepts only `allow_users`. Non-allowed senders get no reply. Bot token is a secret name.
- Logs may include chat ids, session ids, tool names, durations, token counts. Never message content by default; debug may log lengths, not text.

### 13.5 Prompt-injected memory and skills

- Memory and skills are long-lived instructions. Anything the model writes there from outside content (a fetched page, command output) is a persistence risk.
- The memory tool and skill_manage record `created_by`; the web viewers show the file text. The owner can read and edit both directories on disk. The review is told to never store secrets or a one-off instruction from a tool output as a durable rule.
- No automatic secret scanning of skill or memory writes in v1 beyond a simple check: a write containing a value present in `secrets.toml` is refused.

## 14. Config

One TOML file at `$DIRNESS_HOME/config.toml`, full shape in `config.example.toml`. Every key has a default; a missing file uses defaults and errors on the first turn if no provider is configured. Unknown keys are a startup error naming file and key. Values that look like secrets (prefix `sk-`, Telegram token shape, 40+ random chars) in a key that names a secret are rejected at load.

Sections: `[agent]`, `[providers.<name>]`, `[context]`, `[memory]`, `[tools]`, `[tools.bash]`, `[skills]`, `[review]`, `[delegate]`, `[cron]`, `[extensions]`, `[storage]`, `[telegram]`, `[web]`, `[log]`. `agent.thinking` is `off | low | medium | high` (default `off`, D46); live-editable settings are changed with `/config` (D47) and are limited to `agent.model`, `agent.thinking`, and `tools.bash.approval` (D56). `agent.context_window` and `agent.max_output_tokens` were removed from config (D56): model limits come from the provider's `/models` metadata, and those two legacy keys are accepted but ignored so existing configs keep loading. `web.token` was removed too (D57): the web API is open, and a legacy `web.token` key is accepted and ignored.

## 15. Process model and operations

- `dirness serve` boot order: config → secrets → directories → SQLite open + migrate (no full integrity scan; `dirness doctor` does that) → skills scan → memory files → providers registry → extensions load → tools registry + schema freeze → session/queue services → scheduler if enabled jobs → Telegram poller if enabled → web server if enabled → signal handlers. Print one ready line with version, port, gateway states, skill count, extension count, job count.
- No fixed-interval tickers. Event-driven only:
  - Telegram long-poll loop (`getUpdates` with 25 s timeout) holds one outbound request while idle.
  - Web server sleeps on the socket.
  - Typing indicator interval only while a turn is active in that chat; cleared when done.
  - Retry/approval waits are one-shot timers cleared on completion.
  - Scheduler: one `setTimeout` only while enabled jobs exist, capped 60 s for wall-clock jumps (section 12.4).
- Shutdown on SIGTERM/SIGINT: stop accepting, abort active turn and helpers (partial assistant stored), stop scheduler, close web server and database, exit within 5 s.
- Logs: plain lines to stderr (journald), `ts level event key=value...`. No own log file. Debug never prints secrets or message bodies.
- The compiled binary is the only code path in production. `bun` is not installed on the Pi.

## 16. Performance budgets (verify on the Pi 4B)

| Metric | Target |
|---|---|
| Idle RSS, Telegram + web connected, no turn | <= 80 MiB |
| Cold start to listening, warm disk cache | <= 3 s |
| Idle CPU | ~0%, zero periodic wakeups (unless a cron timer is armed; check it) |
| Per-turn RSS growth after 20 turns | flat, no unbounded growth |
| Disk writes per turn | SQLite transaction(s) + at most one tool-output file; no full-file rewrites |
| Binary | one file, ~90-120 MB expected from Bun compile; no runtime install |
| Boot peak | recorded; must fit a 128 MB soft limit with room |

Targets are from Nouride's published arm64 measurements (59-67 MB idle, 64 MB cgroup floor, 80 MB on a Pi Zero 2 W) as a sanity bound, not a promise. Every recorded number names host, build, and method.

### 16.1 Storage I/O profile (estimates, verify on the Pi)

The SD card is the slowest part of the device. The design keeps writes small and rare. Numbers here are estimates from the schema and message sizes, not Pi measurements yet.

| Operation | When | Estimated writes |
|---|---|---|
| Entry + FTS row (user/assistant/toolResult; only text messages hit FTS) | each step, one transaction | 2-20 KB per entry; ~10-100 KB per typical turn with 2-5 tool results |
| Per-turn metadata (`usage`, `skill_usage`) | once at turn end, one transaction | < 2 KB |
| Memory file read | once per user turn (stat; read only on mtime change) | 0 after boot; files total <= 3.6 KB, served from page cache |
| Memory file write | only when the model or review edits | <= 3.6 KB plus temp file, atomic rename |
| Tool output spill | only when a result exceeds 20,000 chars | full output written once to a file, outside the DB |
| WAL checkpoint | automatic every 512 pages (~2 MiB) | ~2 MiB written back to the main DB file |
| Approval / cron rows | event only | a few hundred bytes |

At 50 turns a day with typical tool use this is roughly 5-15 MB of database writes a day, about 2-5 GB a year before card-controller and filesystem overhead. Even a modest card's rated endurance is tens of TBW, so total bytes are not the risk. The risk is random small writes and fsync stalls, which the defaults avoid: WAL with `synchronous = NORMAL` means no fsync per commit; the tradeoff is that a power cut can drop the last few transactions while the database stays consistent. `[storage] synchronous = "full"` buys per-commit durability at the cost of an fsync on every write, which is slow on a card.

What would make it heavy, and is deliberately excluded: blobs in SQLite (tool output lives in files), an FTS index over tool results (only user and assistant text is indexed), per-read usage writes (batched at turn end), a full integrity scan at boot (only `dirness doctor`), automatic `VACUUM`, and `synchronous = FULL` as a default.

On the Pi, use an A1/A2 or high-endurance card rather than a bundled card; a USB SSD holding `DIRNESS_HOME` is the strongest option (Pi 4 USB 3.0). No code change is needed, point `DIRNESS_HOME` at the SSD.

## 17. Error and failure behavior

- Config or secret error at boot: refuse to start, exit code 2, name file and key.
- SQLite open, migration, or integrity failure: refuse to start and say so. Never boot on a broken database.
- Storage write failure: abort the turn before the next model call and tell the user; never continue on state that did not land.
- Provider error: section 11.4. The user gets a readable failure; the session keeps what committed.
- Tool error: `toolResult` with `isError: true`; the turn continues.
- Process crash: on restart bindings resolve, each session's tip is the last committed entry, pending approvals become expired. A cut-off turn is not resumed automatically; the next user message continues from the committed transcript.
- A prompt job that fails records its status and posts one line; a shell job that fails posts the exit code and stderr excerpt.
- An extension that throws at load is logged and skipped; an extension whose tool throws becomes an error tool result.

## 18. Verification

- `bun test` runs against a fake provider, a fake chat transport, a fake clock for cron, and a temp `DIRNESS_HOME` with a temp SQLite file. No live network in tests.
- Behavior tests assert: SQLite rows written (entries, search rows, usage), the request the fake provider received (system prompt, tool schemas, message order incl. memory snapshot), compaction behavior, skill and memory files on disk, approval rows and decisions, scheduler firing order, delegate helper isolation and results, extension registration and hooks, CLI and HTTP surfaces.
- On the Pi: `dirness doctor --network`, one real turn per gateway, approval round trips from Telegram and web, a scheduled prompt job and shell job, a helper delegate, an extension loaded from `~/.dirness/extensions`, and the measurements in section 16.

## 19. Engineering constraints

- TypeScript strict. `Bun.*` and `node:*` imports only inside `src/platform/` (extensions are user code and may import what Bun offers).
- Core modules take plain values and return plain values. No hidden singletons except the one config object, the logger, and the database handle passed down.
- Data shapes live in `src/types.ts` and change with the behavior that needs them.
- A decision change appends a new entry to `docs/DECISIONS.md`; accepted entries are never rewritten. Mark entries decided by Dika versus proposed defaults.
- Ask Dika for scope choices instead of inventing exclusions. When asking, give options and a recommended default.
- No new dependency unless it is pure JS/TS, tiny, and pinned exactly. No native build step, no download at boot.
- Every behavior change carries a test that fails on the old behavior. Every phase in `docs/PLAN.md` ends with its check passing and a commit.
- Keep files around 400 lines. Split on a seam.

## 20. Definition of done for v1

- `bun build --compile --target=bun-linux-arm64` produces one binary that runs `dirness serve` on a Pi 4B under systemd.
- Telegram: owner sends a message and gets a reply; `/new`, `/compact`, `/stop`, `/status`, `/skills`, `/approve`, `/deny`, `/learn` work; bash approval round trip works with buttons.
- Web: five views work (Chat, Sessions, Skills, Memory, Usage); chat streams text and tool lines; approval buttons work; history reloads; skills and memory files are viewable; usage numbers show tokens.
- Local TUI: bare `dirness` opens it on a terminal; the header shows model, model-derived context usage (`ctx used/window · auto budget` from the provider's `/models` limits), thinking level, workspace directory and session; the chat-style transcript has no `you:`/`dirness:` labels (user prompts right-aligned, assistant text and tool calls left-aligned); a turn streams and the footer shows tokens in/out, tok/s, and cache hit rate (`XX.X%`); approval panels use numbered 1/2/3 immediate keys, arrows + Enter, and y/a/n shortcuts (`a`/2 stores a directory grant); `/config` lists and changes live settings (model, thinking, bash approval) and saves them to config.toml; `/model` picker shows and applies each model's provider-reported limits live; `/yolo` toggles approval bypass live (off by default; also in Telegram); `--yolo` starts with approvals skipped.
- Tools: the agent edits files with `read`/`write`/`edit`, runs commands with `bash` after approval, creates a skill with `skill_manage`, updates memory with `memory` and finds an old exchange with `memory search`, runs a helper with `delegate`, and schedules a prompt job and a shell job with `schedule`.
- The combined review runs after a long-enough turn, updates skills and memory, and the next session sees the skill in the index and the memory in its context.
- A long conversation compacts: a `compaction` entry exists, the next request starts from the summary plus the kept tail, and original entries remain in SQLite.
- An extension in `~/.dirness/extensions/` registers a tool, a command, a hook, and a provider; the tool appears in the request, the command answers in chat, the hook runs, and the provider is selectable in config.
- `dirness doctor` passes and the section 16 measurements are recorded in the repo.
