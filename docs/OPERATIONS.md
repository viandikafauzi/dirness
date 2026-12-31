# dirness operations runbook

Written for an agent operating dirness on the Pi. Run commands literally; where output matters it
is stated. Repo root: `/home/pi/dirness`. Runtime home: `~/.dirness` (override `DIRNESS_HOME`).

## What exists right now (phases 0–2)

- `dirness doctor`, `dirness run`, `dirness --version`, `dirness --help`
- Config + secrets loading, SQLite (all v1 tables), sessions/entries/FTS, the turn loop,
  `read` / `write` / `edit` / `bash` with approval gate + grants, OpenAI-compatible and Anthropic
  streaming providers with pre-delta retry, per-call usage rows.
- Not built yet: `serve`, `chat`, `skills`, `sessions`, `grants`, `memory`, `skill_manage`,
  `delegate`, `schedule`, extensions, Telegram, web. Those commands exit 1 with "not implemented
  yet". Do not document them as available.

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
bun run check          # tsc --noEmit + bun test  -> "48 pass, 0 fail" at phase 2
bun run build          # -> dist/dirness (bun-linux-arm64, ~138 MB)
./dist/dirness --version
```

`dist/` and `node_modules/` are gitignored. If `bun run build` was not run since a code change,
run it before any manual test of `./dist/dirness`.

## 3. Bootstrap a runtime home

```bash
mkdir -p ~/.dirness && chmod 700 ~/.dirness
cp /home/pi/dirness/config.example.toml ~/.dirness/config.toml
chmod 600 ~/.dirness/config.toml
```

Minimum config for a real turn on opencode-go (edit `~/.dirness/config.toml` to this shape; keep
the rest of the example file if you prefer, but disable the unbuilt gateways):

```toml
[agent]
provider = "opencode-go"
model = "deepseek-v4.1-flash"
context_window = 128000
max_output_tokens = 256

[providers.opencode-go]
kind = "openai"
base_url = "https://opencode.ai/zen/go/v1"
api_key = "opencode_go"          # secret NAME, never the value

[telegram]
enabled = false                  # gateways land in phases 9-10
[web]
enabled = false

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
```

Expected with the config above: `ok` lines for `version`, `arch`, `bun`, `config`, `secrets`,
`secret opencode_go present (providers.opencode-go.api_key)`, `dir *`, `sqlite ...`, then
`doctor ok`; exit code 0. `doctor` creates nothing: missing directories are `warn dir ... missing
(dirness serve creates it)`; missing referenced gateway/provider secrets are `fail secret <name>
missing (...)` and exit code 1. Exit 2 is reserved for `run` config/secret errors in
`cli/run.ts`; unknown `doctor` checks are `fail`.

## 5. Run one turn

```bash
DIRNESS_HOME=~/.dirness ./dist/dirness run --new "Reply with exactly: OK"
```

- stdout: the final assistant text (`OK`). stderr: approval prompts and errors. Exit 0 on
  `end_turn`/`tool_calls` finish, 1 on provider error/abort, 2 on bad argv/config/secret.
- `run` creates the home directories and opens/creates `dirness.db` (migrations run at open).
- Session binding is `cli:<session>`; default session is `default`. `--session work` uses
  `cli:work`; `--new` deletes that binding so the next turn starts a fresh session.
- A bash tool call needs approval: the prompt shows the full command on stderr and reads one line
  from stdin — `y` (once), `a` (always → exact-command grant stored in `grants`), anything else
  denies. Deny is returned to the model as an error tool result and the loop continues.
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
| `dirness serve: not implemented yet` | Expected until phases 9–10. Use `doctor` + `run` now. |

## 9. Where things live (short map)

- `src/main.ts` → CLI dispatch (`runCli(argv, {env, out, err})`; tests import this).
- `src/cli/doctor.ts`, `src/cli/run.ts` (`parseRunArgs`, `runOneShot`, `cliAsk`).
- `src/config/` → `types.ts` (defaults), `load.ts` (strict validation), `secrets.ts`, `home.ts`, `toml.ts`.
- `src/platform/` → fs, clock, log, timers, sqlite (+ `sqlite/migrations/001_init.sql`), spawn,
  stdio, random, hash, text, runtime, `runtime.ts`.
- `src/loop/` → `request.ts` (system prompt, rendering), `stream.ts` (event → message), `run-turn.ts`
  (`TurnRunner`), `events.ts`.
- `src/providers/` → `types.ts`, `openai.ts`, `anthropic.ts`, `sse.ts`, `retry.ts`, `errors.ts`,
  `affinity.ts`, `registry.ts`.
- `src/tools/` → `core.ts` (tool list), `read.ts`, `write.ts`, `edit.ts`, `bash.ts`, `run-tool.ts`,
  `approvals.ts`, `validate.ts`, `registry.ts`, `spill.ts`, `paths.ts`, `read-tracker.ts`.
- `src/sessions/` → `store.ts` (entries, bindings, projection, delete), `usage.ts`.
- `tests/` → `harness.ts`, `fake-provider.ts`, per-module tests; `bench/bench.py` for measurement.

Full rules for changing code are in `AGENTS.md`; the behavior contract is `docs/SPEC.md`; the build
order is `docs/PLAN.md`.
