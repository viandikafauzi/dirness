# dirness

Dika's personal agent harness for a Raspberry Pi 4B. One process, eight core tools, self-writing skills and memory, scheduled work, a small extension API, and two gateways: Telegram and web. The name means "dika's harness".

**Status:** Phases 0–11 code done — context compaction, skills, memory + FTS5 search, combined review, the `dirness chat` REPL with slash commands, session manager, grants, and session titles, the `delegate` tool with in-process helpers, `schedule` with a single next-due scheduler (prompt and shell jobs), the in-process extension API (tools, commands, hooks, provider kinds), the Telegram gateway, the always-on `dirness serve` process (turn queue, scheduler, graceful shutdown), the web gateway + five-view static app (chat streaming, approvals, sessions, skills, memory, usage), and phase 11 (`doctor --network` plus full read-only doctor checks, `docs/INSTALL.md`, systemd unit, `scripts/pi-verify.sh`, `bench/measure-pi.py`). Only the Pi hardware measurements remain: run `bench/measure-pi.py` on the Pi to replace the pending `docs/measurements/2026-12-31-pi-serve.md`.

## What dirness is

- A Pi-style minimal agent loop. Core tools: `read`, `write`, `edit`, `bash`, `skill_manage`, `memory`, `delegate`, `schedule`.
- Hermes-style skills: markdown in `~/.dirness/skills/`, advertised by name and a 60-character description, loaded on demand, created in-turn or by the post-turn review.
- Hermes-style memory: `MEMORY.md` and `USER.md` markdown files injected into every request, edited through the `memory` tool, plus FTS5 search over past sessions.
- Subagents: a `delegate` tool that runs up to two in-process helpers with isolated context and returns their results.
- Scheduled work: a `schedule` tool with a single next-due timer. Prompt jobs run as normal turns, shell jobs run as commands, output posts back to the chat.
- Extensions: Pi-style in-process TypeScript modules in `~/.dirness/extensions/` that register tools, commands, hooks, and providers.
- One SQLite database for sessions, FTS5 search index, bindings, cron jobs, approvals, grants, usage, skill usage. Markdown files stay on disk for skills and memory; large tool output spills to files.
- Providers: config profiles over OpenAI-compatible and Anthropic wire formats, raw `fetch`, no SDKs. Extensions may register more.

## Pinned scope and open questions

Pinned by Dika: Raspberry Pi 4B (aarch64) only, personal single user, Telegram and web gateways only, a tool surface as minimal as Pi's, a skill system that creates skills on the fly. Decided after asking: Hermes-full memory (MEMORY.md + USER.md + session search), one `memory` tool, combined skill and memory review, `delegate` subagents, minimal cron with `schedule`, a Pi-style TS extension API, one SQLite database, a richer web app, CLI as dev/ops only, MCP excluded.

Nothing else is ruled out silently. Every open question and every decided default is in `docs/DECISIONS.md`. Read `docs/SPEC.md` § 4 for the pinned list.

## Read the docs in this order

1. `docs/SPEC.md` — what dirness does and the rules it obeys.
2. `docs/ARCHITECTURE.md` — modules, data shapes, loop, storage schema, extensions, deployment.
3. `docs/DECISIONS.md` — every decision with rejected alternatives. Append-only.
4. `docs/PLAN.md` — build order with acceptance checks per phase.
5. `docs/PRIOR-ART.md` — what was taken from Pi and Hermes, with source pointers.

`AGENTS.md` holds the working rules for an agent in this repo. `docs/OPERATIONS.md` is the
step-by-step runbook. Contributor and agent rules also live in `docs/SPEC.md` § 19.

## How to do things (agent-first)

Exact commands to run; more in `AGENTS.md` and `docs/OPERATIONS.md`. Bun lives at `~/.bun/bin/bun`;
export it in every new shell.

