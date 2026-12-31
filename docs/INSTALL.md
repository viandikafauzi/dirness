# Install dirness on a Raspberry Pi 4B

This tutorial takes a Raspberry Pi 4B from a fresh 64-bit Raspberry Pi OS install to a running dirness with Telegram and the web app.

You need:

- A Raspberry Pi 4B with 64-bit Raspberry Pi OS (aarch64) and SSH access.
- An API key for an OpenAI-compatible or Anthropic-compatible provider. The examples use opencode-go.
- For Telegram, a bot token from @BotFather and your numeric Telegram user id.

## 1. Install the binary

Run this on the Pi:

```bash
curl -fsSL https://raw.githubusercontent.com/viandikafauzi/dirness/main/install.sh | sh
```

The script downloads the latest arm64 release, verifies its SHA-256, runs it once to check that it executes, and replaces `~/.local/bin/dirness` in one rename. Then it creates `~/.dirness/` (mode 0700) and, only when they do not exist, `config.toml` from the release's `config.example.toml` and an empty `secrets.toml` (mode 0600). Rerunning the command upgrades the binary and leaves your config, secrets, and data alone.

The script ends with a doctor report. On a fresh install, doctor fails until you add a provider and secrets. That is expected.

If `~/.local/bin` is not on your PATH, the script prints the export line to add to `~/.profile`:

```bash
export PATH="$HOME/.local/bin:$PATH"
```

## 2. Configure a provider and model

Edit `~/.dirness/config.toml`. This is a complete minimal configuration:

```toml
[agent]
provider = "opencode-go"
model = "deepseek-v4.1-flash"
thinking = "off"          # off | low | medium | high (optional; off omits reasoning fields)

[providers.opencode-go]
kind = "openai"
base_url = "https://opencode.ai/zen/go/v1"
api_key = "opencode_go"

[telegram]
enabled = true
token = "telegram_bot"
allow_users = [123456789]

[web]
enabled = true
```

Every key not shown takes its default. `config.example.toml` lists every key with a comment.

- `api_key` and `telegram.token` hold secret names, never secret values. The web app has no token or login (D57); access control comes from your network (Tailscale or loopback).
- Set `allow_users` to your numeric Telegram user id. Message @userinfobot to see your id. An empty list accepts nobody.
- Set `[telegram] enabled = false` if you do not want the Telegram gateway, and `[web] enabled = false` to turn off the web app.
- `[web] bind` defaults to `127.0.0.1`; set it to `0.0.0.0` or your Tailscale IP to reach the web app from your tailnet (section 5).
- Remove any `[providers.<name>]` table you do not use, or the doctor check for that provider's secret fails. `config.example.toml` ships with two provider tables.
- For opencode-go on `opencode.ai` hosts, the required session affinity header is added automatically.

## 3. Add secrets

You can fill `secrets.toml` by hand or let `dirness serve` ask for missing values interactively (section 6). For the manual path, edit `~/.dirness/secrets.toml`. The installer created it with mode 0600. Put one line per secret name:

```toml
opencode_go = "your provider key"
telegram_bot = "123456789:AA..."   # from @BotFather
```

No web token is needed; the web API is open to whoever can reach the port (D57).

Secret values never belong in `config.toml`, and the loader rejects them there. Environment variables win over the file: `DIRNESS_SECRET_OPENCODE_GO` and `DIRNESS_SECRET_TELEGRAM_BOT` override the same names.

## 4. Verify the install

```bash
dirness doctor --network
```

Expect every line to start with `ok` and the last line to be `doctor ok`. `doctor` is read-only. `--network` calls the provider's `/models` endpoint and Telegram's `getMe` when Telegram is enabled. It never prints secret values.

Run one turn:

```bash
dirness run --new "Reply with exactly: OK"
```

Expect `OK` on stdout. For an interactive terminal session, run bare `dirness` (or `dirness chat`):

```bash
dirness
```

