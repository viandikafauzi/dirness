# dirness — Architecture

How the pieces fit and where they live. Behavior is in `docs/SPEC.md`; decisions and rejected alternatives are in `docs/DECISIONS.md`.

## 1. Shape

One `dirness serve` process on a Raspberry Pi 4B:

```
                    Telegram long poll            web (loopback HTTP + static app)
                            │                              │
                            └─────────────┬────────────────┘
                                          ▼
                                   interfaces / bindings
                                          ▼
                                  FIFO turn queue (active turn = 1)
                                          ▼
                                     runTurn(session)
                                          │
               ┌──────────────────────────┼───────────────────────────┐
               ▼                          ▼                           ▼
        buildRequest()               provider.stream()           tools.runTool()
   system prompt (frozen)         openai | anthropic         read write edit bash
   active history (SQLite)        + extension providers      skill_manage memory
   user context snapshot                                     delegate schedule
   tool schemas (frozen)                                     + extension tools
               │                          │                           │
               └─────────────── SQLite (one file, WAL) ───────────────┘
                              entries · message_search · bindings ·
                              sessions · skill_usage · cron_jobs ·
                              approvals · grants · usage
```

Alongside the loop: one scheduler timer (only while enabled cron jobs exist), the combined post-turn review (a plain provider call, no tools), and loaded extensions (tools, commands, hooks, providers).

## 2. Source layout (planned)

```
src/
  main.ts                  argv dispatch: serve, run, chat, doctor, skills, sessions, grants
  types.ts                 core types shared across modules
  config/
    load.ts                TOML load + validation + unknown-key errors
    secrets.ts             env then secrets.toml; 0600 check; redaction helpers
    edit.ts                editable settings + setConfigValue (live + persist)
    toml-edit.ts           line-based TOML value patcher (keeps comments)
  platform/                the only place importing Bun.* / node:*
    fs.ts                  read/write/rename, realpath, dirs, locks
    sqlite.ts              open, WAL pragmas, migrate, transaction helper
    sqlite/migrations/     001_init.sql, 002_...
    http.ts                Bun.serve wrapper, static assets
    terminal.ts            raw mode, alternate screen, SIGWINCH, terminal size
    spawn.ts               /bin/bash -lc runner, process group kill, env allowlist
    timers.ts              one-shot timeout / interval helpers (auto-cleared)
    clock.ts               now(), timezone formatting
    random.ts              ids, random tokens
  providers/
    types.ts               StreamRequest, ProviderEvent, Provider, StreamUsage
    openai.ts              OpenAI-compatible adapter (raw fetch, SSE)
    anthropic.ts           Anthropic Messages adapter (raw fetch, SSE)
    sse.ts                 shared SSE line reader
    retry.ts               pre-delta retry policy
    registry.ts            kind -> provider factory; built-ins + extension kinds
    network.ts             provider /models listing (ids + limits), doctor reachability
    model-limits.ts        ModelLimits, resolve/lookup errors for the active model
  loop/
    run-turn.ts            runTurn(session, text, signal)
    request.ts             buildRequest(): system + active history + user context render
    compact.ts             trim/spill first; summary entry; projection helpers
    tokens.ts              estimate + scale tracking
    events.ts              TurnEvent union emitted to interfaces
  tools/
    types.ts               Tool, ToolContext, ToolResult, ApprovalRequest
    registry.ts            core tools + extension tools; frozen schema list
    read.ts write.ts edit.ts bash.ts skill-manage.ts memory.ts delegate.ts schedule.ts
    run-tool.ts            validate -> hooks -> approval -> execute -> cap/spill
    approvals.ts           pending queue, decisions, grants
    spill.ts               file output writer, head/tail summarizer
  skills/
    store.ts               scan, parse, validate, atomic write, index
    review.ts              combined skill + memory review call and apply
  memory/
    files.ts               MEMORY.md / USER.md read, add/replace/remove, caps
    search.ts              FTS5 write/query helpers
  sessions/
    store.ts               session rows, entries (tree), bindings, projection
  cron/
    store.ts               cron_jobs CRUD, next-run computation (cron parser)
    scheduler.ts           single timer, fire due jobs
    jobs.ts                run prompt job / shell job, deliver output
  extensions/
    api.ts                 ExtApi: registerTool, registerCommand, on, registerProvider
    loader.ts              load ~/.dirness/extensions/*/index.ts, error isolation
    hooks.ts               event dispatch in registration order
  gateways/
    telegram.ts            getUpdates poller, send/typing, buttons, commands
    web.ts                 routes, NDJSON turn stream, auth, static assets
    commands.ts            built-in slash commands shared by interfaces
  cli/
    run.ts chat.ts doctor.ts skills.ts sessions.ts grants.ts
    chat-runtime.ts        shared TurnRunner/binding/turn wiring for line REPL + TUI
    tui.ts tui-render.ts keys.ts tui-edit.ts   full-screen local TUI (state, renderer, keys/edit)
    setup.ts               interactive serve onboarding (missing config/secrets)
  util/
    log.ts                 stderr lines ts level event k=v
    errors.ts ids.ts
web/
  index.html app.js style.css       embedded in binary at build
tests/
  fake-provider.ts fake-transport.ts fake-clock.ts temp-home.ts
```

