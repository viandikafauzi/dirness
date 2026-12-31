# dirness operations runbook

Written for an agent operating dirness on the Pi. Run commands literally; where output matters it
is stated. Repo root: `/home/pi/dirness`. Runtime home: `~/.dirness` (override `DIRNESS_HOME`).

## What exists right now (phases 0–11)

- CLI commands: `serve` (`--yolo`, `--setup`), `doctor` (`--network`), `run` (`--new`, `--yolo`),
  `chat` (`--session`, `--yolo`), bare `dirness` (interactive chat), `skills list|show`,
  `memory show`, `sessions list|delete|rename`, `grants list|revoke`, `update` (`--version <tag>`),
  `uninstall` (`--yes`, `--keep-data`), `--version`, `--help`.
- Local TUI on a TTY (header with model, provider-derived context window, thinking level, workspace
  directory and session; chat-style transcript, input box, numbered approval panel, `/config`
  settings panel); line REPL when stdin or stdout is not a TTY. Shared `cli/chat-runtime.ts`.
- `agent.thinking` (`off|low|medium|high`) mapped to provider reasoning fields; `/config <key> <value>`
  changes model/thinking/bash approval live and persists to `config.toml` (line patcher keeps
  comments). Context window and max output come from the provider `/models` metadata (D56).
  `/model`, `/thinking` and `/reasoning` are aliases for those settings; `/restart` in Telegram
  restarts the serve process only (D52). `--yolo` skips every approval (no rows/grants).
- Approvals: "Always allow" is directory-scoped per tool (`grants.payload` = real workspace dir),
  so bash/schedule/skill delete are allowed in that workspace and re-ask in another directory.
  Telegram approval messages are edited in place with the outcome and buttons removed.
- `dirness serve` on a TTY runs interactive setup for missing provider key, web token, Telegram
  bot token (getMe) and `allow_users` (getUpdates discovery or typed id); `--setup` forces the
  Telegram prompt. Non-TTY keeps exit 2 on missing gateway secrets.
- Config + secrets loading, SQLite (all v1 tables), sessions/entries/FTS, the turn loop with
  token budget, compaction and tool-output spill, all eight core tools (`read` / `write` / `edit` /
  `bash` / `memory` / `skill_manage` / `delegate` / `schedule`) with approval gate + grants,
  OpenAI-compatible and Anthropic streaming providers with pre-delta retry, per-call usage rows.
- Skills store (prompt index, delta notes, usage counters), `MEMORY.md`/`USER.md` snapshots,
  FTS5 session search, the combined post-turn review, and in-process helpers (`delegate`: up to
  two concurrent blank helpers with `read`/`write`/`edit`/`bash`, shared grants, `helper` approval
  labels, helper sessions and usage under the parent).
- Cron: `src/cron/expr.ts` (5-field cron + timezone next-run), `src/cron/store.ts` (job rows),
  `src/tools/schedule.ts` (create/list/remove with approval + exact-spec grants),
  `src/cron/scheduler.ts` (single timer capped at 60 s, missed runs skipped) and
  `src/cron/jobs.ts` (prompt turns in `cron_<jobId>`, shell jobs captured to `tool-output/cron/`).
- Extensions: `src/extensions/api.ts` (`ExtApi`, hooks, commands), `hooks.ts` (ordered dispatch
  with block/override semantics), `loader.ts` (`<extensions.dir>/<name>/index.{ts,js}` sorted,
  factory isolation, tool/command/provider collision skips). `[extensions] dir` config key.
  Extension tools freeze after the core eight; extension commands answer via `/name` with no
  model call; `doctor` lists loaded count and load failures.
- Serve + Telegram: `src/serve.ts` boots the process (expire approvals, extensions, scheduler,
  Telegram poller, web server, ready line, signal shutdown), `src/gateways/turn-service.ts` (one
  active turn + FIFO queue max 10), `src/gateways/router.ts` (approval + delivery routing by chat
  key), `src/gateways/telegram.ts` (long poll, allowlist, plain chunked replies, typing action
  every 4 s, inline approval buttons, callback queries, `/approve` `/deny`, shared slash
  commands, offset in `meta`). `dirness serve` handles SIGTERM/SIGINT.
