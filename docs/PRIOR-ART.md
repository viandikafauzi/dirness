# Prior art notes

Read from the repos at these commits on 2026-12-31. These notes explain where dirness's loop and skill design come from. They are reference, not spec; the dirness contract is `docs/SPEC.md` + `docs/DECISIONS.md`.

- Pi: `~/Projects/pi` @ `6549fef836a13f6e9e8a073761c809616e5dd19a` (earendil-works/pi, MIT)
- Hermes Agent: `~/.hermes/hermes-agent` @ `3158e0779add50282a6fa69e16e4eb2a26a9a623` (NousResearch/hermes-agent, MIT)
- Nouride: `~/.hermes/cache/scratch/nouride` @ `08d1cbc6b7027ca17d718c7a58b68c632770955b` (FSL-1.1-ALv2, reference only)

## 1. Pi's agent loop

Files: `packages/agent/src/agent-loop.ts` (952 lines), `types.ts`, `agent.ts`; `packages/coding-agent/src/core/agent-session.ts`; `packages/coding-agent/docs/how-pi-works.md`, `docs/compaction.md`.

### Shape

- `agentLoop(prompts, context, config, signal, streamFn)` wraps `runAgentLoop` in an `EventStream` (`agent-loop.ts:47`). `agentLoopContinue` resumes from the current context for retries (`:80`).
- Messages are `AgentMessage` (LLM messages plus app-defined custom messages). Conversion to provider messages happens only at the request boundary: `transformContext` → `convertToLlm` → `normalizeContext` (`streamAssistantResponse`, `:390-406`; types `types.ts:193-349`).
- System prompt and tool declarations live in the transcript as system messages. `declareToolChanges` computes `toolsAdded`/`toolsRemoved` against the executable set and inserts/updates a system message, so a tool loadout change is a transcript event, not a prompt rebuild (`:342-372`).

### Two nested loops (`runLoop`, `:172-330`)

- Outer loop: after the inner loop finds nothing left (no tools, no steering), it polls `getFollowUpMessages()`. If any, they become pending and the inner loop runs again. A `finishTurn` decision `{action:"continue"}` forces one more request when nothing is queued; `{action:"end"}` exits.
- Inner loop: runs while `hasMoreToolCalls || pendingMessages.length > 0`:
  1. After a completed turn, `prepareNextTurn(lastCompletedTurn)` may replace context/model/thinking level and append prepared messages (compaction and system-prompt refresh hook in here in coding-agent, `agent-session.ts:1014-1048`). Then poll steering again if none yet pending.
  2. Append prepared + steering messages (emit message_start/message_end).
  3. `prepareRequest(context, model, thinking)` runs before every provider request (`:228-248`).
  4. `streamAssistantResponse` pushes a partial assistant message into context at `start`, replaces it on every delta event, swaps in the final message at `done`; emits `message_update` per delta (`:421-478`).
  5. `stopReason` error/aborted: `finishTurn`, emit `turn_end` + `agent_end`, return (hard exit, `:254-265`).
  6. Tool calls: if `stopReason === "length"` (output token limit) every call is failed with an error result instead of executed, because arguments may be truncated (`:276-280`, `failToolCallsFromTruncatedMessage:488`). Otherwise `executeToolCalls`; append tool result messages; `hasMoreToolCalls = !terminate` where terminate requires every finalized result to set `terminate: true`.
  7. Snapshot `lastCompletedTurn`; call `finishTurn`; emit `turn_end`; poll steering; repeat inner while tools or steering remain.

### Queueing

- `getSteeringMessages()`: injected after the current assistant turn's tool calls finish, before the next model call. Typed while the agent works. Polled at loop start, after `prepareNextTurn`, and after turn finish (`:185, 213, 304`).
- `getFollowUpMessages()`: only when the agent would otherwise stop (`:311`).
- Queue modes `all` / `one-at-a-time` (`types.ts:49-55`).
- Transcript holds the truth; `Agent` (event reducer) exposes `steer()`, `followUp()`, `abort()`, `waitForIdle()`, and `subscribe()` whose listeners are awaited before idle (`agent.ts:280-366`).

### Tool call pipeline (`:518-952`)