Dependency direction: `platform` → nothing project-internal. `config`, `providers`, `sessions`, `skills`, `memory`, `cron`, `tools`, `loop` depend on `platform` and `types` only. `gateways`, `extensions`, `cli` compose them. `main.ts` is the only place that wires concrete objects.

## 3. Core data shapes (`src/types.ts`)

```ts
type Role = "user" | "assistant" | "toolResult";

interface TextBlock { type: "text"; text: string }
interface ToolCall { id: string; name: string; arguments: Record<string, unknown> }

interface UserMessage {
  role: "user";
  text: string;            // what the person typed
  context?: string;        // memory snapshot + skill delta, rendered into the request
  ts: number;
}

interface AssistantMessage {
  role: "assistant";
  text: string;            // prose
  thinking?: string;       // kept if the provider sends it; replayed only as a signed Anthropic block
  thinkingSignature?: string; // Anthropic signature for the thinking block
  toolCalls: ToolCall[];
  stopReason: "end_turn" | "tool_calls" | "length" | "content_filter" | "error" | "aborted";
  usage?: StreamUsage;
  ts: number;
}

interface ToolResultMessage {
  role: "toolResult";
  toolCallId: string;
  toolName: string;
  content: string;         // what the model sees (possibly trimmed)
  isError: boolean;
  ts: number;
}

type StoredMessage = UserMessage | AssistantMessage | ToolResultMessage;

interface SessionEntry {
  id: string;
  sessionId: string;
  parentId: string | null;
  seq: number;
  ts: number;
  type: "message" | "compaction";
  data: StoredMessage | { summary: string; firstKeptEntryId: string; tokensBefore: number };
}

interface Tool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;   // JSON Schema
  execute(args: unknown, ctx: ToolContext): Promise<ToolResult>;
  requiresApproval?: (args: unknown) => boolean | Promise<boolean>;
}

interface ToolContext {
  sessionId: string;
  turnId: string;
  workspace: string;
  signal: AbortSignal;
  approve(request: Omit<ApprovalRequest, "id" | "createdAt" | "expiresAt">): Promise<Decision>;
  onUpdate?(partial: string): void;     // optional streamed tool progress
}

interface ToolResult { content: string; isError?: boolean; details?: unknown }

interface StreamRequest {
  model: string;
  system: string;
  messages: ProviderMessage[];          // provider-neutral; adapter converts
  tools: ToolSchema[];
  maxOutputTokens: number;
}

interface Provider {
  stream(request: StreamRequest, signal: AbortSignal): AsyncIterable<ProviderEvent>;
}
```

`ProviderEvent` is the union in SPEC § 11.1. `TurnEvent` is the gateway-facing union in SPEC § 5.2 plus internal ones (`tool_update`, `usage`).

## 4. The loop

