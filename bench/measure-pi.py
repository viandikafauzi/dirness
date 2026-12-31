#!/usr/bin/env python3
"""Measure the always-on dirness serve process on the Raspberry Pi (SPEC section 16).

Run on the Pi with the real home and the web bearer token in the environment:

  DIRNESS_HOME=~/.dirness DIRNESS_WEB_TOKEN='...' \
    python3 bench/measure-pi.py --bin ~/.local/bin/dirness --runs 20 --idle-seconds 60

Writes raw rows to bench/results/<date>-pi-serve.jsonl and a Markdown summary to
docs/measurements/<date>-pi-serve.md (pass --out-jsonl/--out-md to override).
Nothing here invents numbers: every value comes from /proc or the HTTP stream.
"""
import argparse
import datetime
import http.client
import json
import os
import pathlib
import signal
import subprocess
import sys
import time

TARGET_IDLE_RSS_MIB = 80.0
TARGET_COLD_MS = 1000.0
TARGET_TURN_MIB = 10.0
PAGE_SIZE = os.sysconf("SC_PAGE_SIZE")


def proc_stat(pid):
    data = pathlib.Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    return int(data[11]) + int(data[12])  # utime+stime in clock ticks


def proc_status(pid):
    out = {}
    for line in pathlib.Path(f"/proc/{pid}/status").read_text().splitlines():
        if ":" in line:
            key, value = line.split(":", 1)
            out[key.strip()] = value.strip()
    return out


def proc_io(pid):
    out = {}
    for line in pathlib.Path(f"/proc/{pid}/io").read_text().splitlines():
        if ":" in line:
            key, value = line.split(":", 1)
            out[key.strip()] = int(value.strip())
    return out


def rss_mib(pid):
    return int(proc_status(pid).get("VmRSS", "0 kB").split()[0]) / 1024.0


def wait_ready(process, timeout=15.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(f"serve exited early with code {process.returncode}")
        line = process.stdout.readline()
        if line:
            if " ready " in line:
                return line.strip()
        else:
            time.sleep(0.02)
    raise RuntimeError("timed out waiting for the serve ready line")


def parse_port(ready_line):
    for token in ready_line.split():
        if token.startswith("port="):
            value = token.split("=", 1)[1]
            if value.isdigit():
                return int(value)
    raise RuntimeError(f"no port in ready line: {ready_line}")


def send_turn(port, token, text):
    started = time.monotonic()
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=180)
    body = json.dumps({"text": text})
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
    conn.request("POST", "/api/chat", body=body, headers=headers)
    response = conn.getresponse()
    if response.status != 200:
        raise RuntimeError(f"chat HTTP {response.status}: {response.read().decode(errors='replace')[:200]}")
    text_out = []
    events = 0
    while True:
        line = response.readline()
        if not line:
            break
        line = line.strip()
        if not line:
            continue
        event = json.loads(line)
        events += 1
        if event.get("type") == "text_delta":
            text_out.append(event.get("delta", ""))
        if event.get("type") in ("turn_end", "error"):
            break
    conn.close()
    return time.monotonic() - started, "".join(text_out).strip(), events


def sample_idle(pid, seconds):
    cpu_start = proc_stat(pid)
    status_start = proc_status(pid)
    rss_start = rss_mib(pid)
    started = time.monotonic()
    time.sleep(seconds)
    elapsed = time.monotonic() - started
    cpu_delta = proc_stat(pid) - cpu_start
    status_end = proc_status(pid)
    hz = os.sysconf("SC_CLK_TCK")
    cpu_seconds = cpu_delta / float(hz)
    voluntary = int(status_end.get("voluntary_ctxt_switches", "0")) - int(
        status_start.get("voluntary_ctxt_switches", "0")
    )
    nonvoluntary = int(status_end.get("nonvoluntary_ctxt_switches", "0")) - int(
        status_start.get("nonvoluntary_ctxt_switches", "0")
    )
    rss_end = rss_mib(pid)
    return {
        "seconds": elapsed,
        "cpu_ms": cpu_seconds * 1000.0,
        "cpu_percent": (cpu_seconds / elapsed) * 100.0 if elapsed else 0.0,
        "rss_start_mib": rss_start,
        "rss_end_mib": rss_end,
        "rss_peak_mib": max(rss_start, rss_end),
        "voluntary_switches": voluntary,
        "nonvoluntary_switches": nonvoluntary,
        "voluntary_per_second": voluntary / elapsed if elapsed else 0.0,
    }