- Mode: default parallel; a per-tool `executionMode: "sequential"` makes the whole batch sequential (`:525-532`). Parallel prepares sequentially, then runs allowed calls concurrently; `tool_execution_end` emits as each completes but result messages are appended in assistant source order (`:592-659`).
- Per call:
  1. Abort check.
  2. Find tool; missing → error result (`missingToolError` hook customizes text).
  3. `prepareArguments` compat shim, then schema validation.
  4. `beforeToolCall` hook (`types.ts:326`): return `{block: true, reason?, terminate?}` → error tool result, no execution. Any error in validation/hook → error result.
  5. `tool.execute(id, args, signal, onUpdate)`; throws become error results; `onUpdate` streams partial output.
  6. `afterToolCall` hook (`types.ts:341`): may override content/details/isError/usage/terminate; field-by-field, no deep merge.
  7. `tool_execution_end` event, `createToolResultMessage`, emit message_start/message_end.
- `runToolCall()` exports the same steps so tools calling tools get the same hooks (permission checks apply, `:814`).

### Events (`types.ts:535+`)

`agent_start`, `agent_end`, `turn_start`, `turn_end`, `message_start`, `message_update`, `message_end`, `tool_execution_start`, `tool_execution_update`, `tool_execution_end`. A "turn" is one assistant response plus its tool results.

### Compaction in coding-agent

- Hooked via `prepareNextTurnWithContext` → `_compactBeforeNextAssistantResponse(turn.context)` (`agent-session.ts:1020-1047`); summary inserted as a session `compaction` entry; originals stay in the tree; trigger `contextWindow - reserve` with defaults reserve 16,384 / keep 20,000 (`compaction.ts:126-129`).
- `docs/how-pi-works.md`: messages and events form a tree, active branch supplies history; compaction inserts a summary that replaces older messages in later requests.

### What dirness takes

