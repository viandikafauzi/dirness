# dirness

A personal AI agent for a Raspberry Pi 4B. One compiled binary, one SQLite file, and two ways to talk to it: a Telegram bot and a local web app.

The agent runs an OpenAI-compatible or Anthropic-compatible model with eight tools, session history with full-text search, markdown memory, skills it writes itself, in-process helpers, and scheduled work. Extensions are TypeScript modules loaded into the same process.

## Install

On a Raspberry Pi 4B with 64-bit Raspberry Pi OS:

```bash
curl -fsSL https://raw.githubusercontent.com/viandikafauzi/dirness/main/install.sh | sh
```

The installer downloads the latest arm64 release, verifies its SHA-256, installs `~/.local/bin/dirness`, and creates `~/.dirness/config.toml` and `~/.dirness/secrets.toml` (mode 0600). Existing config, secrets, and data are never overwritten. Rerun the same command to upgrade.

Then edit `~/.dirness/config.toml` to choose your provider and model, and put the secret values in `~/.dirness/secrets.toml`. Check the install and run a turn:

```bash
dirness doctor --network
dirness run --new "Reply with exactly: OK"
```

The full walkthrough, including Telegram, the web app, and the systemd unit, is in [docs/INSTALL.md](docs/INSTALL.md).

## What it does

- Chat through a Telegram bot or the built-in web app, with approval buttons for tool calls.
- Eight tools: `read`, `write`, `edit`, `bash`, `memory`, `skill_manage`, `delegate`, and `schedule`.
- Memory in two markdown files, `MEMORY.md` and `USER.md`, injected into every request, plus FTS5 search over past sessions.
- Skills stored as markdown files in `~/.dirness/skills/`, written and updated by the agent after long turns.
- In-process helpers through `delegate`, up to two at a time with isolated context.
- Scheduled prompt jobs and shell jobs through `schedule`, delivered to your chat.
- Extensions in `~/.dirness/extensions/` that add tools, commands, hooks, or providers.
- OpenAI-compatible and Anthropic-compatible providers over plain `fetch`, configured as tables in `config.toml`.

## Requirements

- Raspberry Pi 4B with 64-bit Raspberry Pi OS (Linux arm64), systemd.
- An API key for a provider.
- A Telegram bot token for the Telegram gateway, or a bearer token for the web app.

No Bun or Node install is needed on the Pi. Releases are arm64 only. Development runs the source with Bun on any Linux machine.

## Documents

| Document | Contents |
| --- | --- |
| [docs/INSTALL.md](docs/INSTALL.md) | Install, configure, run as a service, update, troubleshoot |
| [docs/OPERATIONS.md](docs/OPERATIONS.md) | Command runbook |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Modules, data shapes, loop, storage schema |
| [docs/SPEC.md](docs/SPEC.md) | Behavior contract |
| [docs/DECISIONS.md](docs/DECISIONS.md) | Decisions and rejected alternatives |
| [docs/PRIOR-ART.md](docs/PRIOR-ART.md) | What came from Pi and Hermes |
| [AGENTS.md](AGENTS.md) | Rules for an agent working in this repo |

## Development

```bash
export PATH="$HOME/.bun/bin:$PATH"
bun run check     # tsc --noEmit and bun test
bun run build     # dist/dirness (bun-linux-arm64)
```

To install from a git checkout on the Pi, run `sh install.sh --from-source`. Releases are cut from `v*` tags by [.github/workflows/release.yml](.github/workflows/release.yml).

## License

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md). Pi and Hermes Agent are MIT and attributed there.