```
runTurn(sessionId, input, signal):
  session = loadSession(sessionId)
  context = readMemorySnapshot() + pendingSkillDelta()
  appendEntry(session, message(user{text: input, context}))
  enqueueSearch(write user message)
  emit turn_start
  iterations = 0
  while true:
    if signal.aborted: break
    if overBudget(session): await compact(session, signal)
    request = buildRequest(session)              # system + projection + schemas
    assistant = await streamAssistant(request, signal)   # retries pre-delta
    appendEntry(session, message(assistant))
    if assistant.stopReason in ("error","aborted"): break
    calls = assistant.toolCalls
    if calls.length == 0: break
    if assistant.stopReason == "length":
      for c in calls: append error toolResult
      continue
    if iterations >= config.agent.max_tool_iterations:
      for c in calls: append error toolResult
      final = await streamAssistant(buildRequest(session, {tools: []}), signal)
      appendEntry(session, message(final)); break
    for call of calls:
      beforeHooks(call)
      result = await runTool(call, ctx)
      appendEntry(session, message(toolResult(result)))
    iterations += 1
  emit turn_end
  maybeRunCombinedReview(session)                 # after reply delivered
```

Details:

- `streamAssistant` consumes `ProviderEvent`s, slices text/tool-call deltas into a partial assistant message, and emits `text_delta`/`tool_update` events. On `finish`, it returns the final message; the caller appends it exactly once.
- Storing before acting: the user entry is committed before the first request; each assistant entry before its tools run; each tool result before the next request. A crash loses at most one in-flight model call.
- `runTool` order: lookup tool → validate args against schema → `beforeToolCall` hook → approval gate if required → `execute` → `afterToolCall` hook → cap/spill output to `tool_output_inline_chars` → return. Unknown tool, invalid args, block, denial, timeout, or throw becomes `{isError:true}` with a readable string.
- The review trigger counter lives on the in-memory session state (`itersSinceReview`), increments in the loop per assistant response that carried tool calls, resets on successful `skill_manage` and after a review runs (SPEC § 9.4).
- `AbortSignal` flows into provider `fetch`, `bash` process-group kill, helper loops, and the approval waiter.

## 5. Request building and prefix stability

`buildRequest(session)` is pure over SQLite + config:

1. System prompt: frozen string built once from identity, environment, tool rules, and the skill index at process start. Also frozen: tool schema list (core + extension tools).
2. Projection: load branch entries by `seq`; latest compaction gives `summary` + `firstKeptEntryId`; messages = entries after that id, or all entries when no compaction.
3. Render each message:
   - user: `<context>` (memory snapshot + skill delta, if any) rendered first, then the timestamp line, then `text`. The stored `context` is already the snapshot as of that turn, so this is deterministic.
   - assistant: text and tool calls.
   - toolResult: toolCallId, toolName, content, isError.
4. Attach tool schemas from the frozen registry.
5. Provider adapter maps the neutral messages to its wire format.

Because every part of the rendered history comes from immutable rows, the prefix is byte-stable across requests within a turn. Compaction is the only operation that changes how the model sees old history. Memory and skill changes never rewrite old entries; they ride on the next user entry.

## 6. SQLite access

- `src/platform/sqlite.ts` owns `bun:sqlite`; everything else uses typed store functions.
- One connection in the process. On open: `journal_mode=wal`, `synchronous=NORMAL` unless `[storage].synchronous="full"`, `busy_timeout=5000`, `foreign_keys=ON`, `wal_autocheckpoint = [storage].wal_autocheckpoint_pages` (default 512 pages, ~2 MiB). No fsync per commit in the default mode.
- Writes run inside `db.transaction(...)`. A message entry + its `message_search` row are one transaction and commit immediately before the next model call or tool action. Per-turn metadata (`usage` rows, `skill_usage` bumps) accumulates in memory and is flushed in one transaction at turn end. A crash loses at most that turn's metadata.
- Memory reads are cached: `memory/files.ts` holds `MEMORY.md` and `USER.md` in process memory, stats each per user turn, reloads on mtime change, and snapshots both into the user entry. Requests never re-read the files.
- Schema DDL in `src/platform/sqlite/migrations/001_init.sql`; migrations are forward-only, applied by `PRAGMA user_version`; a migration that fails rolls back and the process refuses to start.
- `entries` is the source of truth for transcripts. `message_search` is derived; `dirness doctor` can rebuild it from `entries` if it drifts.
- Large tool results are files under `tool-output/<session-id>/<toolCallId>.txt`; the `toolResult` row stores the inline head/tail + path. Deleting a session deletes its `tool-output` folder. The database stores no blobs.
- No automatic `VACUUM` and no integrity scan at boot; `dirness doctor` runs the checks on demand.

## 7. Extensions

