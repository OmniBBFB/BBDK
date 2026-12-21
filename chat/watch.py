"""Play the optional spoken line for a completed BBDK voice turn."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, suppress
import json
import os
from pathlib import Path
import re
import signal
import subprocess
import sys
import time
from tempfile import NamedTemporaryFile
from uuid import UUID

if __package__:
    from .input import discard, owned, replies
else:
    from input import discard, owned, replies


def voice_ticket(item, thread):
    client = item.get("client_id")
    if not isinstance(client, str) or not re.fullmatch("[0-9a-f]{32}", client):
        return
    content = item.get("content")
    if not isinstance(content, list) or not any(
        isinstance(part, dict) and part.get("type") == "skill" and part.get("name") == "bbdk:voice"
        for part in content
    ):
        return
    ticket = replies() / client
    with suppress(OSError):
        if owned(ticket, thread) and time.time() - (ticket / "thread").stat().st_mtime < 86400:
            return ticket


def take_speech(ticket):
    path = ticket / "speech.txt"
    try:
        if path.is_symlink() or not path.is_file() or path.stat().st_size > 480:
            return
        text = path.read_bytes().decode("utf-8")
        if text.strip() and len(text) <= 120 and text.splitlines() == [text] and "\0" not in text:
            path.unlink()
            return text
    except (OSError, UnicodeError):
        return


class VoiceTurn:
    def __init__(self, thread):
        self.thread = thread
        self.turn = None
        self.ticket = None
        self.active = replies().parent / "active" / str(thread)
        self.active.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.active.unlink(missing_ok=True)

    def close(self):
        if self.ticket:
            self.active.unlink(missing_ok=True)
            if owned(self.ticket, self.thread):
                discard(self.ticket)
            self.ticket = None

    def select(self, ticket):
        if self.ticket == ticket:
            return
        self.close()
        if ticket:
            with NamedTemporaryFile("w", dir=self.active.parent, delete=False) as tmp:
                json.dump({"reply_id": ticket.name, "turn_id": self.turn}, tmp)
            self.ticket = ticket
            os.replace(tmp.name, self.active)

    def observe(self, event):
        if not isinstance(event, dict) or event.get("type") != "event_msg":
            return
        payload = event.get("payload")
        if not isinstance(payload, dict) or payload.get("thread_id", str(self.thread)) != str(self.thread):
            return
        kind = payload.get("type")
        turn = payload.get("turn_id")
        if not turn or payload.get("root_turn_id") not in (None, turn):
            return
        if kind == "task_started" and turn != self.turn:
            self.close()
            self.turn = turn
        if turn != self.turn:
            return

        item = payload.get("item")
        if kind == "item_completed" and isinstance(item, dict) and item.get("type") == "UserMessage":
            self.select(voice_ticket(item, self.thread))
        elif kind in ("turn_aborted", "task_complete"):
            speech = None
            if kind == "task_complete" and self.ticket and owned(self.ticket, self.thread):
                speech = take_speech(self.ticket)
            self.close()
            self.turn = None
            return speech


def play(command, text):
    try:
        result = subprocess.run(command, input=text.encode("utf-8"), timeout=60)
        print(f"Playback finished, exit={result.returncode}", flush=True)
    except (OSError, subprocess.TimeoutExpired) as exc:
        print(f"Playback failed: {exc}", file=sys.stderr, flush=True)


def follow(log, command, thread):
    # A new turn can request speech while Windows is playing the previous clip.
    with ThreadPoolExecutor(max_workers=1) as player, closing(VoiceTurn(thread)) as voice:
        log.seek(0, os.SEEK_END)
        print("Listening for BBDK voice replies", flush=True)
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
            text = voice.observe(event)
            if text:
                player.submit(play, command, text)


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
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    with logs[0].open("rb") as log:
        follow(log, player, args.thread)


if __name__ == "__main__":
    main()
