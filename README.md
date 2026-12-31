# dirness

Dika's personal agent harness for a Raspberry Pi 4B. One process, eight core tools, self-writing skills and memory, scheduled work, a small extension API, and two gateways: Telegram and web. The name means "dika's harness".

**Status:** Phase 2 done — real OpenAI-compatible and Anthropic providers, streaming, retry, usage rows. Next session starts at `docs/PLAN.md` Phase 3.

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

Contributor and agent rules are in `docs/SPEC.md` § 19.

## Other files

- `config.example.toml` — the full config shape with defaults.
- `deploy/dirness.service` — systemd unit for the Pi.
- `LICENSE` — MIT.
- `THIRD_PARTY_NOTICES.md` — prior art and license notices.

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
