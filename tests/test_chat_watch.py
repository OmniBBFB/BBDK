"""Exercise Codex's structured queue events and the separate speech channel."""

import io
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import time
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

from chat.input import enqueue, reserve
from chat.watch import VoiceTurn, follow


def event(kind, turn="A", **kwargs):
    return {"type": "event_msg", "payload": {"type": kind, "turn_id": turn, **kwargs}}


def complete(turn="A", **kwargs):
    return event("task_complete", turn, last_agent_message="完整回答\n| 表格 |", **kwargs)


class Playback(unittest.TestCase):
    def setUp(self):
        home = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, HOME=home))
        self.thread = uuid4()
        self.active = Path(home) / ".cache/bbdk-chat/active" / str(self.thread)

    def message(self, client_id=None, turn="A", *, skill=True, thread=None):
        content = [{"type": "text", "text": "试一下语音", "text_elements": []}]
        if skill:
            content.append({"type": "skill", "name": "bbdk:voice", "path": "/plugin/skills/voice/SKILL.md"})
        item = {"type": "UserMessage", "id": str(uuid4()), "content": content}
        if client_id is not None:
            item["client_id"] = client_id
        return event("item_completed", turn, thread_id=str(thread or self.thread), item=item)

    def voice(self, text=None, thread=None):
        ticket = reserve(thread or self.thread)
        if text is not None:
            (ticket / "speech.txt").write_bytes(text)
        return ticket

    def follow_events(self, *events, fail=False):
        log = io.BytesIO()

        def wait(seconds):
            if log.tell():
                raise StopIteration
            for item in events:
                log.write(json.dumps(item).encode() + b"\n")
            log.seek(0)

        with patch("chat.watch.time.sleep", side_effect=wait), patch("chat.watch.subprocess.run") as run:
            run.return_value = subprocess.CompletedProcess([], 0)
            if fail:
                run.side_effect = subprocess.TimeoutExpired("play", 60)
            with self.assertRaises(StopIteration):
                follow(log, ["play"], self.thread)
        return run

    def test_active_only_between_matching_message_and_completion(self):
        ticket = self.voice()
        voice = VoiceTurn(self.thread)
        voice.observe(event("task_started", root_turn_id="A"))
        self.assertFalse(self.active.exists())
        message = self.message(ticket.name)
        voice.observe(message)
        self.assertEqual(json.loads(self.active.read_text()), {"reply_id": ticket.name, "turn_id": "A"})
        self.assertEqual(self.active.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.active.parent.stat().st_mode & 0o777, 0o700)
        voice.observe(message)
        script = Path(__file__).resolve().parents[1] / "plugins/bbdk/scripts/speak.py"
        result = subprocess.run(
            [script, "--current"], input="简短的语音。", text=True, capture_output=True,
            env=dict(os.environ, CODEX_THREAD_ID=str(self.thread)), timeout=5, check=True,
        )
        self.assertNotIn("简短的语音。", result.stdout)
        self.assertEqual(voice.observe(complete()), "简短的语音。")
        self.assertFalse(ticket.exists())
        self.assertFalse(self.active.exists())
        self.assertIsNone(voice.observe(complete()))

    def test_only_separate_spoken_text_once_on_fast_completion(self):
        text = '测试结束，确认一下 "$HOME"。'.encode()
        ticket = self.voice(text)
        run = self.follow_events(
            event("task_started", root_turn_id="A"), self.message(ticket.name),
            {"type": "response_item", "payload": {"type": "message", "role": "user", "content": []}},
            event("task_started", "sub", root_turn_id="A"),
            self.message(turn="sub", skill=False), self.message(thread=uuid4(), skill=False),
            complete("sub", root_turn_id="A"), complete(), complete(),
        )
        run.assert_called_once()
        self.assertEqual(run.call_args.args[0], ["play"])
        self.assertEqual(run.call_args.kwargs["input"], text)
        self.assertGreater(run.call_args.kwargs["timeout"], 0)
        self.assertFalse(ticket.exists())

    def test_neither_message_text_nor_client_id_alone_routes_speech(self):
        ticket = self.voice(b"skip")
        old = {"type": "response_item", "payload": {"type": "message", "role": "user", "content": [
            {"type": "input_text", "text": f"[BBDK voice {ticket.name}]\n$bbdk:voice\n试一下语音"}]}}
        self.follow_events(event("task_started"), self.message(ticket.name, skill=False), old,
                           complete()).assert_not_called()
        self.assertTrue(ticket.exists())

    def test_missing_malformed_stale_or_foreign_requests_stay_silent(self):
        foreign = self.voice(b"skip", uuid4())
        stale = self.voice(b"skip")
        os.utime(stale / "thread", (0, 0))
        for client_id in (None, "../" + foreign.name, ["not an id"], uuid4().hex, foreign.name, stale.name):
            with self.subTest(client_id=client_id):
                self.follow_events(event("task_started"), self.message(client_id), complete()).assert_not_called()
        self.assertTrue(foreign.exists())

    def test_no_full_text_fallback_for_missing_or_invalid_speech(self):
        for text in (None, b"", b"  ", b"line\nline", b"line\rline", b"a" * 121, b"\xff"):
            with self.subTest(text=text):
                ticket = self.voice(text)
                self.follow_events(event("task_started"), self.message(ticket.name), complete()).assert_not_called()
                self.assertFalse(ticket.exists())

    def test_abort_replace_or_same_text_from_keyboard_clears_mapping(self):
        for change in (event("turn_aborted"), event("task_started", "B"), self.message(skill=False)):
            with self.subTest(change=change):
                ticket = self.voice(b"skip")
                voice = VoiceTurn(self.thread)
                voice.observe(event("task_started"))
                voice.observe(self.message(ticket.name))
                voice.observe(change)
                self.assertFalse(self.active.exists())
                self.assertFalse(ticket.exists())
                self.assertIsNone(voice.observe(complete()))
                self.assertIsNone(voice.observe(complete("B")))

    def test_submitted_speech_plays_without_waiting_for_completion(self):
        self.active.parent.mkdir(parents=True, mode=0o700)
        self.active.write_text("stale state")
        ticket = self.voice(b"skip")
        run = self.follow_events(event("task_started"), self.message(ticket.name))
        run.assert_called_once()
        self.assertEqual(run.call_args.kwargs["input"], b"skip")
        self.assertFalse(self.active.exists())
        self.assertFalse(ticket.exists())

    def test_timeout_does_not_replay(self):
        ticket = self.voice(b"brief")
        run = self.follow_events(event("task_started"), self.message(ticket.name), complete(), complete(), fail=True)
        run.assert_called_once()
        self.assertFalse(ticket.exists())

    def wait_for(self, predicate):
        end = time.monotonic() + 4
        while not predicate():
            if self.proc.poll() is not None:
                self.fail(self.proc.stderr.read().decode())
            if time.monotonic() > end:
                self.fail("watcher did not reach expected state")
            time.sleep(0.02)

    def start_workspace(self):
        self.folder = self.active.parent.parent
        self.socket = self.folder / "voice.sock"
        self.played = Path.home() / "played"
        self.skill = Path(__file__).resolve().parents[1] / "plugins/bbdk/skills/voice/SKILL.md"
        self.sessions = Path.home() / ".codex/sessions/2026/12/28"
        self.sessions.mkdir(parents=True)
        watch = Path(__file__).resolve().parents[1] / "chat/watch.py"
        self.proc = subprocess.Popen([
            sys.executable, watch, "--follow-workspace", self.skill, str(uuid4()), "--",
            sys.executable, "-c", "import sys; open(sys.argv[1],'ab').write(sys.stdin.buffer.read())", self.played,
        ], stderr=subprocess.PIPE, stdout=subprocess.DEVNULL, env=dict(os.environ, CODEX_HOME=str(Path.home() / ".codex")))
        self.addCleanup(self.proc.__exit__, None, None, None)
        self.addCleanup(self.proc.terminate)
        self.wait_for(self.socket.is_socket)
        self.assertEqual(self.socket.stat().st_mode & 0o777, 0o600)

    def register(self, thread):
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(2)
            client.connect(str(self.socket))
            client.sendall(json.dumps({"thread": str(thread)}).encode() + b"\n")
            with client.makefile("rb") as stream:
                response = stream.readline()
        if not response:
            return None
        answer = json.loads(response)
        self.assertEqual(answer["skill_path"], str(self.skill))
        self.assertRegex(answer["reply_id"], "^[0-9a-f]{32}$")
        return self.folder / "replies" / answer["reply_id"]

    def append(self, thread, *events):
        with (self.sessions / f"rollout-test-{thread}.jsonl").open("a") as log:
            for e in events:
                print(json.dumps(e), file=log)

    def test_workspace_registers_before_first_rollout_and_plays_before_reply(self):
        self.start_workspace()
        self.assertIsNone(self.register(self.thread.hex))
        ticket = self.register(self.thread)
        self.assertEqual((ticket / "thread").read_text(), str(self.thread))
        self.append(self.thread, event("task_started"), self.message(ticket.name))
        self.wait_for(self.active.exists)
        script = self.skill.parents[2] / "scripts/speak.py"
        for text, success in [("马上说。", True), ("不要再说。", False)]:
            attempt = subprocess.run([sys.executable, script, "--current"], input=text, text=True,
                                     env=dict(os.environ, CODEX_THREAD_ID=str(self.thread)), capture_output=True)
            self.assertEqual(attempt.returncode == 0, success)
            self.wait_for(lambda: self.played.exists() and self.played.stat().st_size > 0)
        self.append(self.thread, self.message(ticket.name), complete(), complete())
        self.wait_for(lambda: not ticket.exists())
        self.proc.terminate()
        self.proc.wait(timeout=4)
        self.assertFalse(self.socket.exists())
        self.assertEqual(self.played.read_text(), "马上说。")

    def test_unclaimed_reservations_cannot_block_or_displace_an_active_request(self):
        self.start_workspace()
        first = self.register(self.thread)
        self.append(self.thread, event("task_started"), self.message(first.name))
        self.wait_for(self.active.is_file)
        abandoned = [self.register(self.thread) for _ in range(32)]
        self.assertFalse(abandoned[0].exists())
        self.assertTrue(abandoned[-1].is_dir())
        (first / "speech.txt").write_text("保留当前语音", encoding="utf-8")
        self.wait_for(lambda: self.played.exists() and self.played.read_text() == "保留当前语音")

    def test_steer_mid_turn_ignores_history_and_other_threads(self):
        self.start_workspace()
        stale = self.voice(b"old")
        self.append(self.thread, event("task_started"), self.message(stale.name))
        a = self.register(self.thread)
        other = uuid4()
        b = self.register(other)
        self.append(self.thread, self.message(stale.name), self.message(a.name))
        self.append(other, event("task_started"), self.message(b.name, thread=other))
        second = self.active.parent / str(other)
        self.wait_for(lambda: self.active.exists() and second.exists())
        self.assertEqual(json.loads(self.active.read_text())["reply_id"], a.name)
        self.assertEqual(json.loads(second.read_text())["reply_id"], b.name)
        self.append(other, event("turn_aborted"))
        self.wait_for(lambda: not second.exists())
        self.assertFalse(b.exists())
        (a / "speech.txt").write_bytes(b"first")
        self.append(self.thread, complete())
        self.wait_for(lambda: self.played.exists() and self.played.read_bytes() == b"first")
        self.assertTrue(stale.exists())

    def test_input_uses_running_workspace_watcher(self):
        self.start_workspace()
        with patch("chat.input.connect_codex"), patch("chat.input.queue_voice", return_value="ok") as send:
            self.assertEqual(enqueue(self.thread, "跟随"), {"status": "queued", "detail": "ok"})
        ticket = send.call_args.args[2]
        self.append(self.thread, event("task_started"), self.message(ticket.name))
        self.wait_for(self.active.exists)
        self.append(self.thread, self.message(skill=False))
        self.wait_for(lambda: not self.active.exists())
        self.assertFalse(ticket.exists())