- Web: `src/gateways/web.ts` (bearer auth before `/api/*`, NDJSON turn stream, approval endpoint,
  sessions/skills/memory/usage endpoints, delete session, static assets embedded via
  `src/platform/http.ts` `Bun.serve` wrapper), `web/index.html`, `web/app.js`, `web/style.css`
  (five views: Chat, Sessions, Skills, Memory, Usage; vanilla JS; no external resources).
  `serve` listens on `web.bind:web.port` when enabled and prints the real port in the ready line.
- Doctor: read-only checks for version/arch/bun/config/secrets/dirs/skills/extensions, SQLite
  integrity + foreign keys + row counts + file size, jobs count, and `--network` provider
  reachability + Telegram `getMe` token check. Install guide: `docs/INSTALL.md`; Pi checks:
  `scripts/pi-verify.sh`; Pi measurement tool: `bench/measure-pi.py`.
- Not built yet: only the Pi hardware measurements themselves; `docs/measurements/2026-12-31-pi-serve.md`
  is pending until the script runs on the Pi.

## 1. Prerequisites

- Raspberry Pi 4B, 64-bit Raspberry Pi OS / Debian 12, aarch64. Production runs one compiled
  binary; Bun is only needed to build/test.
- Bun 1.5.0 at `~/.bun/bin/bun` (check `.bun-version`). Every new shell needs:

```bash
export PATH="$HOME/.bun/bin:$PATH"
```

## 2. Build, typecheck, test

```bash
cd /home/pi/dirness
bun run check          # tsc --noEmit + bun test  -> "178 pass, 0 fail"
bun run build          # -> dist/dirness (bun-linux-arm64, ~109 MB)
./dist/dirness --version
```

On an x86 dev box the arm64 binary cannot execute; make a throwaway host build for smoke tests
with `bun build --compile src/main.ts --outfile dist/dirness-host` (never shipped).

`dist/` and `node_modules/` are gitignored. If `bun run build` was not run since a code change,
run it before any manual test of `./dist/dirness`.

## 2b. Install from a release (the one-liner)

On a Pi with 64-bit Raspberry Pi OS:

```bash
curl -fsSL https://raw.githubusercontent.com/viandikafauzi/dirness/main/install.sh | sh
```

Downloads the latest GitHub Release (`dirness-linux-arm64`, `.sha256`, `config.example.toml`),
verifies the checksum, installs `~/.local/bin/dirness`, creates `~/.dirness/` (`config.toml`,
`secrets.toml` mode 0600) only when missing, and runs `doctor`. Options: `--version <tag>`,
`--from-source`, `--install-dir <dir>`. `tests/install.test.ts` covers it against a local fixture.
Publish a release by pushing a tag that matches `package.json`: `git tag v0.1.0 && git push
origin v0.1.0`. `.github/workflows/release.yml` runs `bun run check`, builds the arm64 binary,
writes the SHA-256, and creates the GitHub Release.

## 3. Bootstrap a runtime home

```bash
mkdir -p ~/.dirness && chmod 700 ~/.dirness
cp /home/pi/dirness/config.example.toml ~/.dirness/config.toml
chmod 600 ~/.dirness/config.toml
```

Minimum config for a real turn on opencode-go (edit `~/.dirness/config.toml` to this shape; keep
the rest of the example file if you prefer):

```toml
[agent]
provider = "opencode-go"
model = "deepseek-v4.1-flash"

[providers.opencode-go]
kind = "openai"
base_url = "https://opencode.ai/zen/go/v1"
api_key = "opencode_go"          # secret NAME, never the value

[telegram]
enabled = false                  # set true with token + allow_users for the bot
[web]
enabled = false                  # set true with token for the five-view app

[log]
level = "warn"
```

Secrets — two ways, env wins over the file:

```bash
# A) file (must be mode 0600 or the runtime refuses to start):
install -m 600 /dev/null ~/.dirness/secrets.toml
# then put one line in it:   opencode_go = "<the key>"
# B) environment (keeps the key off disk):
export DIRNESS_SECRET_OPENCODE_GO='<the-key>'
```

Never put a key value in `config.toml`; the loader rejects credential-shaped values in
`api_key`/`token` fields. `opencode-go` requires the `x-opencode-session` header; both adapters add
it automatically for `opencode.ai` hosts (D31), so no extra config is needed.