- Location and trust: every `~/.dirness/extensions/<name>/index.ts` (or `index.js`) with a default export factory is loaded once at boot, in sorted name order, with full process trust. A throw is logged and that extension is skipped; other extensions continue.
- API object handed to the factory:

  ```ts
  interface ExtApi {
    registerTool(tool: Tool): void;
    registerCommand(cmd: { name: string; description: string; handler(ctx: CommandContext): Promise<string | void> }): void;
    on(event: HookName, handler: (payload: any, ctx: HookContext) => Promise<void | HookResult> | void): void;
    registerProvider(kind: string, factory: (profile: ProviderProfile) => Provider): void;
    readonly config: Readonly<Record<string, unknown>>;   // config.extensions.<name>
  }

  type HookName =
    | "sessionStart" | "sessionEnd"
    | "beforeModelCall" | "afterModelCall"
    | "beforeToolCall" | "afterToolCall"
    | "turnEnd";
  ```

- Hook order: registration order. A `beforeToolCall` handler may return `{block: true, reason}`; a block is an error tool result and skips execution. `afterToolCall` may return `{content?, isError?}` overrides. Other hooks are notification-only in v1; a throw is logged and ignored.
- Tools registered by extensions have their schemas frozen with the core eight at boot and go through the same `runTool` pipeline. Commands collide-check with built-ins and with earlier extensions; a duplicate is skipped with a log line.
- Providers: `registerProvider("kind", factory)` adds a profile kind usable as `[providers.x] kind = "<kind>"` with the profile's generic `base_url`, `api_key` secret name, and `options` table.

## 8. Scheduler

- `cron/store.ts`: parse 5-field cron in `agent.timezone` or system zone; compute `next_run_at` after a given instant; CRUD rows.
- `scheduler.ts`: at start and on any cron row change, recompute the soonest enabled `next_run_at`; arm one `setTimeout` for `min(due - now, 60_000)`; if none, arm nothing. On fire, run every enabled job with `next_run_at <= now`, update its row, re-arm.
- Prompt jobs: enqueue a turn for session `cron_<jobId>` (kind `chat`, source `cron`) as the job's payload; the final assistant text is delivered to `chat_key` through that gateway. Approval requests from the job turn post to the same chat.
- Shell jobs: spawn via `platform.spawn` (`/bin/bash -lc`, workspace cwd, allowlisted env, timeout), capture to `tool-output/cron/<jobId>/<runTs>.txt`, post the capped text to `chat_key`. No approval at run time.
- Creation goes through `schedule` tool → approval in the originating chat → insert row.

## 9. Reviews

`skills/review.ts` builds one provider request with no tools:

- system: combined review instructions + skill index (name+desc) + memory files text
- user: rendered transcript since latest compaction, trimmed to `review.max_input_chars`
- response JSON parsed defensively; invalid JSON or ops are logged and skipped
- valid skill ops call `skills/store` write functions with `created_by: "review"`; valid memory ops call `memory/files` functions; all in one process
- no delete; caps enforced; review counters reset

The review uses the agent's provider unless `review.provider`/`review.model` overrides.

## 10. Gateways

