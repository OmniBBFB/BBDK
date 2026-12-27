"""The user's text and the BBDK routing information travel in separate fields."""

from collections import deque
import json
import os
from pathlib import Path
import select
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
from uuid import uuid4

from chat.input import endpoint, enqueue, submit


class QueueFixture(unittest.TestCase):
    def setUp(self):
        home = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, HOME=home))
        self.replies = Path(home) / ".cache/bbdk-chat/replies"
        self.thread = uuid4()
        self.connect = self.enterContext(patch("chat.input.connect_codex"))
        self.sock = self.connect.return_value.__enter__.return_value
        self.sock.recv.side_effect = self.reply
        self.loaded = True
        self.disabled = False
        self.refuse = None
        self.skill = "/plugins/bbdk/skills/voice/SKILL.md"

    def reply(self, timeout):
        msg = json.loads(self.sock.send.call_args.args[0])
        method, params = msg["method"], msg["params"]
        if method == self.refuse:
            raise TimeoutError
        if method == "thread/read":
            result = {"thread": {"cwd": "/project", "status": {"type": "idle" if self.loaded else "notLoaded"}}}
        elif method == "skills/list":
            result = {"data": [{"skills": [
                {"name": "voice", "path": "/unrelated"},
                {"name": "bbdk:voice", "enabled": not self.disabled, "path": self.skill},
            ]}]}
        elif method == "thread/queue/add":
            result = {"queuedSubmission": {"clientUserMessageId": params["clientUserMessageId"]}}
        else:
            result = {}
        return json.dumps({"id": msg["id"], "result": result})

    def calls(self, method):
        calls = (json.loads(args[0][0]) for args in self.sock.send.call_args_list)
        return [m["params"] for m in calls if m["method"] == method]


class QueueDispatch(QueueFixture):
    def test_only_exact_transcript_in_text_and_voice_skill_separate(self):
        text = '请保留换行符的写法和 "quoted"、$HOME、--resume。\n第二行。'
        self.assertEqual(enqueue(self.thread, text)["status"], "queued")
        queued, = self.calls("thread/queue/add")
        self.assertTrue(self.calls("initialize")[0]["capabilities"]["experimentalApi"])
        ticket, = self.replies.iterdir()
        self.assertEqual(queued, {
            "threadId": str(self.thread), "clientUserMessageId": ticket.name,
            "input": [{"type": "text", "text": text},
                      {"type": "skill", "name": "bbdk:voice", "path": self.skill}],
        })
        self.assertEqual(ticket.stat().st_mode & 0o777, 0o700)
        self.assertEqual(list(ticket.iterdir()), [ticket / "thread"])
        self.assertEqual((ticket / "thread").read_text(), str(self.thread))
        self.assertFalse(self.calls("thread/resume"))

    def test_disabled_skill_queues_just_the_original_without_speech(self):
        self.disabled = True
        result = enqueue(self.thread, "保留原话")
        self.assertEqual(result["status"], "queued")
        self.assertEqual(self.calls("thread/queue/add")[0]["input"], [{"type": "text", "text": "保留原话"}])
        self.assertFalse(list(self.replies.iterdir()))

    def test_silence_and_uncertain_delivery_are_not_retried(self):
        for text in (" \t ", None):
            self.assertEqual(enqueue(self.thread, text)["status"], "error")
        self.connect.assert_not_called()
        self.assertFalse(self.replies.exists())
        self.refuse = "thread/queue/add"
        self.assertEqual(enqueue(self.thread, "这句只发一次")["status"], "error")
        self.assertEqual(len(self.calls("thread/queue/add")), 1)
        self.assertFalse(list(self.replies.iterdir()))

    def test_resume_failure_preserves_accepted_submission(self):
        self.loaded = False
        self.refuse = "thread/resume"
        result = enqueue(self.thread, "等我确认")
        self.assertEqual(result["status"], "queued")
        self.assertIn("恢复", result["detail"])
        self.assertEqual(len(self.calls("thread/queue/add")), 1)
        self.assertEqual(len(list(self.replies.iterdir())), 1)

    def test_stale_cleanup_is_thread_scoped(self):
        other = uuid4()
        enqueue(self.thread, "旧的")
        enqueue(other, "另一会话")
        past = time.time() - 90000
        for ticket in self.replies.iterdir():
            (ticket / "speech.txt").write_text("之前的口播")
            os.utime(ticket, (past, past))
        enqueue(self.thread, "新的")
        enqueue(self.thread, "保留刚才的")
        self.assertCountEqual(
            [(p / "thread").read_text() for p in self.replies.iterdir()],
            [str(other), str(self.thread), str(self.thread)],
        )