## 4. Verify with doctor

```bash
DIRNESS_HOME=~/.dirness ./dist/dirness doctor
DIRNESS_HOME=~/.dirness ./dist/dirness doctor --network
```

Expected with the config above: `ok` lines for `version`, `arch`, `bun`, `config`, `secrets`,
`secret opencode_go present (providers.opencode-go.api_key)`, `dir *`, `skills <N>`,
`extensions <N> loaded`, `sqlite ... schema=1 integrity=ok foreign_keys=ok size=<bytes>`,
`rows meta=... sessions=... entries=... ...`, `jobs <enabled> enabled (<total> total)`, then
`doctor ok`; exit code 0. `doctor` creates nothing: missing directories are `warn dir ... missing
(dirness serve creates it)`; missing referenced gateway/provider secrets are `fail secret <name>
missing (...)` and exit code 1. Exit 2 is reserved for `run`/`serve` config/secret errors; unknown
`doctor` checks are `fail`.

`--network` also validates the agent provider (`GET <base_url>/models` with the profile auth
headers; 401/403 and 5xx fail) and the Telegram bot token (`getMe`) when Telegram is enabled. Tokens
and API keys never appear in output. Provider 401 with the key present is `fail network provider
<name> HTTP 401: authentication rejected`; Telegram invalid token fails with the Telegram
description. See `docs/INSTALL.md` for the full Pi install.

## 5. Run one turn

```bash
DIRNESS_HOME=~/.dirness ./dist/dirness run --new "Reply with exactly: OK"
```

- stdout: the final assistant text (`OK`). stderr: approval prompts and errors. Exit 0 on
  `end_turn`/`tool_calls` finish, 1 on provider error/abort, 2 on bad argv/config/secret.
- `run` creates the home directories and opens/creates `dirness.db` (migrations run at open).
- Session binding is `cli:<session>`; default session is `default`. `--session work` uses
  `cli:work`; `--new` deletes that binding so the next turn starts a fresh session.
- A bash tool call needs approval: the prompt shows `dir: <workspace>` and the full command on
  stderr and reads one line from stdin — `y` (once), `a` (always → directory grant for the tool in
  that workspace; later bash commands in the same dir skip the prompt, another dir asks again),
  anything else denies. Deny is returned to the model as an error tool result and the loop
  continues. `--yolo` skips the gate for the whole run (no approval rows).
- Check what was stored:

```bash
python3 - <<'PY'
import json, os, sqlite3
db = sqlite3.connect(os.path.expanduser("~/.dirness/dirness.db"))
for seq, typ, data in db.execute("select seq, type, data from entries order by seq"):
    d = json.loads(data)
    print(seq, typ, d.get("role"), repr((d.get("text") or "")[:60]), d.get("stopReason"))
print(list(db.execute("select provider, model, input_tokens, output_tokens from usage order by id")))
PY
```

## 5b. Interactive chat (TUI on a TTY, line REPL when piped)

```bash
DIRNESS_HOME=~/.dirness ./dist/dirness                      # TUI, binds cli:chat
DIRNESS_HOME=~/.dirness ./dist/dirness chat                 # same
DIRNESS_HOME=~/.dirness ./dist/dirness chat --session work  # binds cli:work
DIRNESS_HOME=~/.dirness ./dist/dirness --yolo               # TUI, approvals skipped
```

TUI (stdin and stdout are TTYs):

- Header: `dirness <version> · provider/model · ctx <used>/<window> · auto <budget> · think <level> ·
  <workspace dir> · cli:<session>` (plus `YOLO` when active); `used` is the scaled context estimate
  and `auto` is the auto-compaction threshold (`floor(context_window * max_context_ratio) -
  max_output_tokens`), where both window and output limit come from the provider's `/models`
  metadata for the active model (D56). Narrow terminals drop version/session and `auto`, and keep
  the directory tail.
- Transcript in chat style: user prompts are right-aligned (cyan bold, no label), assistant text
  and `[tool]` lines are left-aligned (no `dirness:` label); dim system lines, red errors; bordered
  input box with block cursor; footer with status and key hints. After a completed turn the status
  shows `tokens <in> in / <out> out · <tps> tok/s · cache hit XX.X%` (output tokens over summed
  model streaming time; cache hit = cached input / input tokens, one decimal, `0.0%` when empty).
  While a turn runs, messages typed are queued FIFO; slash commands run immediately.
