# Install dirness on a Raspberry Pi 4B

Target: Raspberry Pi 4B, 64-bit Raspberry Pi OS / Debian 12 (aarch64), systemd. Production runs a
single compiled binary; Bun is only needed to build and test. Build on the Pi itself or an arm64
host; an x86 dev box can typecheck/test but cannot run the arm64 binary.

## 1. Build and verify

On the machine that builds the binary:

```bash
cd dirness
export PATH="$HOME/.bun/bin:$PATH"
bun run check     # tsc --noEmit + bun test (113 pass at phase 11)
bun run build     # -> dist/dirness (bun-linux-arm64)
file dist/dirness
```

Copy the binary to the Pi (from the build host):

```bash
scp dist/dirness pi@<pi-host>:~/.local/bin/dirness
ssh pi@<pi-host> 'chmod 755 ~/.local/bin/dirness'
```

If you build on the Pi itself, `bun run build` writes `dist/dirness` and you can copy it to
`~/.local/bin/dirness`. On an x86 dev box `bun build --compile src/main.ts --outfile dist/dirness-host`
makes a throwaway host binary for smoke tests; never ship it.

## 2. Runtime home, config, secrets

On the Pi:

```bash
mkdir -p ~/.dirness && chmod 700 ~/.dirness
cp ~/.local/bin/../../path/to/config.example.toml ~/.dirness/config.toml 2>/dev/null || true
chmod 600 ~/.dirness/config.toml
```

Use `config.example.toml` from the repo as the starting point (copy it from the checkout or keep
one next to the binary). A minimal real configuration with both gateways:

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
enabled = true
token = "telegram_bot"           # secret NAME
allow_users = [123456789]        # your numeric Telegram user id

[web]
enabled = true
bind = "127.0.0.1"               # keep loopback; use an SSH tunnel or reverse proxy
port = 8787
token = "web"                    # secret NAME

[log]
level = "info"
```

Secrets live in `~/.dirness/secrets.toml` (mode 0600) or `DIRNESS_SECRET_<NAME>` environment
variables; env wins over the file. The file is a flat table of secret names:

```bash
install -m 600 /dev/null ~/.dirness/secrets.toml
# one line per secret, for example:
# opencode_go = "<the provider key>"
# telegram_bot = "<token from @BotFather>"
# web = "<a long random string; this is the browser bearer token>"
```

The loader rejects secret values inside `config.toml`; `doctor` and logs show names only.

## 3. First run and doctor

```bash
DIRNESS_HOME=~/.dirness ~/.local/bin/dirness doctor
DIRNESS_HOME=~/.dirness ~/.local/bin/dirness doctor --network
```

`doctor` creates nothing. It checks config validity, secret presence, directories, skill and
extension counts, SQLite `integrity_check` plus `foreign_key_check`, row counts and database file
size, and the cron job count. `--network` additionally checks the agent provider's `/models`
endpoint (openai/anthropic auth headers, opencode affinity header) and validates the Telegram bot
token with `getMe`. Expected tail: `doctor ok`, exit 0.

Run one real turn before installing the service:

```bash
DIRNESS_HOME=~/.dirness ~/.local/bin/dirness run --new "Reply with exactly: OK"
```

## 4. Install the systemd unit

```bash
sudo cp deploy/dirness.service /etc/systemd/system/dirness.service
sudoedit /etc/systemd/system/dirness.service   # change /home/pi and User=pi to your account
sudo systemctl daemon-reload
sudo systemctl enable --now dirness
journalctl -u dirness -f
```

The unit runs `dirness serve` with `Environment=DIRNESS_HOME=/home/pi/.dirness`, restarts on
failure, and relies on the default `KillMode=control-group` so shutdown stops the scheduler, the
Telegram long poll, the web server, and aborts an active turn before exit. Look for one ready line
in the journal:

```
dirness 0.1.0 ready port=8787 telegram=on web=on skills=0 extensions=0 jobs=0
```

`port` is the real bound web port, `telegram`/`web` are on/off states, and the trailing counts are
loaded skills, loaded extensions, and enabled cron jobs. Memory tuning lines in the unit are
commented out; only set `MemoryHigh`/`MemoryMax` after measuring (docs/SPEC.md section 16).

## 5. Smoke checks after the service is up

- Web (from your laptop through an SSH tunnel, because the port binds loopback):
  `ssh -L 8787:127.0.0.1:8787 pi@<pi-host>`, open `http://127.0.0.1:8787`, paste the `web` secret
  into the token panel, send a message, open Sessions, Skills, Memory, and Usage.
