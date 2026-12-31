#!/usr/bin/env bash
# Definition-of-done checks for a dirness install (SPEC section 20), run on the Pi.
# Usage: DIRNESS_BIN=~/.local/bin/dirness DIRNESS_HOME=~/.dirness scripts/pi-verify.sh
set -euo pipefail

BIN="${DIRNESS_BIN:-$HOME/.local/bin/dirness}"
HOME_DIR="${DIRNESS_HOME:-$HOME/.dirness}"

if [[ ! -x "$BIN" ]]; then
  echo "missing executable: $BIN (set DIRNESS_BIN)" >&2
  exit 2
fi

export DIRNESS_HOME="$HOME_DIR"

echo "== dirness version =="
"$BIN" --version

echo "== doctor --network =="
"$BIN" doctor --network

echo "== CLI read-only checks =="
"$BIN" skills list
"$BIN" memory show
"$BIN" sessions list
"$BIN" grants list

echo "== one real turn =="
"$BIN" run --new "Reply with exactly: OK"

cat <<'CHECKLIST'

Manual checks left for the Pi session (not scriptable without real chats):
- Telegram: allowlisted message gets a reply; non-allowlisted is ignored; long message splits
  under 4000 chars; typing action while running; /status, /new, /skills, /learn, /stop; approval
  buttons Allow once / Always allow / Deny and /approve /deny; cron delivery to the chat.
- Web: ssh -L 8787:127.0.0.1:8787; paste bearer token; Chat streams and shows tool lines;
  approval card blocks until a decision; Sessions open/delete; Skills list + body; Memory shows
  both files; Usage shows day/week/month/all groups.
- Cron: prompt job (session cron_<jobId>) and shell job (output in tool-output/cron/); missed
  runs while stopped are skipped; /status shows enabled job count.
- Extensions: install a sample extension under ~/.dirness/extensions/<name>/index.ts; tool,
  command and hook appear; doctor lists it; bad extension is warned and skipped.
- Delegate: parent delegates two helpers, helper approval shows helper label, parent /stop
  aborts helpers.
- Compaction + review: long session compacts without rewriting old entries; review creates/edits
  a skill or memory after the turn.
- Measurements: run bench/measure-pi.py and record docs/measurements/2026-12-31-pi-serve.md.
CHECKLIST
