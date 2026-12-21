"""Exercise Codex's structured queue events and the separate speech channel."""

import io
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

from chat.input import reserve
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

    def test_only_separate_spoken_text_once_when_root_finishes(self):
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

    def test_restart_and_shutdown_clear_active_mapping(self):
        self.active.parent.mkdir(parents=True, mode=0o700)
        self.active.write_text("stale state")
        ticket = self.voice(b"skip")
        self.follow_events(event("task_started"), self.message(ticket.name)).assert_not_called()
        self.assertFalse(self.active.exists())
        self.assertFalse(ticket.exists())

    def test_timeout_does_not_replay(self):
        ticket = self.voice(b"brief")
        run = self.follow_events(event("task_started"), self.message(ticket.name), complete(), complete(), fail=True)
        run.assert_called_once()
        self.assertFalse(ticket.exists())