- Keys: Enter sends, Backspace/Delete, arrows, Home/End, Ctrl+A/E/U/K/W edit; Esc or Ctrl+C aborts the
  active turn; Ctrl+C on idle (or `/exit`) exits after draining the aborted turn; Ctrl+D exits when
  the input is empty.
- Approvals replace the panel above the input with numbered choices `1 Allow once`, `2 Always
  allow (this dir)`, `3 Deny`; `1`/`2`/`3` (and `y`/`a`/`n`) resolve immediately without Enter,
  arrows move the highlight and Enter confirms, Esc denies. The panel shows `dir:` plus the
  command/args; selection starts on Allow once.
- `/config` with no arguments opens the settings panel: ↑/↓ select, Enter edits the value, Esc
  closes. Editing model/thinking/bash approval updates the live config and rewrites that key in
  `config.toml` (comments preserved, mode 0600); context window and output limit are not settings
  (D56). Direct `/config <key> <value>` (short or dotted key) works in TUI, line REPL, and Telegram
  when `serve` passes the config path.

Line REPL (piped or non-TTY):

- Plain lines run turns. Streamed assistant text goes to stdout; the banner, `dirness> ` prompt,
  `[tool] <name> <args preview>` lines, errors, and approval prompts go to stderr. One
  `TurnRunner` lives for the whole chat (prompt/tools frozen, token scale, skills index).
- Approvals: the prompt appears on stderr and reads one line from the same stdin: `y` (once), `a`
  (always → directory grant), anything else or EOF denies. A denied call is an error tool result;
  the loop continues.