- Telegram (`gateways/telegram.ts`): one poll loop with `getUpdates(offset, timeout=25)`, handling `message`, and `callback_query` for approval buttons. Sends typing every 4 s while a session has an active turn. Splits text under 4000 chars on newline boundaries. Parses built-in commands before the queue. Allowlist by `from.id`.
- Web (`gateways/web.ts`): `Bun.serve` with static assets and open `/api/*` routes (D57; no bearer auth; access control is the network's job). Bind defaults to `127.0.0.1`; Tailscale users set `web.bind` to `0.0.0.0` or the Pi's tailnet IP, or proxy loopback with Tailscale Serve. `POST /api/chat` enqueues a turn and streams `TurnEvent`s as NDJSON, keeping the HTTP response open until `turn_end`; approvals stay open as separate `POST /api/approvals/:id`. `GET /api/status` returns the TUI-equivalent header data and context estimate. Read endpoints query SQLite directly. Usage is aggregated with SQL `GROUP BY` day/model.
- CLI (`cli/run.ts`, `cli/chat.ts`): drive the same queue and TurnEvent stream; approval asks on stderr and reads one line from stdin. On a TTY `dirness`/`dirness chat` runs the TUI (`cli/tui.ts` + `cli/tui-render.ts` + `cli/keys.ts`, sharing `cli/chat-runtime.ts` with the line REPL); when stdin or stdout is not a TTY the line REPL runs.
- All three go through `gateways/commands.ts` for `/new`, `/compact`, `/model`, `/thinking`, `/reasoning`, `/stop`, `/status`, `/skills`, `/learn`, `/config`, `/yolo`, `/restart`, `/exit`, `/quit`, `/title`, `/help`.

## 11. Concurrency model

- Main JS thread runs everything: Bun is single-threaded for our work; async I/O overlaps LLM streams, Telegram poll, SQLite synchronous calls (kept short), and subprocesses.
- One active turn globally; one FIFO queue. Helpers inside `delegate` run up to two child loops concurrently with the parent awaiting them; their `bash` processes are children of the same process.
- SQLite writes are synchronous and small; no connection pooling.
- No worker threads in v1 (codemode-style sandboxes are out of scope; extensions are trusted code).

## 12. Deployment on the Pi

- Build on the dev machine with `bun build --compile --target=bun-linux-arm64 src/main.ts --outfile dist/dirness`.
- Copy `dist/dirness` to `~/.local/bin/dirness` on the Pi.
- Install `deploy/dirness.service` to `/etc/systemd/system/`, edit `User=`, `WorkingDirectory=`, enable and start.
- Runtime home `~/.dirness/` must be owned by the service user, mode 0700; `secrets.toml` 0600.
- Logs go to journald; `journalctl -u dirness -f`.
- No Bun, Node, or package manager needed on the Pi.
- To update: replace the binary and `systemctl restart dirness` (no auto-update).

## 13. TUI, approvals, and setup (D43–D49)

- Approval requests carry the workspace `scope` (`realpath`). An `always` decision stores `(tool, scope)` in `grants`; `ApprovalGate` checks grants by that payload, so "Always allow" is per tool per workspace directory (bash, schedule create, skill delete, helper bash). `--yolo` short-circuits `request()` before any row/ask/grant. Each pending approval gets a derived `AbortSignal` that aborts on timeout and turn abort; the Telegram gateway uses it to edit its approval message (`editMessageText`, keyboard removed).
- `cli/tui-render.ts` is pure and takes a `TuiView` (header, transcript blocks, input/cursor, status, approval, config rows, model rows/message); `cli/tui.ts` owns the state machine (key handling, FIFO turn queue, slash commands, approval, `/config` and `/model` pickers, exit drain) and is testable without streams. `/model` calls the injected `listModels` (provider `/models` via `providers/network.ts`); selecting a model applies its provider-reported limits through `TurnRunner.setModelLimits`. `platform/terminal.ts` is the only code touching raw mode/alternate screen/SIGWINCH.
- `cli/setup.ts` runs inside `dirness serve` on a TTY (or `--setup`): fills missing provider key, Telegram token (getMe) and allow_users (getUpdates discovery or typed id), writing `secrets.toml`/`config.toml` atomically at 0600. Non-TTY keeps exit 2 on missing gateway secrets.
- `config/edit.ts` holds the `/config` settings (`agent.model`, `agent.thinking`, `tools.bash.approval`); `setConfigValue` validates, patches `config.toml` in place via `config/toml-edit.ts`, then mutates the live `Config` (the loop reads model/thinking/approval each turn; review model/provider also read live). Model limits (`context_window`/`max_output_tokens`) are not config: `startServe`, `cmdRun`, and the TUI resolve them from provider `/models` at boot; model changes resolve them before saving, and `TurnRunner` carries the live `ModelLimits` (D56).

## 14. Testing strategy

- `tests/fake-provider.ts` implements `Provider` with scripted turns and records every request it receives (so tests assert system prompt, tools, memory snapshot, message order).
- `tests/temp-home.ts` creates a temp `DIRNESS_HOME` with config, `secrets.toml`, temp SQLite; deleted after.
- Store tests use real SQLite in temp files (no mocks for the database).
- Cron tests inject a fake clock and call the scheduler's tick directly; no real timers.
- Gateway tests call route handlers / a fake Telegram HTTP server; no live network.
- Extension tests load a fixture extension from a temp extensions dir and assert registration, hook order, collision skips, and load-error isolation.
- Measurements on the Pi are recorded under `docs/measurements/` with host, build, method, run count, and spread.
