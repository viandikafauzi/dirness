# Benchmark — dirness vs barebone Hermes on the Raspberry Pi 4B

Date: 2026-12-31 (WITA). Early benchmark taken before the Phase 1/2 commits, at Dika's request. Runner: `bench/bench.py`. Raw rows: `bench/results/2026-12-31-*.jsonl`.

## Host

- Raspberry Pi 4 Model B Rev 1.2, 4 GB RAM (3.8 GiB visible), Debian GNU/Linux 12 (bookworm),
  Linux 6.12.109+rpt-rpi-v8 aarch64, 4 cores.
- The same host also runs Home Assistant (Docker), Pi-hole, cloudflared, Tailscale and the live
  Hermes gateway, so the numbers include that noise. Nothing else heavy was running.
- dirness: working tree after Phase 1 + Phase 2 provider adapters, built with Bun 1.5.0
  (`--compile --target=bun-linux-arm64`), single binary 138 MB.
- Hermes Agent v1.1.1 (2026.9.24), local commit 4f19896848cf, Python 3.14.9 runtime.
- Provider: opencode-go, model `deepseek-v4.1-flash`, base_url `https://opencode.ai/zen/go/v1`,
  same credential. Prompt for every turn: `Reply with exactly: OK`.

## Method

`bench/bench.py` runs a command N times (1 warmup excluded) and reports:

- wall clock (monotonic, around process spawn → exit)
- peak RSS of the direct child (`os.wait4` `ru_maxrss`, KiB → MiB)
- peak aggregate RSS of the child's process tree (sampled from `/proc` every 50 ms)
- user+sys CPU of the direct child (rusage)
- max process count in the tree
- net bytes added under the home directory during the run (file-size walk; page-granular, not
  total writes)

Values below are medians with min–max in parentheses. Linux reports `ru_maxrss` in KiB; MiB here
means KiB/1024.

## Results

### Startup only (`--version`), 5 runs

| Command | Wall | Peak RSS | CPU (user+sys) |
|---|---|---|---|
| `dirness --version` | 135 ms (135–136) | 20.1 MiB | 79 ms (78–81) |
| `hermes --version` | 3,064 ms (3,044–3,085) | 66.1 MiB (67.6 tree) | 3,095 ms (3,088–3,109) |

dirness starts ~22× faster and at ~30% of Hermes's RSS for the same trivial command.

### One turn, same provider / model / prompt

| Metric | dirness `run --new` (5 runs) | Hermes bare `chat -Q --oneshot` (3 runs) | raw provider call (5 runs, curl) |
|---|---|---|---|
| Wall | 1,914 ms (1,549–2,142) | 13,500 ms (12,811–13,521) | 1,267 ms (1,218–1,600) |
| Peak RSS (direct) | 35.6 MiB (35.5–35.8) | 159.1 MiB (159.1–159.3) | 12.9 MiB (12.7–12.9) |
| Peak RSS (tree) | 35.6 MiB | 160.8 MiB | 12.9 MiB |
| CPU (user+sys) | 219 ms (189–223) | 11,127 ms (11,102–11,198) | 185 ms (181–219) |
| Max processes | 1 | 2–3 | 1 |
| Net home growth | 0 B in 5 rows (SQLite reused pages; another single run grew `dirness.db` by 8,192 B) | 85 KB median (4.8–95 KB) | — |

The raw curl call is the provider + network floor (a non-streaming request). dirness adds about
**0.65 s** and **23 MiB** over that floor for a turn; Hermes bare adds about **12.2 s** and
**146 MiB** of CLI memory, plus the gateway daemon below.

### What stays resident afterwards

- **Hermes barebone**: the chat CLI starts a gateway daemon in its fresh home
  (`hermes ... gateway run --quiet --idle-exit --sessions-only`). After the chat exited it stayed
  alive at **431,832 KiB ≈ 421.7 MiB RSS, 44 threads**. Instantaneous CPU sampled 0% / 1% / 9.9%
  over three seconds — it still wakes up; this was not a controlled idle/wakeup measurement.
- **Live Hermes gateway** (this Telegram bot, for reference — not barebone): 490,500 KiB ≈
  479 MiB RSS at check time; earlier the same process read 616 MiB with a longer session loaded.