- Telegram: message the bot from an allowed account; check `/status`, a tool turn with approval
  buttons or `/approve` `/deny`, `/new`, `/skills`, `/learn`.
- Cron: ask the model to `schedule create` a prompt job or a shell job; confirm it fires, check
  `journalctl -u dirness`, and remove it with `schedule remove`.
- `scripts/pi-verify.sh` (below) runs the read-only definition-of-done checks and prints the
  manual checklist.

## 6. Update the binary

```bash
scp dist/dirness pi@<pi-host>:~/.local/bin/dirness.new
ssh pi@<pi-host> 'chmod 755 ~/.local/bin/dirness.new && mv ~/.local/bin/dirness.new ~/.local/bin/dirness && sudo systemctl restart dirness'
journalctl -u dirness -n 30
```

Migrations are forward-only and run when the binary opens SQLite; do not downgrade a binary after
it has migrated a database.

## 7. Definition of done and measurements

SPEC section 20 checklist:

1. `dirness doctor --network` exits 0 on the Pi.
2. Binaries: `dist/dirness` (arm64) is fresh; host dev build if needed for local smoke.
3. Tests: `bun run check` green (113 tests at phase 11).
4. CLI: one-shot turn, chat, slash commands, approvals, skills, memory, grants, sessions.
5. Loop: compaction, token budget, spill, review pass, delegate helpers.
6. Telegram gateway: allowlist, chunking, typing, `/stop`, `/status`, inline approvals.
7. Web app: five views, streaming, approval cards, session delete, usage charts/tables.
8. Cron: single-timer scheduler, prompt + shell jobs, missed runs skipped, delivery to chat.
9. Extensions: tools, commands, hooks, custom provider kind; `doctor` reports failures.
10. Pi measurements (SPEC section 16): `bench/measure-pi.py` records cold start, idle RSS/CPU/
    wakeups, per-turn RSS over 20 turns, disk writes and DB growth into
    `bench/results/YYYY-MM-DD-pi-serve.jsonl` and a Markdown summary in `docs/measurements/`.
    Run it on the Pi against the real home and fill in `docs/measurements/2026-12-31-pi-serve.md`
    (currently marked pending because the measurements require the Pi hardware).

```bash
DIRNESS_BIN=~/.local/bin/dirness scripts/pi-verify.sh
# measurement on the Pi (needs the real home and the web token in the environment):
DIRNESS_HOME=~/.dirness DIRNESS_WEB_TOKEN='<web secret>' \
  python3 bench/measure-pi.py --bin ~/.local/bin/dirness --runs 20 --idle-seconds 60
```

## 8. Troubleshooting

- `missing secret "telegram_bot" for telegram.token` or web token at `serve` boot: add the secret
  to `secrets.toml` (0600) or export `DIRNESS_SECRET_TELEGRAM_BOT` / `DIRNESS_SECRET_WEB`. `serve`
  exits 2 before opening the database.
- `doctor --network`: `HTTP 401: authentication rejected` means the provider reachable but the key
  is wrong; `Unauthorized` from telegram means the bot token is invalid. Tokens never appear in
  output.
- Web returns 401: the token panel was submitted with the wrong value; the bearer token is the
  `web` secret value, not the secret name.
- `dirness serve: not implemented yet` is gone since phase 9; if you see it the binary is stale.
- SQLite errors about a newer schema: the binary is older than the database; use the newer binary
  or a fresh `DIRNESS_HOME`.
- See `docs/OPERATIONS.md` section 8 for the rest.