- Slash commands (no model call, except `/learn`'s turn):
  - `/new` - clear the binding; the next message starts a fresh session with a title from its first line.
  - `/compact` - summarize older history now (same code as automatic compaction).
  - `/model [name]` - with no argument, query `GET <base>/models` on the active provider and open a picker: a scrolling panel in the TUI (↑/↓/Home/End select, Enter saves, Esc closes) or an inline keyboard in Telegram (`✓` marks current, click saves). With `[name]` set `agent.model` directly. Both save to `config.toml`.
  - `/thinking [level]` and `/reasoning [level]` - show or change reasoning effort; both call the same function.
  - `/stop` - abort the active turn when there is one (chat runs turns synchronously, so it
    usually answers `no active turn`).
  - `/status` - model, session id, title, turn state, queue length, skill count, enabled job count, version.
  - `/skills` - list `- name: description` from the live index.
  - `/learn <text>` - run one turn with the skill-writing prompt for `<text>`, then force the combined review.
  - `/config [key] [value]` - list/show/change live settings; values are saved to `config.toml`.
  - `/yolo [on|off]` - toggle process-wide approval bypass live (off by default; not persisted; TUI and Telegram too).
  - `/title [text]` - show the current title, or set it (max 120 chars).
  - `/help` - list commands. `/exit` or `/quit` (or Ctrl+D) leaves the REPL.
  - Any other `/name` prints `unknown command /name (try /help)` and makes no model call.
- Titles: a session's title starts as the first non-empty line of its first user message
  (trimmed, 80 chars) and can be replaced with `/title` or `sessions rename`.
- Piped example (useful in scripts and tests):

```bash
printf 'hello\n/title Smoke test\n/status\n/exit\n' | DIRNESS_HOME=~/.dirness ./dist/dirness chat
```

Exit code is 0 on `/exit`/EOF; config or secrets errors print `dirness chat: ...` and exit 2.

## 5c. Sessions, grants, skills, memory commands

```bash
./dist/dirness sessions list
# id=s_... source=cli kind=chat entries=12 bytes=3456 last=2026-12-31 11:18 binding=cli:chat title="Smoke test"
./dist/dirness sessions rename <id> "New title"
./dist/dirness sessions delete <id>          # also removes its tool-output/<id> folder
./dist/dirness grants list                   # key=... tool=bash payload="/path/to/workspace" created=...
./dist/dirness grants revoke <key> | grants revoke all
./dist/dirness skills list                   # - name: description (uses=N, patches=N[, last=...])
./dist/dirness skills show <name>            # raw SKILL.md
./dist/dirness memory show                   # both files with char counts vs caps
```

Unknown ids exit 1; usage errors exit 2. All of these ensure the home dirs and open the DB
(like `run`); `doctor` stays the check that creates nothing.

## 5d. Serve, Telegram, and web

```bash
DIRNESS_HOME=~/.dirness ./dist/dirness serve                # on a TTY: prompts for missing setup first
DIRNESS_HOME=~/.dirness ./dist/dirness serve --setup        # force the Telegram prompt even if disabled
DIRNESS_HOME=~/.dirness ./dist/dirness serve --yolo         # auto-approve every gated tool call
# ready line on stdout: dirness 0.1.0 ready port=8787 telegram=on web=on skills=0 extensions=0 jobs=0
```

- Interactive setup on a TTY before boot: missing provider `api_key` secret is asked; a missing web
  token secret is generated (32-byte base64url) and printed once; a missing Telegram bot token is
  asked and checked with `getMe` (empty skips and writes `telegram.enabled = false`); if
  `telegram.allow_users` is empty it asks you to send a private message to the bot (discovers your
  id via `getUpdates` for up to 20 s) or type your numeric id. When everything is present it asks
  nothing and makes no network call. Non-TTY (systemd) keeps the old behavior: missing enabled
  gateway secret exits 2.
- Boot order: config, secrets (enabled gateway secrets must exist or exit 2), dirs, SQLite +
  migrations, expire stale pending approvals, redacting logger, extensions, providers, runner +
  turn service, scheduler, Telegram poller (if enabled), web server (if enabled), ready line.
  SIGTERM/SIGINT stop the scheduler and gateways, abort the active turn (store partial output
  within 4 s), and close SQLite; exit 0.
- One active turn process-wide and a FIFO queue of up to 10; extra turns in the same or other
  chats wait, beyond 10 replies `queue full, wait a moment`. `/stop` aborts only the active
  turn belonging to that chat.
- Telegram: only private chats from `telegram.allow_users`; binding `tg:<chat>`. Replies are
  plain text split into ≤4000-char chunks on newline boundaries; `sendChatAction("typing")`
  runs on `turn_start` and every 4 s; slash commands go through the shared command set plus
  `/approve` and `/deny`; approvals show inline buttons `Allow once`, `Always allow`, `Deny` with
  the command and `dir: <workspace>` (callback queries also resolve them); once decided (button,
  `/approve`, `/deny`, timeout, abort, stop) the message is edited to show `→ approved...`/`→
  denied...` and the keyboard is removed; the getUpdates offset persists in `meta.telegram_offset`.
- Remote restart from Telegram: `/restart` replies `restarting dirness service…`, then `cmdServe`
  stops the handle cleanly. Under systemd (`INVOCATION_ID`/`JOURNAL_STREAM`) it exits 1 so
  `Restart=on-failure` starts a fresh process (loading a newly updated binary/config); outside
  systemd it spawns a detached `selfCommand()` copy and exits 0. The machine is never rebooted.
  `/model`, `/thinking`, `/reasoning` work from Telegram when serve passes `configFile` (it does); `/model` with no arguments sends an inline keyboard of models queried from the active provider, and clicking one saves it through `setConfigValue`.
- Web: `web.bind:web.port` (default `127.0.0.1:8787`), bearer token = the `web` secret value for
  all `/api/*` routes, static app at `/`. `POST /api/chat` streams NDJSON `TurnEvent`s plus
  `approval_request`; `turn_end` includes `generationMs` and `context` for tokens/s and header updates (D54); `POST /api/approvals/:id` decides; `GET /api/status[?session=<id>]` returns the TUI-style model/thinking/workspace/session/context/yolo data; the mobile layout fits 390x844 with the status header and token footer, and chat restores the `web:main` session. Sessions/skills/memory/usage endpoints
  feed the five views. Access remotely through an SSH tunnel; keep the bind on loopback.
- Cron jobs run in the same process: prompt jobs create/extend `cron_<jobId>` sessions and
  deliver final text to the job's chat (`tg:*` or open web stream; no web stream logs
  `web_deliver_no_stream` and the transcript is still in Sessions); shell jobs run through bash
  with captured output under `tool-output/cron/`; missed runs while stopped are skipped.

## 5e. Update and uninstall

