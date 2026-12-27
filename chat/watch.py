"""Play each optional BBDK voice reply as soon as the agent submits it."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, suppress
import fcntl
import json
import os
from pathlib import Path
import re
import select
import signal
import socket
import sqlite3
import subprocess
import sys
import time
from tempfile import NamedTemporaryFile
from uuid import UUID

if __package__:
    from .input import discard, endpoint, owned, replies, reserve, unique_keys
else:
    from input import discard, endpoint, owned, replies, reserve, unique_keys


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


def read_speech(ticket):
    path = ticket / "speech.txt"
    try:
        if path.is_symlink() or not path.is_file() or path.stat().st_size > 480:
            return
        text = path.read_bytes().decode("utf-8")
        if text.strip() and len(text) <= 120 and text.splitlines() == [text] and "\0" not in text:
            return text
    except (OSError, UnicodeError):
        return


class VoiceTurn:
    def __init__(self, thread, issued=None):
        self.issued = issued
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
            self.played = False
            os.replace(tmp.name, self.active)

    def ready(self):
        if self.ticket and not self.played:
            text = read_speech(self.ticket)
            if text and owned(self.ticket, self.thread):
                # speech.txt remains the plugin's exclusive claim until this request closes.
                self.played = True
                return text

    def observe(self, event):
        if not isinstance(event, dict) or event.get("type") != "event_msg":
            return
        payload = event.get("payload")
        if not isinstance(payload, dict) or payload.get("thread_id", str(self.thread)) != str(self.thread):
            return
        kind = payload.get("type")
        turn = payload.get("turn_id")
        if not isinstance(turn, str) or not turn or payload.get("root_turn_id") not in (None, turn):
            return
        if kind == "task_started" and turn != self.turn:
            self.close()
            self.turn = turn
        item = payload.get("item")
        if kind == "item_completed" and isinstance(item, dict) and item.get("type") == "UserMessage":
            ticket = voice_ticket(item, self.thread)
            if self.issued is not None:
                if ticket not in self.issued:
                    ticket = None
                elif self.turn is None:
                    # The first voice message can steer a turn started before registration.
                    self.turn = turn
            if turn == self.turn:
                self.select(ticket)
        elif turn == self.turn and kind in ("turn_aborted", "task_complete"):
            speech = self.ready() if kind == "task_complete" else None
            self.close()
            self.turn = None
            return speech


def play(command, text):
    try:
        result = subprocess.run(command, input=text.encode("utf-8"), timeout=60)
        print(f"Playback finished, exit={result.returncode}", flush=True)
    except (OSError, subprocess.TimeoutExpired) as exc:
        print(f"Playback failed: {exc}", file=sys.stderr, flush=True)


def drain(log, voice, player, command):
    while True:
        start = log.tell()
        line = log.readline()
        if not line.endswith(b"\n"):
            log.seek(start)
            text = voice.ready()
            if text:
                player.submit(play, command, text)
            return
        try:
            event = json.loads(line)
        except (ValueError, RecursionError):
            continue
        text = voice.observe(event)
        if text:
            player.submit(play, command, text)


def follow(log, command, thread):
    with ThreadPoolExecutor(max_workers=1) as player, closing(VoiceTurn(thread)) as voice:
        log.seek(0, os.SEEK_END)
        print("Listening for BBDK voice replies", flush=True)
        while True:
            drain(log, voice, player, command)
            time.sleep(0.05)


def rollout(home, thread):
    # A reverted thread can have several rollouts. Codex indexes the current one.
    sessions = home / "sessions"
    for db in sorted(home.glob("state_*.sqlite"), reverse=True):
        with suppress(sqlite3.Error), closing(sqlite3.connect(
            db.as_uri() + "?mode=ro", uri=True, timeout=0.05
        )) as conn:
            row = conn.execute("SELECT rollout_path FROM threads WHERE id=?", (str(thread),)).fetchone()
            if row and row[0]:
                path = Path(row[0])
                if path.is_relative_to(sessions) and path.is_file():
                    return path
                return None
    paths = list(sessions.glob(f"*/*/*/rollout-*-{thread}.jsonl"))
    if len(paths) > 1:
        raise ValueError("ambiguous session rollout")
    return paths[0] if paths else None


class Subscription:
    def __init__(self, home, thread):
        self.home = home
        self.tickets = {}
        self.voice = VoiceTurn(thread, self.tickets)
        self.log = None
        self.created = time.monotonic()
        self.open_log(existing=True)

    def open_log(self, existing=False):
        path = rollout(self.home, self.voice.thread)
        if path:
            self.log = path.open("rb")
            if existing:
                self.log.seek(0, os.SEEK_END)
        self.next_check = time.monotonic() + 0.1

    def poll(self, player, command):
        now = time.monotonic()
        if self.log is None and now >= self.next_check:
            self.open_log()
        if self.log is not None:
            drain(self.log, self.voice, player, command)
        elif now - self.created > 30:
            return False
        for ticket, expires in list(self.tickets.items()):
            if expires <= now or not ticket.exists():
                if self.voice.ticket == ticket:
                    self.voice.close()
                else:
                    discard(ticket)
                del self.tickets[ticket]
        return bool(self.tickets)

    def close(self):
        self.voice.close()
        if self.log is not None:
            self.log.close()
        for ticket in self.tickets:
            discard(ticket)


def register(client, home, skill, watching):
    deadline = time.monotonic() + 0.2
    line = b""
    while not line.endswith(b"\n"):
        client.settimeout(deadline - time.monotonic())
        part = client.recv(128 - len(line))
        if not part:
            return
        line += part
    packet = json.loads(line, object_pairs_hook=unique_keys)
    if not isinstance(packet, dict) or packet.keys() != {"thread"} or not isinstance(packet["thread"], str):
        return
    thread = UUID(packet["thread"])
    if str(thread) != packet["thread"]:
        return
    if thread not in watching:
        if len(watching) >= 32:
            return
        watching[thread] = Subscription(home, thread)
    subscription = watching[thread]
    # A rejected send has no corresponding rollout event. Let a new request
    # displace the oldest unclaimed one, never the active playback.
    if len(subscription.tickets) >= 32:
        old = next(t for t in subscription.tickets if t != subscription.voice.ticket)
        del subscription.tickets[old]
        discard(old)
    ticket = reserve(thread)
    subscription.tickets[ticket] = time.monotonic() + 86400
    response = {"reply_id": ticket.name, "skill_path": str(skill)}
    try:
        client.sendall(json.dumps(response).encode() + b"\n")
    except OSError:
        discard(ticket)


def workspace(home, skill, command):
    path = endpoint("voice")
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if path.parent.is_symlink() or path.parent.stat().st_uid != os.getuid():
        raise ValueError("unsafe BBDK socket directory")
    watching = {}
    with path.with_suffix(".lock").open("a") as lock, socket.socket(socket.AF_UNIX) as server, \
            ThreadPoolExecutor(max_workers=1) as player:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if path.is_socket():
            path.unlink()
        server.bind(str(path))
        try:
            path.chmod(0o600)
            server.listen(8)
            print("Listening for Workspace voice replies", flush=True)
            while True:
                if select.select([server], [], [], 0.05 if watching else None)[0]:
                    client, _ = server.accept()
                    with client, suppress(OSError, ValueError, RecursionError):
                        register(client, home, skill, watching)
                for thread, subscription in list(watching.items()):
                    try:
                        if subscription.poll(player, command):
                            continue
                    except (ValueError, OSError) as exc:
                        print(f"Cannot follow voice session: {exc}", file=sys.stderr, flush=True)
                    subscription.close()
                    del watching[thread]
        finally:
            path.unlink(missing_ok=True)
            for subscription in watching.values():
                subscription.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--follow-workspace", type=Path, metavar="SKILL.md",
                        help="register voice turns on demand using this installed voice skill")
    parser.add_argument("thread", type=UUID, help="pinned session or Workspace voice channel")
    parser.add_argument("player", nargs=argparse.REMAINDER, help="command reading UTF-8 text on stdin")
    args = parser.parse_args()
    player = args.player[1:] if args.player[:1] == ["--"] else args.player
    if not player:
        parser.error("supply the playback command after --")
    home = Path(os.environ.get("CODEX_HOME", Path.home() / ".codex")).absolute()
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    if args.follow_workspace:
        skill = args.follow_workspace
        if not skill.is_absolute() or not skill.is_file() or skill.name != "SKILL.md":
            parser.error("provide an absolute path to the installed voice SKILL.md")
        workspace(home, skill, player)
        return
    path = rollout(home, args.thread)
    if not path:
        parser.error(f"no local rollout for {args.thread}")
    with path.open("rb") as log:
        follow(log, player, args.thread)


if __name__ == "__main__":
    main()
