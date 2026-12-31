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
context_window = 128000
max_output_tokens = 4096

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
token = "web"
```

Every key not shown takes its default. `config.example.toml` lists every key with a comment.

- `api_key`, `telegram.token`, and `web.token` hold secret names, never secret values.
- Set `allow_users` to your numeric Telegram user id. Message @userinfobot to see your id. An empty list accepts nobody.
- Set `[telegram] enabled = false` if you do not want the Telegram gateway, and `[web] enabled = false` to turn off the web app.
- Remove any `[providers.<name>]` table you do not use, or the doctor check for that provider's secret fails. `config.example.toml` ships with two provider tables.
- For opencode-go on `opencode.ai` hosts, the required session affinity header is added automatically.

## 3. Add secrets

Edit `~/.dirness/secrets.toml`. The installer created it with mode 0600. Put one line per secret name:

```toml
opencode_go = "your provider key"
telegram_bot = "123456789:AA..."   # from @BotFather
web = "a long random token"
```

Generate the web token with `openssl rand -hex 32`. The browser sends that value as its bearer token; the token field in `config.toml` stays `"web"`.

Secret values never belong in `config.toml`, and the loader rejects them there. Environment variables win over the file: `DIRNESS_SECRET_OPENCODE_GO`, `DIRNESS_SECRET_TELEGRAM_BOT`, and `DIRNESS_SECRET_WEB` override the same names.

## 4. Verify the install

```bash
dirness doctor --network
```

Expect every line to start with `ok` and the last line to be `doctor ok`. `doctor` is read-only. `--network` calls the provider's `/models` endpoint and Telegram's `getMe` when Telegram is enabled. It never prints secret values.

Run one turn:

```bash
dirness run --new "Reply with exactly: OK"
```

Expect `OK` on stdout. For an interactive terminal session:

```bash
dirness chat
```

## 5. Open the web app

The web server binds `127.0.0.1:8787` by default. From your laptop, forward the port:

```bash
ssh -L 8787:127.0.0.1:8787 pi@<pi-host>
```

Open `http://127.0.0.1:8787` and paste the `web` secret value into the token panel. The app has five views: Chat, Sessions, Skills, Memory, and Usage.

## 6. Connect Telegram

Start the process in the foreground to test both gateways:

```bash
dirness serve
```

Expect one ready line:

```
dirness 0.1.0 ready port=8787 telegram=on web=on skills=0 extensions=0 jobs=0
```

Message your bot from the allowlisted account. Slash commands: `/status`, `/new`, `/compact`, `/stop`, `/skills`, `/learn`, `/help`. Tool approvals arrive as buttons labelled Allow once, Always allow, and Deny. Press Ctrl+C to stop the foreground process.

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

Look for the ready line in the journal. The unit restarts on failure and stops the scheduler, both gateways, and the active turn on SIGTERM.

## 8. Update

Rerun the install one-liner, then restart the service:

```bash
curl -fsSL https://raw.githubusercontent.com/viandikafauzi/dirness/main/install.sh | sh
sudo systemctl restart dirness
```

Database migrations are forward-only and run when the binary opens the database. Do not downgrade the binary after a newer one has migrated the database.

## 9. Installer options

Install a specific release tag:

```bash
curl -fsSL https://raw.githubusercontent.com/viandikafauzi/dirness/main/install.sh | sh -s -- --version v0.1.0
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
git tag v0.1.0
git push origin v0.1.0
```

GitHub Actions checks that the tag matches the package version, runs `bun run check`, builds the arm64 binary, writes the SHA-256 file, and creates the GitHub Release with `dirness-linux-arm64`, `dirness-linux-arm64.sha256`, and `config.example.toml`.

## 11. Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `fail secret <name> missing (...)` | Add the secret value to `~/.dirness/secrets.toml` or export `DIRNESS_SECRET_<NAME>`. |
| `must be mode 0600` | Run `chmod 600 ~/.dirness/secrets.toml`. |
| `HTTP 401: authentication rejected` from `doctor --network` | The provider is reachable and rejected the key. Check the secret value. |
| `network telegram Unauthorized` | The bot token is invalid or revoked. Copy a fresh token from @BotFather. |
| Web returns 401 | Paste the `web` secret value into the token panel, not the secret name. |
| `unknown key "agent.foo"` | Config is strict. Fix the typo. |
| installer: `the downloaded binary does not run on this machine` | Use 64-bit Raspberry Pi OS on aarch64. Check `uname -m`. |
| installer: `no x86 or other build is released` | dirness publishes the Linux arm64 binary only. |
| `database schema version N is newer than this binary supports` | The binary is older than the database. Use the newer binary or a fresh `DIRNESS_HOME`. |
| `/compact` says nothing to compact | History already fits the keep window. |

`docs/OPERATIONS.md` section 8 has the rest.