- **dirness**: Phase 1/2 has no `serve` process yet, so nothing stays alive after `dirness run`.
  The idle target (≤80 MiB with Telegram + web attached) belongs to phases 9–10 and will be
  measured at Phase 11.

### Disk footprint

| | Size |
|---|---|
| dirness binary (`dist/dirness`) | 138 MB single file |
| dirness home after 9 sessions | ~110 KB (`dirness.db` 106–114 KB + config) |
| Hermes bare fresh home (`/tmp/hermes-bare-bench`) | 624 MB on disk (`du`), 1,357 MB file-size sum; includes 307 bundled skill files and its own Python dependency install |
| Hermes checkout on this Pi (`~/.hermes/hermes-agent`) | 5.1 GB |
| Hermes tools/runtimes (`~/.hermes/tools`, `~/.hermes/installs`) | 3.2 GB + 1,006 MB |

## Reading

- For the same tiny turn dirness is **~7× faster wall**, **~4.5× smaller peak RSS** and **~50×
  less CPU** than the bare Hermes CLI on the same provider/model/prompt.
- The Hermes bare "cost" is not only the CLI: a chat spawns a gateway daemon whose idle RSS
  (~422 MiB) dominates the comparison after the CLI exits.
- These are Phase 1/2 numbers. They do not yet include dirness's embedded HTTP server, Telegram
  poller, skills index, memory snapshot or the review pass — those arrive in later phases and the
  SPEC §16 budget (idle ≤80 MiB) is the target to verify at Phase 11.
- Caveats: small N (5 / 3 / 5); provider latency varies by ~400 ms; shared host; the Hermes home
  is a fresh default install, which already syncs Hermes's bundled skills (307 files) — not an
  empty skills directory; RSS is not PSS, so shared pages count fully for multi-process Hermes;
  the dirness disk column is page-granular net growth, not `write_bytes`.

## Not yet measured (Phase 11)

Phase 11 code is committed; the scripts and pending record are ready. Run
`bench/measure-pi.py` on the Pi 4B to fill `docs/measurements/2026-12-31-pi-serve.md`.

- `dirness serve` idle RSS with Telegram + web attached (target ≤80 MiB), idle CPU and wakeups
  with and without an enabled cron job.
- Per-turn RSS over 20 turns; disk `write_bytes` per turn from `/proc/<pid>/io`.
- A tool-using turn on both harnesses (this run used a 3-token answer, no tools).
- Warm-gateway `hermes chat` repeats (CLI-only cost after the daemon is up).
- PSS for the Hermes daemon to separate shared pages.

## Reproduce

```bash
# dirness (from the repo; use a scratch home; export the key, never write it to config)
export DIRNESS_HOME=~/.dirness-bench
export DIRNESS_SECRET_OPENCODE_GO=...            # secret value; config names it opencode_go
python3 bench/bench.py --name dirness-cli --runs 5 --warmup 1 \
  --jsonl bench/results/2026-12-31-dirness-cli.jsonl --watch-dir "$DIRNESS_HOME" -- \
  ./dist/dirness run --new "Reply with exactly: OK"

# Hermes bare: a fresh HERMES_HOME with only the model block (its first run also installs
# its isolated Python dependencies, which was done once and excluded from the timings)
export HERMES_HOME=/tmp/hermes-bare-bench
export OPENCODE_GO_API_KEY=...
python3 bench/bench.py --name hermes-bare-cli --runs 3 --warmup 1 \
  --jsonl bench/results/2026-12-31-hermes-bare-cli.jsonl --watch-dir "$HERMES_HOME" -- \
  hermes chat -q "Reply with exactly: OK" -Q --oneshot

# floor / startup comparisons
python3 bench/bench.py --name provider-raw --runs 5 --warmup 1 -- \
  curl -s -o /dev/null -X POST https://opencode.ai/zen/go/v1/chat/completions \
    -H "Authorization: Bearer $OPENCODE_GO_API_KEY" -H "Content-Type: application/json" \
    -H "x-opencode-session: dirness-bench-raw" \
    -d '{"model":"deepseek-v4.1-flash","messages":[{"role":"user","content":"Reply with exactly: OK"}],"max_tokens":16,"stream":false}'
python3 bench/bench.py --name dirness-version --runs 5 --warmup 1 -- ./dist/dirness --version
python3 bench/bench.py --name hermes-version --runs 5 --warmup 1 -- hermes --version
```