class WorkspaceRelay(QueueFixture):
    def setUp(self):
        super().setUp()
        self.seen = deque(maxlen=128)
        self.anchor = uuid4()
        self.packet = {"pane": "123456789abc", "thread": str(self.thread),
                       "take": uuid4().hex, "text": '跟随会话 "$()"\n再说一句'}
        self.owner = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(15)"],
                                      env=dict(os.environ, WORKSPACE_VIEW="WS-" + self.packet["pane"]))
        self.addCleanup(self.owner.wait, 5)
        self.addCleanup(self.owner.terminate)
        ticks = Path(f"/proc/{self.owner.pid}/stat").read_text().rsplit(")", 1)[1].split()[19]
        self.view = dict(active=True, owner_pid=self.owner.pid, owner_start_ticks=ticks)
        self.bin = Path.home() / ".local/bin/agent-done"
        self.bin.parent.mkdir(parents=True)
        self.bin.write_text('#!/bin/sh\ncat "$HOME/views.json"\n')
        self.bin.chmod(0o700)
        self.views(self.view)

    def views(self, *views):
        data = {"sessions": [{"id": str(self.thread), "views": views}]}
        (Path.home() / "views.json").write_text(json.dumps(data))

    def deliver(self, **updates):
        packet = {**self.packet, **updates}
        return submit(self.anchor, json.dumps(packet).encode(), self.seen)

    def test_pinned_string_and_disabled_structured_message(self):
        disabled = submit(self.anchor, json.dumps(self.packet).encode(), None)
        self.assertEqual(disabled["status"], "rejected")
        self.assertEqual(disabled["take"], self.packet["take"])
        self.connect.assert_not_called()
        for seen in (None, self.seen):
            ack = submit(self.anchor, json.dumps("老版本").encode(), seen)
            self.assertEqual(ack["status"], "queued")
        self.assertEqual([c["threadId"] for c in self.calls("thread/queue/add")], [str(self.anchor)] * 2)

    def test_live_view_gets_one_ticket_even_after_replay(self):
        first = self.deliver()
        self.assertEqual(first["status"], "queued")
        self.assertEqual(first["take"], self.packet["take"])
        self.assertEqual(self.deliver()["status"], "error")
        queued, = self.calls("thread/queue/add")
        self.assertEqual(queued["threadId"], str(self.thread))
        self.assertEqual(queued["input"][0]["text"], self.packet["text"])
        ticket, = self.replies.iterdir()
        self.assertEqual((ticket / "thread").read_text(), str(self.thread))

    def test_failed_preflight_is_definitely_unsent(self):
        self.refuse = "thread/read"
        self.assertEqual(self.deliver()["status"], "rejected")
        self.assertFalse(self.calls("thread/queue/add"))

    def test_late_disconnect_does_not_lose_receipt(self):
        self.connect.return_value.__exit__.side_effect = ConnectionError
        self.assertEqual(self.deliver()["status"], "queued")
        self.assertEqual(len(self.calls("thread/queue/add")), 1)
        self.assertEqual(len(list(self.replies.iterdir())), 1)

    def test_unknown_delivery_is_not_retried(self):
        self.refuse = "thread/queue/add"
        self.assertEqual(self.deliver()["status"], "error")
        self.assertEqual(self.deliver()["status"], "error")
        self.assertEqual(len(self.calls("thread/queue/add")), 1)

    def test_malformed_or_mismatched_route_never_falls_back(self):
        for changes in (dict(thread=str(self.anchor)), dict(thread=self.thread.hex),
                        dict(thread=str(self.thread).upper()), dict(pane="111111111111"),
                        dict(pane="123456789ABC"), dict(take=42), dict(extra="value"),
                        dict(text=[]), dict(text="  "), dict(thread=None)):
            with self.subTest(changes=changes):
                self.assertEqual(self.deliver(**{"take": uuid4().hex, **changes})["status"], "rejected")
        for line in (b'[]', b'{', b'\xff', b'{"thread":"a","thread":"b"}', b'" "'):
            self.assertEqual(submit(self.anchor, line, self.seen)["status"], "rejected")
        self.connect.assert_not_called()

    def test_stale_missing_or_ambiguous_view_is_rejected(self):
        for views in ([], [dict(self.view, active=False)],
                      [dict(self.view, owner_start_ticks="0")], [self.view, self.view]):
            self.views(*views)
            self.assertEqual(self.deliver(take=uuid4().hex)["status"], "rejected")
        self.bin.unlink()
        self.assertEqual(self.deliver(take=uuid4().hex)["status"], "rejected")
        self.connect.assert_not_called()

    def test_session_removed_during_codex_handshake_never_queues(self):
        def reply(timeout):
            self.views()
            return self.reply(timeout)
        self.sock.recv.side_effect = reply
        self.assertEqual(self.deliver()["status"], "rejected")
        self.assertFalse(self.calls("thread/queue/add"))

    def test_real_unix_socket_roundtrip(self):
        relay = subprocess.Popen([sys.executable, str(Path(__file__).parents[1] / "chat/input.py"),
                                  "relay", str(self.anchor)], stdin=subprocess.PIPE,
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.addCleanup(relay.__exit__, None, None, None)
        self.addCleanup(relay.terminate)
        self.assertTrue(select.select([relay.stderr], [], [], 3)[0])
        self.assertEqual(relay.stderr.readline().strip(), b"Voice input connected")
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(3)
            client.connect(str(endpoint(self.anchor)))
            client.sendall(json.dumps(self.packet, ensure_ascii=False).encode() + b"\n")
            self.assertTrue(select.select([relay.stdout], [], [], 3)[0])
            reply = submit(self.anchor, relay.stdout.readline(), self.seen)
            relay.stdin.write(json.dumps(reply).encode() + b"\n")
            relay.stdin.flush()
            with client.makefile("rb") as response:
                ack = json.loads(response.readline())
        self.assertEqual((ack["status"], ack["take"]), ("queued", self.packet["take"]))
