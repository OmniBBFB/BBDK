"""Forward new completed replies from precisely one local Codex rollout to a player on stdin."""

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time
from uuid import UUID


def spoken_reply(text):
    text = re.sub(r"(?ms)^[ \t]*\x60{3}[^\n]*\n.*?(?:^[ \t]*\x60{3}[^\n]*$|\Z)", "", text)
    text = re.sub(r"\[([^\]\n]+)\]\([^\n)]+\)", r"\1", text)
    text = re.sub(r"(?m)^\s*(?:#{1,6}\s+|[-*]\s+|>\s*)", "", text)
    return text.replace("**", "").replace("\x60", "").strip()


def follow(log, command):
    seen = set()
    log.seek(0, os.SEEK_END)
    print("Listening for new final replies", flush=True)
    while True:
        start = log.tell()
        line = log.readline()
        if not line.endswith(b"\n"):
            log.seek(start)
            time.sleep(0.25)
            continue
        try:
            event = json.loads(line)
        except ValueError:
            continue
        payload = event.get("payload") or {}
        if event.get("type") != "event_msg" or payload.get("type") != "task_complete":
            continue
        turn = payload.get("turn_id")
        if not turn or turn in seen or (payload.get("root_turn_id") or turn) != turn:
            continue
        seen.add(turn)
        text = spoken_reply(payload.get("last_agent_message") or "")
        if text:
            try:
                # Stdin is data even for replies containing quotes, options or shell syntax.
                result = subprocess.run(command, input=text.encode("utf-8"))
                print(f"Playback finished for {turn}, exit={result.returncode}", flush=True)
            except OSError as exc:
                print(f"Playback failed for {turn}: {exc}", file=sys.stderr, flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("thread", type=UUID, help="exact Codex thread ID")
    parser.add_argument("player", nargs=argparse.REMAINDER, help="command reading UTF-8 text on stdin")
    args = parser.parse_args()
    player = args.player[1:] if args.player[:1] == ["--"] else args.player
    if not player:
        parser.error("supply the playback command after --")
    sessions = Path(os.environ.get("CODEX_HOME", Path.home() / ".codex")) / "sessions"
    logs = list(sessions.glob(f"*/*/*/rollout-*-{args.thread}.jsonl"))
    if len(logs) != 1:
        parser.error(f"expected one local rollout for {args.thread}, found {len(logs)}")
    with logs[0].open("rb") as log:
        follow(log, player)


if __name__ == "__main__":
    main()