```bash
DIRNESS_HOME=~/.dirness dirness update                    # latest GitHub release
DIRNESS_HOME=~/.dirness dirness update --version v0.2.0   # specific tag
DIRNESS_HOME=~/.dirness dirness uninstall                 # asks on a TTY
DIRNESS_HOME=~/.dirness dirness uninstall --yes --keep-data   # scripted, keep runtime home
```

- `dirness update` uses the same release URLs, asset names, and SHA-256 check as `install.sh`:
  `DIRNESS_RELEASE_BASE` overrides the base (mirrors/tests); without it a `--version` tag downloads
  from `releases/download/<tag>` and no tag from `releases/latest/download`. It downloads
  `dirness-linux-arm64` plus `dirness-linux-arm64.sha256`, verifies the hash, writes a staged
  `.dirness.new.<id>` next to the target (0755), runs `<staged> --version`, then renames it over the
  running executable. Linux arm64 only (exit 2 otherwise); refuses to run when the executable is
  `bun` (source checkout, exit 1). Failures exit 1, remove the staged file, and leave the installed
  binary alone. Config, secrets, and data are never touched.
- `dirness uninstall` asks `Remove <binary> and <home>? [y/N]` on a TTY. Without a TTY it requires
  `--yes` (exit 2 otherwise); declining prints `cancelled` and exits 1 without removing anything.
  `--keep-data` removes only the binary. It refuses when `DIRNESS_HOME` resolves to `/` or `$HOME`.
  It never runs `sudo`; when a binary was removed it prints the systemd cleanup command
  (`sudo systemctl disable --now dirness && sudo rm /etc/systemd/system/dirness.service`).
- Restart the service after updating: `sudo systemctl restart dirness`. Migrations are forward-only;
  do not downgrade after a newer binary migrated the database.

## 6. Tests

```bash
bun test                              # all
bun test tests/loop.test.ts           # one file
bun test -t "bash approval"           # by name
```

No live network in tests: `tests/fake-provider.ts` scripts model turns; `tests/harness.ts`
(`makeHarness`, `bindCliSession`) wires a temp home + real SQLite + `TurnRunner`; adapter tests use
local `Bun.serve` fixtures. `bun test`'s default per-test timeout is 5 s — the bash timeout test
passes `15000` explicitly. Add a test for every behavior change; add to the existing file first.

## 7. Benchmark

```bash
cd /home/pi/dirness

# dirness one-shot turn (needs DIRNESS_HOME + the provider secret env; see 3/4)
python3 bench/bench.py --name dirness-cli --runs 5 --warmup 1 \
  --jsonl bench/results/$(date +%F)-dirness-cli.jsonl --watch-dir "$DIRNESS_HOME" -- \
  ./dist/dirness run --new "Reply with exactly: OK"

# startup comparisons
python3 bench/bench.py --name dirness-version --runs 5 --warmup 1 -- ./dist/dirness --version
python3 bench/bench.py --name hermes-version --runs 5 --warmup 1 -- hermes --version
```

`bench.py` reports wall, peak RSS of the direct child (`os.wait4`), peak aggregate process-tree RSS
(sampled `/proc` every 50 ms), max processes, user+sys CPU, exit code and net bytes added under
`--watch-dir`. It runs untimed `--pre-cmd` / `--post-cmd` snippets if given. The current numbers and
the bare-Hermes baseline method are in `docs/measurements/2026-12-31-dirness-vs-hermes.md`; raw
rows in `bench/results/`. Do not benchmark while heavy jobs run, and compare only with the same
model/prompt/provider.

