"""The user's text and the BBDK routing information travel in separate fields."""

import json
import os
from pathlib import Path
import tempfile
import time
import unittest
from unittest.mock import patch
from uuid import uuid4

from chat.input import enqueue


class QueueDispatch(unittest.TestCase):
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
