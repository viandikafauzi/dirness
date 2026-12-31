#!/usr/bin/env python3
"""Run a command N times and report wall time, peak RSS, CPU time, and disk growth.

Usage:
  python3 bench/bench.py --name dirness-cli --runs 5 --warmup 1 \
      --jsonl bench/results.jsonl [--watch-dir /path/to/home] -- \
      ./dist/dirness run --new "Reply with exactly: OK"

Per run: wall clock, peak RSS of the direct child (os.wait4 ru_maxrss), peak
aggregate RSS of the child's process tree (sampled from /proc every 50 ms),
peer process count, user+sys CPU, exit code, net bytes added under --watch-dir.

--pre-cmd / --post-cmd run a shell snippet before/after each measured run
(untimed), e.g. to stop a daemon left behind by the previous iteration.
"""

import argparse
import json
import os
import statistics
import subprocess
import sys
import tempfile
import time


def dir_size(path: str) -> int:
    total = 0
    for root, _dirs, files in os.walk(path):
        for name in files:
            try:
                total += os.path.getsize(os.path.join(root, name))
            except OSError:
                pass
    return total


def read_rss_kb(pid: int) -> int:
    try:
        with open(f"/proc/{pid}/status", "r", encoding="utf-8") as handle:
            for line in handle:
                if line.startswith("VmRSS:"):
                    return int(line.split()[1])
    except OSError:
        pass
    return 0


def ppid_map() -> dict[int, int]:
    out: dict[int, int] = {}
    try:
        entries = os.listdir("/proc")
    except OSError:
        return out
    for entry in entries:
        if not entry.isdigit():
            continue
        try:
            with open(f"/proc/{entry}/stat", "r", encoding="utf-8") as handle:
                data = handle.read()
            rest = data.rpartition(")")[2].split()
            out[int(entry)] = int(rest[1])
        except (OSError, IndexError, ValueError):
            continue
    return out


def tree_stats(root_pid: int) -> tuple[int, int]:
    """(sum_rss_kb, process_count) for root_pid and all its descendants."""
    parents = ppid_map()
    children: dict[int, list[int]] = {}
    for pid, ppid in parents.items():
        children.setdefault(ppid, []).append(pid)
    total = 0
    count = 0
    stack = [root_pid]
    while stack:
        pid = stack.pop()
        if pid not in parents and pid != root_pid:
            continue
        count += 1
        total += read_rss_kb(pid)
        stack.extend(children.get(pid, []))
    return total, count


def run_once(cmd: list[str], cwd: str, watch_dir: str | None) -> dict:
    before = dir_size(watch_dir) if watch_dir else None
    tree_peak_kb = 0
    max_procs = 0
    with tempfile.TemporaryFile() as out, tempfile.TemporaryFile() as err:
        start = time.perf_counter()
        proc = subprocess.Popen(cmd, cwd=cwd, stdout=out, stderr=err)
        status = 0
        ru = None
        while True:
            try:
                done_pid, status, ru = os.wait4(proc.pid, os.WNOHANG)
            except ChildProcessError:
                break
            if done_pid == proc.pid:
                break
            sample_kb, count = tree_stats(proc.pid)
            if sample_kb > tree_peak_kb:
                tree_peak_kb = sample_kb
            if count > max_procs:
                max_procs = count
            time.sleep(0.05)
        wall = time.perf_counter() - start
        proc.returncode = os.waitstatus_to_exitcode(status) if ru is not None else 0
        after = dir_size(watch_dir) if watch_dir else None
        out.seek(0)
        err.seek(0)
        stdout = out.read().decode("utf-8", "replace")
        stderr = err.read().decode("utf-8", "replace")
    row = {
        "wall_ms": round(wall * 1000, 1),
        "peak_rss_mb": round((ru.ru_maxrss if ru is not None else 0) / 1024, 1),
        "peak_tree_rss_mb": round(max(tree_peak_kb, ru.ru_maxrss if ru is not None else 0) / 1024, 1),
        "max_processes": max_procs,
        "cpu_ms": round(((ru.ru_utime + ru.ru_stime) if ru is not None else 0) * 1000, 1),
        "exit_code": proc.returncode,
        "stdout": stdout.strip()[:200],
        "stderr": stderr.strip()[:400],
    }
    if before is not None and after is not None:
        row["disk_delta_bytes"] = after - before
    return row


def summarize(name: str, rows: list[dict]) -> str:
    lines = [f"== {name} ({len(rows)} runs) =="]
    for field, unit in (
        ("wall_ms", "ms"),
        ("peak_rss_mb", "MB"),
        ("peak_tree_rss_mb", "MB"),
        ("cpu_ms", "ms"),
        ("max_processes", "procs"),
    ):
        values = [row[field] for row in rows]
        lines.append(
            f"{field:16s} median {statistics.median(values):8.1f} {unit}"
            f"   min {min(values):8.1f}   max {max(values):8.1f}"
        )
    deltas = [row["disk_delta_bytes"] for row in rows if "disk_delta_bytes" in row]
    if deltas:
        lines.append(
            f"{'disk_delta':16s} median {statistics.median(deltas):8.0f} B"
            f"   min {min(deltas):8.0f}   max {max(deltas):8.0f}"
        )
    exits = [row["exit_code"] for row in rows]
    lines.append(f"{'exit_code':16s} {exits}")
    return "\n".join(lines)


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--name", required=True)
    parser.add_argument("--runs", type=int, default=5)
    parser.add_argument("--warmup", type=int, default=1)
    parser.add_argument("--jsonl", default="")
    parser.add_argument("--watch-dir", default=None)
    parser.add_argument("--cwd", default=os.getcwd())
    parser.add_argument("--pre-cmd", default=None)
    parser.add_argument("--post-cmd", default=None)
    parser.add_argument("cmd", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    cmd = args.cmd
    if cmd and cmd[0] == "--":
        cmd = cmd[1:]
    if not cmd:
        parser.error("missing command after --")

    for i in range(args.warmup):
        if args.pre_cmd:
            subprocess.run(args.pre_cmd, shell=True)
        row = run_once(cmd, args.cwd, args.watch_dir)
        if args.post_cmd:
            subprocess.run(args.post_cmd, shell=True)
        keys = ("wall_ms", "peak_rss_mb", "peak_tree_rss_mb", "max_processes", "cpu_ms", "exit_code")
        print(f"[warmup {i + 1}] {json.dumps({k: row[k] for k in keys})}")
        if row["exit_code"] != 0:
            print(row["stderr"], file=sys.stderr)
            return 1

    rows: list[dict] = []
    for i in range(args.runs):
        if args.pre_cmd:
            subprocess.run(args.pre_cmd, shell=True)
        row = run_once(cmd, args.cwd, args.watch_dir)
        if args.post_cmd:
            subprocess.run(args.post_cmd, shell=True)
        row["name"] = args.name
        row["run"] = i + 1
        rows.append(row)
        printable = {
            k: row[k]
            for k in ("run", "wall_ms", "peak_rss_mb", "peak_tree_rss_mb", "max_processes", "cpu_ms", "exit_code")
        }
        if "disk_delta_bytes" in row:
            printable["disk_delta_bytes"] = row["disk_delta_bytes"]
        print(json.dumps(printable))

    if args.jsonl:
        with open(args.jsonl, "a", encoding="utf-8") as handle:
            for row in rows:
                handle.write(json.dumps(row) + "\n")

    print(summarize(args.name, rows))
    return 0 if all(row["exit_code"] == 0 for row in rows) else 1


if __name__ == "__main__":
    raise SystemExit(main())