## 8. Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `provider profile "opencode-go" is not configured (add [providers.opencode-go] to config.toml)` | `agent.provider` names a missing `[providers.<name>]` table. Add it. |
| `missing secret "opencode_go" for provider "opencode-go"` | No `opencode_go` in `secrets.toml` and no `DIRNESS_SECRET_OPENCODE_GO` env. |
| `...: must be mode 0600 (found 0644)` | `chmod 600 ~/.dirness/secrets.toml`. |
| `...: HTTP 400: ... MissingSessionID` | Only opencode.ai hosts get `x-opencode-session`; check `base_url` hostname is exactly opencode.ai/`*.opencode.ai`. |
| `unknown key "agent.foo"` | Config is strict. Fix the typo or add the key to the loader first (`AGENTS.md`). |
| `"agent.timezone" is not a valid IANA time zone` | Use `""` for system zone or an IANA name like `Asia/Makassar`. |
| `database schema version N is newer than this binary supports` | Checkout/binary is older than the DB. Use a binary from the newer commit, or a new `DIRNESS_HOME` (never boot on a broken DB). |
| `secrets.toml: invalid secret name "..."` | Secret names must match `[A-Za-z0-9_.-]+` (no spaces, no quotes required inside the value). |
| `dirness run: missing prompt` / `--session needs a value` | Argument usage; `dirness run "<prompt>"`, `--session <id>`, `--new`. |
| `dirness chat: unknown option --x` | `chat` takes only `--session <id>` and `--yolo`; no positional arguments. |
| `/status` shows `session: (none)` | The binding was cleared (`/new`) or no message has been sent yet. Send a line to create the session. |
| `/compact` says `nothing to compact: nothing older to summarize` | Everything fits the keep window (`context.keep_recent_tokens`, clamped to 40% of the window) or the session has no entries. |
| Repeated compaction or odd budget | Check `context.max_context_ratio`; context window and output limit come from the provider's `/models` metadata for the active model (D56). The token scale is in-memory per session and resets to 1 on restart (`TokenScale`). |
| `review_provider_fallback` in logs | `review.provider` names a missing or broken profile; the review used the agent's provider instead. |
| `dirness serve: missing secret "telegram_bot" for telegram.token` | Enabled gateway secret is absent. On a TTY `dirness serve` asks for it; for systemd add it to `secrets.toml` (0600) or export `DIRNESS_SECRET_TELEGRAM_BOT` / `DIRNESS_SECRET_WEB`; non-TTY `serve` exits 2. |
| `dirness serve: --setup needs an interactive terminal` | `--setup` needs stdin and stdout TTYs; run it by hand over SSH, not under systemd. |
| Always-allow still prompts after an upgrade | Pre-D45 grants stored exact command/spec payloads and no longer match directory-scoped grants. Re-allow in the new build or clear old rows with `dirness grants revoke all`. |
| `/config` says `config file path is not available here` | Only interfaces that know `config.toml` support `/config` (TUI, line chat, and `serve`'s Telegram); a bare extension/test context without `configFile` refuses. |
| TUI looks garbled or keys echo | Use a real UTF-8 terminal with TTY stdin/stdout; piping or redirecting falls back to the line REPL. `TERM` must support ANSI escape sequences (default on Raspberry Pi OS). |
| `fail network provider <name> HTTP 401: authentication rejected` | `doctor --network` reached the provider but the key was rejected. Check the secret value. |
| `fail network telegram Unauthorized` | The Telegram bot token is invalid/revoked; copy a fresh token from BotFather. |
| `fail sqlite ... foreign_key_violations=1` | The database has an orphan row; restore from a copy or investigate before running `serve`. |
| Web `401 unauthorized` | The token panel needs the `web` secret value (not its name); the server checks the exact bearer string before every API route. |
| `dirness serve: not implemented yet` | Stale binary from before phase 9; rebuild and reinstall. |

## 9. Where things live (short map)

- `src/main.ts` → CLI dispatch (`runCli(argv, {env, out, err, raw, readLine})`; tests import this). Bare `dirness` and chat flags route to `cmdChat`.
- `src/cli/` → `run.ts` (`parseRunArgs`, `runOneShot`, approval prompt helpers), `chat.ts` (`runChat`, `cmdChat`), `chat-runtime.ts` (shared `ChatRuntime`), `tui.ts` (`TuiSession`, `runTui`), `tui-render.ts` (pure `renderTui`), `keys.ts` (`parseKeys`), `tui-edit.ts` (`applyEditKey`), `setup.ts` (`ensureServeSetup`), `serve.ts` (`parseServeArgs`, `cmdServe`), `update.ts` (`updateDirness`, `resolveReleaseBase`), `uninstall.ts` (`runUninstall`), `doctor.ts`, `skills.ts`, `memory.ts`, `sessions.ts`, `grants.ts`, `runtime.ts` (`secretValuesFor`, `reviewProviderFor`), `io.ts`.
- `src/config/` → `types.ts` (defaults), `load.ts` (strict validation), `secrets.ts`, `home.ts`, `toml.ts`, `toml-edit.ts` (`patchTomlRaw`), `edit.ts` (`EDITABLE_SETTINGS`, `setConfigValue`), `edit-types.ts`.
- `src/platform/` → fs, clock, log, timers, sqlite (+ `sqlite/migrations/001_init.sql`), spawn,
  stdio (`askLine`, `createLineReader`), terminal (`openRawTerminal`, `terminalSize`), random, hash, text, runtime.
- `src/loop/` → `request.ts` (system prompt, helper prompt, rendering, transcript text), `stream.ts` (event →
  message), `tokens.ts` (estimator, budget, `TokenScale`), `compact.ts` (`compactSession`,
  `prepareRequest`, trim/drop helpers), `helpers.ts` (`runHelpers` for `delegate`), `run-turn.ts`
  (`TurnRunner`, `reviewIfDue`), `events.ts`.
- `src/providers/` → `types.ts`, `openai.ts`, `anthropic.ts`, `sse.ts`, `retry.ts`, `errors.ts`,
  `affinity.ts`, `registry.ts`, `network.ts` (doctor reachability, `/models` listing for the TUI picker, Telegram `getMe`).
- `src/tools/` → `core.ts` (tool list), `read.ts`, `write.ts`, `edit.ts`, `bash.ts`,
  `memory.ts`, `skill-manage.ts`, `delegate.ts`, `schedule.ts`, `run-tool.ts`, `approvals.ts`,
  `validate.ts`, `registry.ts`, `spill.ts`, `paths.ts`, `read-tracker.ts`.
- `src/cron/` → `expr.ts` (5-field cron parse + timezone next-run), `store.ts` (job CRUD,
  validation), `scheduler.ts` (single timer, fire due jobs), `jobs.ts` (prompt/shell runners).
- `src/extensions/` → `api.ts` (`ExtApi`, hook/command types), `hooks.ts` (ordered dispatch,
  block/override), `loader.ts` (load `<extensions.dir>/<name>/index.{ts,js}`, collisions).
- `src/serve.ts` → `startServe` boot wiring (extensions, runner, service, router, scheduler,
  Telegram, ready line, stop). `src/cli/serve.ts` → `dirness serve` signal wait.
- `src/gateways/` → `commands.ts` (shared slash commands), `turn-service.ts` (single active turn,
  FIFO queue max 10), `router.ts` (approval/delivery routing), `telegram.ts` (long poll, chunking,
  typing, buttons, commands), `web.ts` (bearer auth, NDJSON stream, approvals, sessions, skills,
  memory, usage, delete session).
- `src/platform/http.ts` → `Bun.serve` wrapper + embedded `web/` text assets. `web/` →
  `index.html`, `app.js`, `style.css` (five views, no external resources).
- `src/skills/` → `store.ts` (SKILL.md parse/validate/atomic writes, `renderSkillsBlock`),
  `deltas.ts` (per-session delta notes), `usage.ts` (usage events + batched apply),
  `review.ts` (combined post-turn review).
- `src/memory/` → `files.ts` (`MemoryStore`, snapshot cache, `renderMemoryContext`), `search.ts`
  (FTS5 query + snippet hits).
- `src/gateways/commands.ts` → built-in slash commands shared by interfaces.
- `src/sessions/` → `store.ts` (entries, bindings, projection, delete, `listSessions`,
  `setSessionTitle`), `usage.ts`.
- `tests/` → `harness.ts`, `fake-provider.ts`, per-module tests (`compact`, `skills`, `memory`,
  `chat`, `tui`, `setup`, `config-edit`, `loop`, `tools`, `sessions`, `sqlite`, `config`,
  `secrets`, `cli`, `run-cli`, `provider-http`, `cron`, `extensions`, `delegate`, `telegram`,
  `web`, `doctor`, `install`, `update`, `uninstall`, `models`);
  `bench/bench.py` + `bench/measure-pi.py` for measurement; `scripts/pi-verify.sh` for the Pi
  definition-of-done checks; `docs/INSTALL.md` for deployment.

Full rules for changing code are in `AGENTS.md`; the behavior contract is `docs/SPEC.md`; the build
order is `docs/PLAN.md`.