def db_sizes(db_file):
    db = pathlib.Path(db_file)
    wal = pathlib.Path(str(db) + "-wal")
    return {
        "db_bytes": db.stat().st_size if db.exists() else 0,
        "wal_bytes": wal.stat().st_size if wal.exists() else 0,
    }


def clock_ticks():
    return os.sysconf("SC_CLK_TCK")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin", default=os.path.expanduser("~/.local/bin/dirness"))
    parser.add_argument("--home", default=os.environ.get("DIRNESS_HOME", os.path.expanduser("~/.dirness")))
    parser.add_argument("--web-token", default=os.environ.get("DIRNESS_WEB_TOKEN", ""))
    parser.add_argument("--runs", type=int, default=20)
    parser.add_argument("--idle-seconds", type=float, default=60.0)
    parser.add_argument("--prompt", default="Reply with exactly: OK")
    parser.add_argument("--out-jsonl", default="")
    parser.add_argument("--out-md", default="")
    parser.add_argument("--serve-arg", action="append", default=[])
    args = parser.parse_args()

    if not args.web_token:
        print("missing --web-token or DIRNESS_WEB_TOKEN (the web secret value)", file=sys.stderr)
        return 2
    bin_path = os.path.expanduser(args.bin)
    home = os.path.expanduser(args.home)
    if not os.path.exists(bin_path):
        print(f"missing binary: {bin_path}", file=sys.stderr)
        return 2

    date = datetime.date.today().isoformat()
    out_jsonl = pathlib.Path(args.out_jsonl or f"bench/results/{date}-pi-serve.jsonl")
    out_md = pathlib.Path(args.out_md or f"docs/measurements/{date}-pi-serve.md")
    out_jsonl.parent.mkdir(parents=True, exist_ok=True)
    out_md.parent.mkdir(parents=True, exist_ok=True)

    env = dict(os.environ)
    env["DIRNESS_HOME"] = home
    if not env.get("DIRNESS_SECRET_WEB"):
        env["DIRNESS_SECRET_WEB"] = args.web_token
    command = [bin_path, "serve", *args.serve_arg]
    spawn_time = time.monotonic()
    process = subprocess.Popen(
        command,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        bufsize=1,
    )
    rows = []
    try:
        ready_line = wait_ready(process)
        cold_ms = (time.monotonic() - spawn_time) * 1000.0
        port = parse_port(ready_line)
        pid = process.pid
        boot_rss = rss_mib(pid)
        idle = sample_idle(pid, args.idle_seconds)
        db_file = pathlib.Path(home) / "dirness.db"
        sizes = db_sizes(db_file)
        rows.append(
            {
                "kind": "boot",
                "date": date,
                "ready_line": ready_line,
                "port": port,
                "cold_start_ms": cold_ms,
                "boot_rss_mib": boot_rss,
            }
        )
        rows.append({"kind": "idle", "date": date, **idle})
        rows.append({"kind": "idle_disk", "date": date, **sizes})

        turn_rows = []
        for index in range(1, args.runs + 1):
            io_before = proc_io(pid)
            size_before = db_sizes(db_file)
            rss_before = rss_mib(pid)
            wall, reply, events = send_turn(port, args.web_token, args.prompt)
            io_after = proc_io(pid)
            size_after = db_sizes(db_file)
            rss_after = rss_mib(pid)
            row = {
                "kind": "turn",
                "date": date,
                "index": index,
                "wall_ms": wall * 1000.0,
                "reply": reply,
                "events": events,
                "rss_before_mib": rss_before,
                "rss_after_mib": rss_after,
                "rss_peak_mib": max(rss_before, rss_after),
                "write_bytes": io_after.get("write_bytes", 0) - io_before.get("write_bytes", 0),
                "wchar": io_after.get("wchar", 0) - io_before.get("wchar", 0),
                "db_growth_bytes": size_after["db_bytes"] - size_before["db_bytes"],
                "wal_bytes": size_after["wal_bytes"],
            }
            rows.append(row)
            turn_rows.append(row)
            print(
                f"turn {index}/{args.runs}: wall={row['wall_ms']:.0f}ms "
                f"rss={row['rss_after_mib']:.1f}MiB writes={row['write_bytes']}B",
                flush=True,
            )

        final_status = proc_status(pid)
        rows.append({"kind": "final", "date": date, "rss_mib": rss_mib(pid), "vmhwm": final_status.get("VmHWM", "")})
    finally:
        process.send_signal(signal.SIGTERM)
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=5)

    with out_jsonl.open("w") as handle:
        for row in rows:
            handle.write(json.dumps(row, sort_keys=True) + "\n")

    turns = [row for row in rows if row["kind"] == "turn"]
    boot = next(row for row in rows if row["kind"] == "boot")
    idle = next(row for row in rows if row["kind"] == "idle")
    lines = [
        "# dirness serve on the Raspberry Pi — measured",
        "",
        f"Date: {date}. Host: see `uname -a` at run time. Binary: `{bin_path}`.",
        f"Ready line: `{boot['ready_line']}`.",
        "",
        f"- Cold start (spawn to ready): **{boot['cold_start_ms']:.0f} ms** (target ≤{TARGET_COLD_MS:.0f} ms)",
        f"- Idle RSS after boot: **{boot['boot_rss_mib']:.1f} MiB**, during {idle['seconds']:.0f}s idle "
        f"{idle['rss_start_mib']:.1f}→{idle['rss_end_mib']:.1f} MiB "
        f"(target ≤{TARGET_IDLE_RSS_MIB:.0f} MiB with Telegram + web attached)",
        f"- Idle CPU: **{idle['cpu_percent']:.2f}%** ({idle['cpu_ms']:.1f} ms over {idle['seconds']:.0f}s), "
        f"voluntary switches {idle['voluntary_switches']} ({idle['voluntary_per_second']:.2f}/s), "
        f"nonvoluntary {idle['nonvoluntary_switches']}",
        f"- Per-turn RSS over {len(turns)} turns: first {turns[0]['rss_after_mib']:.1f} MiB, "
        f"last {turns[-1]['rss_after_mib']:.1f} MiB, max {max(t['rss_peak_mib'] for t in turns):.1f} MiB "
        f"(target +{TARGET_TURN_MIB:.0f} MiB over 20 turns)",
        f"- Per-turn write_bytes: median {sorted(t['write_bytes'] for t in turns)[len(turns)//2]} B, "
        f"max {max(t['write_bytes'] for t in turns)} B; db growth per turn max "
        f"{max(t['db_growth_bytes'] for t in turns)} B; WAL after last turn {turns[-1]['wal_bytes']} B",
        "",
        "Method: `bench/measure-pi.py` starts `dirness serve` against the real home, reads the ready",
        "line, samples `/proc/<pid>` RSS/CPU/context switches for the idle window, then sends web",
        "`POST /api/chat` turns and samples `/proc/<pid>/io` write_bytes and SQLite file sizes before",
        "and after each turn. Raw rows: `" + str(out_jsonl) + "`.",
        "",
        "One-enabled-cron-job wakeup check: create a job (for example a shell job every 15 minutes) and",
        "rerun this script against the same home; compare `idle.voluntary_switches` and idle CPU with",
        "the no-job baseline. Record both numbers here.",
        "",
        "Caveats: shared host (Home Assistant, Pi-hole, cloudflared, Tailscale on the Pi), provider",
        "latency dominates per-turn wall time, RSS is not PSS. Run only when nothing heavy is running.",
    ]
    out_md.write_text("\n".join(lines) + "\n")
    print(f"wrote {out_jsonl} and {out_md}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
