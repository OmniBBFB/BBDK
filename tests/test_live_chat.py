import io
import json
import os
from pathlib import Path
import struct
import sys
import tempfile
from threading import Event
import time
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

with patch.dict(sys.modules, {"sounddevice": Mock(PortAudioError=OSError)}), \
        patch.object(sys, "path", [str(Path(__file__).resolve().parents[1] / "asr"), *sys.path]):
    import live_chat as live


THREAD = "abcd1234-1111-2222-3333-000000000000"


class VoicePreviewTest(unittest.TestCase):
    def setUp(self):
        self.buffer = bytearray(1024 * 1024)
        self.model = Mock()
        settings = live.worker.DictationSettings({"replacements": {"聽見": "收到"}}, raw=True)
        self.chat = live.LiveChat(THREAD.upper(), self.model, settings)
        with patch.object(live.mmap, "mmap", return_value=self.buffer) as mapping:
            self.chat.ready()
        mapping.assert_called_once_with(-1, len(self.buffer), tagname="Local\\BBDK.Voice." + THREAD)

    def snapshot(self):
        seq, length = struct.unpack_from("<II", self.buffer)
        self.assertGreater(seq, 0)
        self.assertEqual(seq % 2, 0)
        self.assertLessEqual(length, len(self.buffer) - 8)
        return json.loads(self.buffer[8:8 + length].decode("utf-8"))

    def test_ipc_sequence_utf8_and_cancel_erasure(self):
        self.assertEqual(self.snapshot(), dict(thread=THREAD, phase="idle", text="", startedAt=0))
        self.assertEqual(struct.unpack_from("<I", self.buffer)[0], 2)
        self.chat.status.publish("recording", "私人内容" * 500)
        self.assertEqual(self.snapshot()["text"], "私人内容" * 500)
        self.chat.status.publish("cancelled")
        self.assertEqual(struct.unpack_from("<I", self.buffer)[0], 6)
        self.assertNotIn("内容".encode(), self.buffer)
        self.assertEqual(self.snapshot()["text"], "")

    def wait_text(self, tick, pcm, expected):
        until = time.monotonic() + 2
        while time.monotonic() < until:
            tick(pcm)
            if self.snapshot()["text"] == expected:
                return
            time.sleep(.005)
        self.fail(f"expected {expected!r}, found {self.snapshot()}")

    def test_long_draft_is_revised_then_only_raw_final_is_sent_once(self):
        def mic(*args, on_tick):
            first = self.snapshot()
            self.assertEqual(first["phase"], "recording")
            self.assertGreater(first["startedAt"], 0)
            pcm = bytearray(24000)
            self.wait_text(on_tick, pcm, "前文临时")
            pcm.extend(bytes(3000))
            self.wait_text(on_tick, pcm, "前文更新")
            self.assertEqual(first["startedAt"], self.snapshot()["startedAt"])
            return pcm, False

        def window(model, settings, data, rate):
            if len(data) >= 24000:
                return [(0, 1, "前文"), (11, 11.5, "临时")]
            if len(data) == 7000:
                return [(1, 2, "更新")]
            return []

        self.model.transcribe.return_value = ([SimpleNamespace(text="聽見\n定稿")], None)
        hotkey = Mock()
        hotkey.pop_press.side_effect = [False, True, KeyboardInterrupt]
        with patch.object(live.talk, "recognize", side_effect=window), \
                patch.object(live.dictate, "record_while_held", mic), \
                patch("sys.stdin", io.StringIO('["sent", "聽見 定稿"]\n')), \
                patch("sys.stdout", io.StringIO()) as output, tempfile.TemporaryDirectory() as folder:
            with self.assertRaises(KeyboardInterrupt):
                live.dictate.listen(hotkey, "test", 1000, folder, live=self.chat)
            self.assertEqual([json.loads(msg) for msg in output.getvalue().splitlines()], ["聽見\n定稿"])
            self.assertEqual(self.snapshot()["phase"], "sent")
            self.assertEqual(self.snapshot()["text"], "聽見 定稿")
            self.assertEqual(list(Path(folder).iterdir()), [])
            self.model.transcribe.assert_called_once()

    def test_cancel_during_decode_suppresses_late_draft_and_raw(self):
        started = Event()
        saw_cancel = Event()

        def decode(*args):
            started.set()
            until = time.monotonic() + 2
            while time.monotonic() < until:
                if self.snapshot()["phase"] == "cancelled":
                    saw_cancel.set()
                    break
                time.sleep(.01)
            return [(0, .8, "晚到的草稿")]

        def cancel(*args, on_tick):
            on_tick(bytearray(4000))
            self.assertTrue(started.wait(2))
            return None

        with patch.object(live.talk, "recognize", decode), \
                patch.object(live.dictate, "record_while_held", cancel), \
                patch("sys.stdout", io.StringIO()) as output:
            self.assertIsNone(self.chat.record(Mock(), 1000))
            self.assertEqual(output.getvalue(), "")
        self.assertTrue(saw_cancel.is_set())
        self.assertEqual(self.snapshot()["phase"], "cancelled")
        self.assertEqual(self.snapshot()["text"], "")
        self.model.transcribe.assert_not_called()

    def test_draft_failure_preserves_unconfirmed_final_without_retry(self):
        fail = Event()

        def fail_decode(*args):
            fail.set()
            raise ValueError("preview unavailable")

        def mic(*args, on_tick):
            pcm = bytearray(4000)
            on_tick(pcm)
            self.assertTrue(fail.wait(2))
            return pcm, False

        self.model.transcribe.return_value = ([SimpleNamespace(text="定稿")], None)
        with patch.object(live.talk, "recognize", fail_decode), \
                patch.object(live.dictate, "record_while_held", mic), \
                patch("sys.stdin", io.StringIO('["unconfirmed", "定稿"]\n')), \
                patch("sys.stdout", io.StringIO()) as output:
            self.assertTrue(self.chat.record(Mock(), 1000))
            self.assertEqual(self.snapshot()["phase"], "recognizing")
            self.assertTrue(self.chat.deliver(__file__))
            self.assertEqual(self.snapshot()["phase"], "unconfirmed")
            self.assertEqual(self.snapshot()["text"], "定稿")
            self.assertEqual(len(output.getvalue().splitlines()), 1)

    def test_empty_and_failed_final_send_nothing(self):
        with patch("sys.stdout", io.StringIO()) as output:
            self.model.transcribe.return_value = ([], None)
            self.assertTrue(self.chat.deliver(__file__))
            self.assertEqual(self.snapshot()["phase"], "empty")
            self.model.transcribe.side_effect = RuntimeError("failed")
            self.assertTrue(self.chat.deliver(__file__))
            self.assertEqual(self.snapshot()["phase"], "error")
            self.assertEqual(output.getvalue(), "")

    def test_preview_converts_while_only_final_gets_sentence_punctuation(self):
        module = Mock()
        module.OpenCC.return_value.convert.side_effect = lambda s: s.replace("聽見", "听见")
        with patch.dict(os.environ, {"BBDK_CHAT_POSTPROCESS": "1"}), patch.dict(sys.modules, {"opencc": module}):
            self.chat.settings = live.worker.read_settings(chat=True)

        def mic(*args, on_tick):
            pcm = bytearray(4000)
            self.wait_text(on_tick, pcm, "现在听见了")
            return pcm, False

        self.model.transcribe.return_value = ([SimpleNamespace(text="现在聽見了")], None)
        with patch.object(live.talk, "recognize", return_value=[(0, 1, "现在聽見了")]), \
                patch.object(live.dictate, "record_while_held", mic), \
                patch("sys.stdin", io.StringIO('["sent", "现在听见了。"]\n')), \
                patch("sys.stdout", io.StringIO()) as output:
            self.chat.record(Mock(), 1000)
            self.assertEqual(output.getvalue(), "")
            self.assertTrue(self.chat.deliver(__file__))
            self.assertEqual([json.loads(line) for line in output.getvalue().splitlines()], ["现在听见了。"])
            self.assertEqual(self.snapshot()["text"], "现在听见了。")
            self.model.transcribe.return_value = ([], None)
            self.assertTrue(self.chat.deliver(__file__))
            self.assertEqual(self.snapshot()["phase"], "empty")
            self.assertEqual(len(output.getvalue().splitlines()), 1)
