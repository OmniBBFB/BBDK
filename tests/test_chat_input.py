"""Workstation regression tests for direct dispatch to a pinned Codex conversation."""
import subprocess
import unittest
from unittest.mock import patch
from uuid import UUID

from chat.input import enqueue


class QueueDispatch(unittest.TestCase):
    thread = UUID("00000000-0000-4000-8000-000000000001")

    @patch("chat.input.subprocess.run")
    def test_quoted_speech_is_one_message_in_the_pinned_thread(self, run):
        run.return_value = subprocess.CompletedProcess([], 0, "", "")
        message = '请保留换行符的写法和 "quoted"、$HOME、--resume。'
        self.assertEqual(enqueue(self.thread, message)["status"], "queued")
        self.assertEqual(run.call_args.args[0], [
            "codex", "queue", "--thread", str(self.thread), "--resume", "--message=" + message,
        ])

    @patch("chat.input.subprocess.run")
    def test_silence_and_uncertain_delivery_are_not_retried(self, run):
        self.assertEqual(enqueue(self.thread, " \t ")["status"], "error")
        run.assert_not_called()
        run.side_effect = subprocess.TimeoutExpired("codex", 20)
        self.assertEqual(enqueue(self.thread, "这句只发一次")["status"], "error")
        run.assert_called_once()