On a terminal this opens the TUI: the header shows the model, model-derived context usage (`ctx used/window` and the auto-compaction threshold from the provider's `/models` metadata), thinking level, workspace directory, and session; type in the input box and press Enter. After a reply the footer shows token counts, tokens per second, and cache hit rate. `/model` (no arguments) queries the active provider's `/models` endpoint and opens a picker (↑/↓, Enter saves; selecting a model applies its provider-reported context window and output limit); `/config` opens live settings (model, thinking, bash approval) and saves changes to `config.toml`; `/help` lists commands; `/exit` leaves. `--yolo` skips all approval prompts. Piping stdin or stdout (scripts, tests) falls back to the plain line REPL. Context window and max output tokens are not config: dirness reads them from the provider listing and errors if a model has no limits.

## 5. Open the web app

There is no web login or token (D57). The server binds `127.0.0.1:8787` by default, so plain loopback access needs an SSH tunnel:

```bash
ssh -L 8787:127.0.0.1:8787 pi@<pi-host>
```

Open `http://127.0.0.1:8787`. The app has five views: Chat, Sessions, Skills, Memory, and Usage.

### Over Tailscale

1. Make sure the Pi and your phone/laptop are on the same tailnet (`tailscale status`), and get the Pi's tailnet address with `tailscale ip -4` (usually `100.x.y.z`).
2. In `~/.dirness/config.toml`, set `[web] bind = "0.0.0.0"` to listen on all interfaces (including the Tailscale one), or `bind = "<pi-tailscale-ip>"` to listen only on the tailnet interface.
3. Restart `dirness serve` (or the systemd unit).
4. Open `http://<pi-tailscale-ip>:8787` from any tailnet device. There is no token prompt.

Alternatively leave `bind = "127.0.0.1"` and run Tailscale Serve on the Pi to proxy `127.0.0.1:8787` onto your tailnet (`tailscale serve status` shows the resulting URL). The app itself trusts the network; do not expose the port publicly.

## 6. Connect Telegram

Run the process in the foreground on a TTY. Before booting, `dirness serve` asks only for what is still missing and writes it to `config.toml` / `secrets.toml`:

- a missing provider API key (saved under the provider's `api_key` secret name);
- a missing Telegram bot token from @BotFather (checked with `getMe`; press Enter to skip and disable Telegram);
- a missing `telegram.allow_users`: send a private message to the bot, then press Enter (or type your numeric user id). The user id is saved to `config.toml`.

If everything is already configured, it asks nothing and goes straight to the ready line:

```bash
dirness serve
```

To re-run the Telegram prompts later (including re-enabling a disabled Telegram), use `dirness serve --setup`. Expect one ready line:

```
dirness 0.1.1 ready port=8787 telegram=on web=on skills=0 extensions=0 jobs=0
```

Message your bot from the allowlisted account. Slash commands: `/status`, `/new`, `/compact`, `/model`, `/thinking`, `/reasoning`, `/stop`, `/skills`, `/learn`, `/config`, `/yolo`, `/restart`, `/help`. `/model` with no argument queries the active provider's `/models` endpoint and sends an inline keyboard picker (`✓` marks the current model); `/model <name>` sets it directly. `/yolo` toggles approval bypass live (off by default; not persisted). Tool approvals arrive as buttons labelled Allow once, Always allow, and Deny, with the workspace directory shown. "Always allow" allows that tool in that workspace directory from then on, and a different workspace directory asks again. After you choose (or after a timeout/stop), the approval message is edited in place to show the outcome and the buttons are removed. Press Ctrl+C to stop the foreground process. `/restart` restarts the dirness service remotely (not the machine): under systemd it exits and the unit restarts it; in a manual run it launches a fresh copy of the binary.

## 7. Run dirness as a service

Install the systemd unit:

```bash
curl -fsSL https://raw.githubusercontent.com/viandikafauzi/dirness/main/deploy/dirness.service \
  | sed -e "s|/home/pi|$HOME|g" -e "s|^User=pi\$|User=$(id -un)|" \
  | sudo tee /etc/systemd/system/dirness.service >/dev/null
sudo systemctl daemon-reload
sudo systemctl enable --now dirness
journalctl -u dirness -f
```

Edit the unit first if you changed `DIRNESS_HOME` or installed the binary somewhere other than `~/.local/bin`.

The service runs without a TTY, so `dirness serve` does not prompt there: run `dirness serve` once interactively (or fill `config.toml` and `secrets.toml` by hand) before enabling the unit, or the service exits 2 naming the missing secret.

Look for the ready line in the journal. The unit restarts on failure and stops the scheduler, both gateways, and the active turn on SIGTERM.

## 8. Update and uninstall

Update the installed binary in place:

```bash
dirness update
sudo systemctl restart dirness
```

`dirness update` downloads the latest Linux arm64 release, verifies its SHA-256, checks that the new binary runs, and replaces the installed executable atomically. Pin a tag with `dirness update --version v0.1.1`. It refuses to run on non-arm64 hosts and when invoked through `bun` from a source checkout. Config, secrets, and data are never touched. You can still rerun the install one-liner instead:

```bash
curl -fsSL https://raw.githubusercontent.com/viandikafauzi/dirness/main/install.sh | sh
sudo systemctl restart dirness
```

Database migrations are forward-only and run when the binary opens the database. Do not downgrade the binary after a newer one has migrated the database.

To uninstall:

```bash
dirness uninstall              # asks to confirm; removes the binary and ~/.dirness
dirness uninstall --keep-data  # remove only the binary
```

In scripts (non-interactive) pass `--yes`. Uninstall removes `~/.dirness` including config, secrets, sessions, skills, and memory, so back it up first if needed. If you ran dirness as a service, also stop it and remove the unit:

```bash
sudo systemctl disable --now dirness
sudo rm /etc/systemd/system/dirness.service
sudo systemctl daemon-reload
```

## 9. Installer options

Install a specific release tag:

```bash
curl -fsSL https://raw.githubusercontent.com/viandikafauzi/dirness/main/install.sh | sh -s -- --version v0.1.1
```

| Option | Effect |
| --- | --- |
| `--version <tag>` | Install a specific release tag |
| `--from-source` | Clone the repo and build with Bun instead of downloading |
| `--install-dir <dir>` | Binary directory, default `~/.local/bin` |
| `-h`, `--help` | Show usage |

The installer also reads `DIRNESS_HOME` (default `~/.dirness`), `DIRNESS_INSTALL_DIR` (default `~/.local/bin`), `DIRNESS_RELEASE_BASE` (download mirror), `DIRNESS_SOURCE_REF` (git ref for `--from-source`, default `main`), and `DIRNESS_REPO_URL` (git URL for `--from-source`).

The installer refuses x86 and other architectures on purpose. dirness publishes the Linux arm64 binary only.

## 10. Build and test from source

For development on any Linux machine:

```bash
git clone https://github.com/viandikafauzi/dirness.git
cd dirness
export PATH="$HOME/.bun/bin:$PATH"
bun run check     # tsc --noEmit and bun test
bun run build     # dist/dirness (bun-linux-arm64)
```

`bun run build` cross-compiles the arm64 binary on x86. The arm64 binary cannot run on x86, so for a compiled smoke test build a throwaway host binary:

```bash
bun build --compile src/main.ts --outfile dist/dirness-host
./dist/dirness-host --version
```

The host binary is for smoke tests only and is never released. To install from a checkout on the Pi, run `sh install.sh --from-source`.

To publish a release, push a tag that matches `package.json`:

```bash
git tag v0.1.1
git push origin v0.1.1
```

GitHub Actions checks that the tag matches the package version, runs `bun run check`, builds the arm64 binary, writes the SHA-256 file, and creates the GitHub Release with `dirness-linux-arm64`, `dirness-linux-arm64.sha256`, and `config.example.toml`.

## 11. Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `fail secret <name> missing (...)` | Add the secret value to `~/.dirness/secrets.toml`, export `DIRNESS_SECRET_<NAME>`, or run `dirness serve` on a TTY and answer the prompt. |
| `must be mode 0600` | Run `chmod 600 ~/.dirness/secrets.toml`. |
| `dirness serve: missing secret "telegram_bot" ...` under systemd | The service has no TTY to prompt. Run `dirness serve --setup` interactively, or add the secret by hand, then restart the unit. |
| Always-allow still prompts after upgrading | Old exact-command grants do not match directory-scoped grants; run `dirness grants revoke all` and allow again in the new build. |
| `HTTP 401: authentication rejected` from `doctor --network` | The provider is reachable and rejected the key. Check the secret value. |
| `network telegram Unauthorized` | The bot token is invalid or revoked. Copy a fresh token from @BotFather. |
| Web unreachable from a Tailscale device | Set `[web] bind` to `0.0.0.0` or the Pi's `tailscale ip -4` address, restart `dirness serve`, and open `http://<tailscale-ip>:8787`. With loopback bind, use `tailscale serve` or an SSH tunnel. |
| `unknown key "agent.foo"` | Config is strict. Fix the typo. |
| installer: `the downloaded binary does not run on this machine` | Use 64-bit Raspberry Pi OS on aarch64. Check `uname -m`. |
| installer: `no x86 or other build is released` | dirness publishes the Linux arm64 binary only. |
| `database schema version N is newer than this binary supports` | The binary is older than the database. Use the newer binary or a fresh `DIRNESS_HOME`. |
| `/compact` says nothing to compact | History already fits the keep window. |

`docs/OPERATIONS.md` section 8 has the rest.