```bash
export PATH="$HOME/.bun/bin:$PATH"

# check: typecheck + tests (113 pass at phase 11)
bun run check

# build the one arm64 binary (runs on the Pi; check with file dist/dirness)
bun run build
# on an x86 dev box, make a throwaway host binary for smoke tests (never shipped)
bun build --compile src/main.ts --outfile dist/dirness-host
./dist/dirness-host --version

# doctor (validates config, secrets presence, dirs, SQLite; --network checks provider + Telegram)
./dist/dirness doctor
./dist/dirness doctor --network

# bootstrap a runtime home, then edit config.toml and secrets.toml (mode 0600)
mkdir -p ~/.dirness && chmod 700 ~/.dirness
cp config.example.toml ~/.dirness/config.toml
DIRNESS_HOME=~/.dirness ./dist/dirness doctor

# run one turn on cli:default (add --new or --session <id>)
./dist/dirness run --new "Reply with exactly: OK"

# interactive CLI: turns and slash commands (/help, /status, /title, /new, /compact, /learn, /exit)
./dist/dirness chat

# sessions, grants, skills, memory
./dist/dirness sessions list
./dist/dirness grants list
./dist/dirness skills list
./dist/dirness memory show

# benchmark a command: wall, RSS, tree RSS, CPU, disk delta
python3 bench/bench.py --name dirness-cli --runs 5 --warmup 1 -- \
  ./dist/dirness run --new "Reply with exactly: OK"
```

Current surface (phases 0–11): config + secrets, `doctor` (full checks + `--network`), SQLite +
sessions, the turn loop with token budget, compaction and tool-output spill, all eight core tools
`read` / `write` / `edit` / `bash` / `memory` / `skill_manage` / `delegate` / `schedule` with
approval gate and grants, OpenAI-compatible and Anthropic streaming providers with retry, the
skills store with prompt index and delta notes, `MEMORY.md` / `USER.md` snapshots, FTS5 search,
the combined post-turn review, in-process delegate helpers, cron jobs with a single-timer
scheduler, the extension API (tools, commands, hooks, provider kinds), the Telegram gateway, the
web gateway with an embedded five-view static app (Chat, Sessions, Skills, Memory, Usage), and the
always-on `dirness serve` process (single turn queue, scheduler, signal shutdown), plus the CLI:
`chat` (slash commands, session titles), `sessions list|delete|rename`, `grants list|revoke`,
`skills list|show`, `memory show`. Install on the Pi with `docs/INSTALL.md`; Pi measurements are
pending in `docs/measurements/2026-12-31-pi-serve.md` (run `bench/measure-pi.py` on the Pi).

Minimum provider config for a real turn (opencode-go example; the key value goes in
`secrets.toml` as `opencode_go` or `DIRNESS_SECRET_OPENCODE_GO`, never in `config.toml`):

```toml
[agent]
provider = "opencode-go"
model = "deepseek-v4.1-flash"
context_window = 128000
max_output_tokens = 256

[providers.opencode-go]
kind = "openai"
base_url = "https://opencode.ai/zen/go/v1"
api_key = "opencode_go"          # secret NAME, not the value

[telegram]
enabled = false                  # gateways are built in phases 9–10
[web]
enabled = false
```

## Other files

- `config.example.toml` — the full config shape with defaults.
- `deploy/dirness.service` — systemd unit for the Pi.
- `LICENSE` — MIT.
- `THIRD_PARTY_NOTICES.md` — prior art and license notices.
- `AGENTS.md` — rules for an agent building/changing dirness.
- `docs/OPERATIONS.md` — the agent runbook (bootstrap, run, test, benchmark, troubleshoot).
- `bench/bench.py` — wall/RSS/CPU/disk benchmark runner; raw rows in `bench/results/`.
- `docs/measurements/2026-12-31-dirness-vs-hermes.md` — first benchmark vs barebone Hermes.

## Runtime home

Everything lives in `~/.dirness/` (override with `DIRNESS_HOME`):

```
config.toml
secrets.toml          # 0600, values only
dirness.db            # SQLite: sessions, FTS5 search index, bindings, cron,
                      # approvals, grants, usage, skill usage
skills/               # <name>/SKILL.md; hand-editable markdown
memory/               # MEMORY.md, USER.md; hand-editable markdown
extensions/           # <name>/index.ts; in-process TS extensions
tool-output/          # large tool results and job logs, by session
workspace/            # bash cwd, root of the file tools
```

## License

MIT. See `LICENSE` and `THIRD_PARTY_NOTICES.md`. Pi and Hermes Agent are MIT and attributed there; Nouride informed the design only (FSL-1.1-ALv2, no code used).