- Two nested loops collapsed to one bounded loop (per-turn queue is our FIFO; no steering/follow-up in v1).
- The hook seams: prepare request (compaction), before/after tool call, finish turn (review trigger).
- Tool pipeline steps: validate → before hook → approve → execute → after hook → error results instead of throws → truncated-output rule (`length` fails calls).
- Frozen system prompt and tool schemas in the transcript/prefix; only compaction rewrites history.
- Sequential tools in v1 (simpler than Pi's parallel batch; helpers provide the concurrency).
- Events as the gateway contract.

### What dirness leaves

- Steering and follow-up mid-run queues; parallel tool batches; tree branching UI (`/tree`, `/fork`, `/clone`); custom AgentMessage extensions; RPC/SDK modes; in-process TS extension sandbox nuances (we keep extensions trusted).

## 2. Hermes skill system

Files: `tools/skill_manager_tool.py`, `tools/skills_tool.py`, `agent/prompt_builder.py`, `agent/background_review.py`, `agent/review_signals.py`, `agent/turn_iteration_prep.py`, `agent/learn_prompt.py`, `agent/curator.py`, `tools/skill_usage.py`, `agent/skill_utils.py`, `agent/skills_index_delta.py`.

### Store and discovery

- Skills are `~/.hermes/skills/[category/]<skill>/SKILL.md` with optional `references/`, `templates/`, `scripts/`, `assets/`. Frontmatter requires `name` and `description`; validator cap 1024 chars, but the prompt index clips to `skills.index_desc_limit` (default 60 chars). Body max 100,000 chars.
- The system prompt carries a `## Skills` index: name + clipped description + guidance ("MUST load it with skill_view", "fix it with skill_manage", "After difficult/iterative tasks, offer to save as a skill"). `skill_view(name)` loads full content on demand and bumps usage; `skills_list` returns name/description only.
- Prompt cache discipline: index built once, cached in-process and in `~/.hermes/.skills_prompt_snapshot.json`; changes after start ride a user-message note (`skills_index_delta`), never a prompt rebuild.

### `skill_manage`

- One tool, actions `create`, `edit`, `patch`, `delete`, `write_file`, `remove_file`; the advertised schema is an atomic `operations` array (a batch rolls back together). Per-action shapes; `patch` prefers `old_string`/`new_string`; full rewrite is last resort.
- Guards: name regex/length; frontmatter and body validation; description budget check against the 60-char index (a changed description must fit; unchanged legacy over-limit allowed); read-before-write enforced from the transcript (must `skill_view` the target during this review/turn); per-skill locks; atomic replace; post-write security scan for background writes; mutation ledger with before/after hashes/backups; usage telemetry.
- Delete is guarded: background review cannot delete; curator may archive (not delete); foreground delete on user-directed calls.

### Creation on the fly

1. **In-turn:** the system prompt tells the model to save non-trivial workflows with `skill_manage` and to patch skills that proved wrong. `/learn` builds a special prompt that turns described sources into a skill (`agent/learn_prompt.py`), with authoring standards (name, <=60-char trigger-first description, section order, no invented commands, supporting files under `scripts/`/`references/`).
2. **Post-turn background review:** `_iters_since_skill` increments each tool-calling iteration (`turn_iteration_prep.py:166`); default interval 10 (`skills.creation_nudge_interval`). `skill_review_due` checks the counter and that `skill_manage` is in the valid tools (`review_signals.py:31-40`). At turn end the finalizer decides once, resets the counter, and spawns a forked agent in a daemon thread (whitelisted tools; same provider/prefix cache; no changes to the main conversation or its cache).
   - `_SKILL_REVIEW_PROMPT` (`background_review.py:532`) tells the fork to be active, then prefers: (1) patch a skill that was loaded this session, (2) patch an existing umbrella, (3) add a support file under an umbrella, (4) create a new class-level skill only if nothing fits. Read-before-write enforced. Never delete. "Nothing to save" is allowed but not the default. It also carries the combined memory review prompt when both dimensions are due.

### Maintenance

- `tools/skill_usage.py`: `.usage.json` sidecar keyed by skill name (never frontmatter); records created_by, use_count, patch_count, last_used_at, lifecycle state `active|stale|archived`, pinned flag.
- `agent/curator.py`: inactivity-driven, no cron daemon. Defaults: `interval_hours` 168 (7 days), `min_idle_hours` 2, stale after 14 days, archive after 30 days. Deterministic transitions run by default; pinned, cron-referenced, and locked skills skip; first sight seeds the clock; never auto-delete, only move to `.archive/`. An LLM consolidation pass is opt-in (`curator.consolidate = false`) and constrained to umbrella-building: no delete, skip pinned/bundled/external, archive with `absorbed_into` so it is recoverable. A ledger records every mutation; snapshots live under `.curator_backups/`.
- `hermes curator` CLI: status, run (`--dry-run`, `--consolidate`), restore, lock/pin, prune, ledger rollback.

### What dirness takes

- Markdown skills, prompt index by name + <=60-char description + path, bodies loaded on demand with `read`.
- Same validation rules; read-before-write; atomic writes; no delete from review; `pin` respected.
- In-turn `skill_manage` plus a post-turn review, with a combined skills + memory prompt and Hermes's preference order (used skill → umbrella → support file → new class-level skill).
- Usage counters (`skill_usage` table), `/learn`, prompt guidance to patch wrong skills.
- One review pass, no consolidation pass in v1.

### What dirness changes

- No `skill_view`/`skills_list` tools: `read` loads the body from the path in the index; the index itself is in the prompt (saves two tools).
- The review is one plain provider call returning JSON, not a forked agent with tools: cheaper on the Pi, no second transcript, no read-before-write dance (patches are applied by the harness after validation). It does not get the forked agent's prompt cache benefit.
- Skills and memory review are one pass; the counter resets on review or `skill_manage`; `/learn` forces it.
- Usage and metadata live in SQLite `skill_usage` instead of a JSON sidecar.
- No archive/consolidation pass in v1; `dirness skills list` shows stale candidates.

## 3. Nouride notes used as bounds

- Single Bun binary, one SQLite database; `docs/SYSTEM_REQUIREMENTS.md` measured linux-arm64 idle 59-67.5 MB resident (27 MB anonymous) with one agent, 64 MB cgroup floor, ~80 MB on a Pi Zero 2 W, 0.17% CPU idle with 9 gateways, ~120 MB disk. These numbers are the sanity bound for dirness performance targets, not a promise.
- One timer for cron set to the soonest job, capped around a minute for wall-clock jumps; no fixed per-second ticker (SPEC § 8.4).
- Compact tool profile: 9 tool schemas sent whole, the rest behind `use_tool`; whole prompt ~15k tokens vs ~6k compact (SPEC § 6.4). Shows the token cost of tool schemas and a deferral fallback if the 8 dirness tools plus extensions ever grow large.
- Spill large results to files with measured head/tail + path; trim in-turn to 60% of the line in one jump to protect the prefix (SPEC § 6.4).
