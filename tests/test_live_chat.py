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
        self.chat = live.LiveChat(THREAD.upper(), live.worker.LoadedModel(self.model, "small"), settings)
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
        frame = self.snapshot()
        metrics = frame.pop("metrics")
        self.assertEqual(metrics["device"], "unknown")
        self.assertEqual(metrics["compute"], "unknown")
        self.assertEqual(metrics["history"], [])
        self.assertEqual(frame, dict(thread=THREAD, phase="idle", text="", startedAt=0))
        self.assertEqual(struct.unpack_from("<I", self.buffer)[0], 2)
        self.chat.status.publish("recording", "私人内容" * 500)
        self.assertEqual(self.snapshot()["text"], "私人内容" * 500)
        self.chat.status.publish("cancelled")
        self.assertEqual(struct.unpack_from("<I", self.buffer)[0], 6)
        self.assertNotIn("内容".encode(), self.buffer)
        self.assertEqual(self.snapshot()["text"], "")

    def test_metrics_never_displace_near_capacity_transcript(self):
        text = "x" * (len(self.buffer) - 150)
        self.chat.status.publish("draft", text)
        frame = self.snapshot()
        self.assertEqual(frame["phase"], "draft")
        self.assertEqual(frame["text"], text)
        self.assertNotIn("metrics", frame)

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


class WorkspaceCaptureTest(unittest.TestCase):
    def setUp(self):
        self.mapping = bytearray(live.CAPACITY)
        self.model = Mock()
        self.model.transcribe.return_value = ([SimpleNamespace(text="聽見")], None)
        settings = live.worker.DictationSettings({"replacements": {"聽見": "收到"}})
        self.chat = live.LiveChat(THREAD.upper(), live.worker.LoadedModel(self.model, "small"), settings)
        self.enterContext(patch.dict(os.environ, BBDK_CHAT_WORKSPACE="1"))
        self.enterContext(patch.object(live.mmap, "mmap", return_value=self.mapping))
        self.output = self.enterContext(patch("sys.stdout", io.StringIO()))
        self.chat.ready()

    def snapshot(self):
        _, length = struct.unpack_from("<II", self.mapping)
        event = json.loads(self.mapping[8:8 + length])
        self.assertIs(event["follow"], True)
        return event

    def test_hotkey_time_accounts_for_polling_delay_and_tick_wrap(self):
        api = Mock()

        def read(pointer, *_):
            pointer._obj.wParam = live.dictate.HOTKEY_ID
            pointer._obj.time = 0xfffffff8
            return True

        api.PeekMessageW.side_effect = read
        api.GetTickCount.return_value = 5
        with patch.object(live.dictate.ctypes, "WinDLL", create=True, return_value=api), \
                patch.object(time, "time_ns", return_value=1_000_000_000):
            key = live.dictate.Hotkey()
            self.assertTrue(key.pop_press())
            self.assertEqual(key.pressed_at(), 987)

    def test_only_postprocessed_final_sent_once_over_stdin(self):
        self.assertEqual(self.snapshot()["phase"], "idle")
        hotkey = Mock()
        hotkey.pressed_at.return_value = 1700000000123

        def runner(args, *, input, **kwargs):
            self.assertNotIn("收到", str(args))
            self.assertEqual(self.snapshot()["phase"], "sending")
            self.assertEqual(input.count(b"\n"), 1)
            message = json.loads(input)
            self.assertRegex(message["take"], "^[a-f0-9]{32}$")
            self.assertEqual(message["thread"], THREAD)
            self.assertEqual(message["text"], "收到")
            self.assertEqual(message["startedAt"], 1700000000123)
            return SimpleNamespace(returncode=0, stdout=json.dumps(
                {"take": message["take"], "phase": "sent"}).encode() + b"\n")

        with patch.object(live.dictate, "record_while_held", return_value=(b"pcm", False)), \
                patch.object(live.subprocess, "run", side_effect=runner) as run:
            self.chat.record(hotkey, 1000)
            self.assertEqual(self.snapshot()["phase"], "recognizing")
            run.assert_not_called()
            self.assertTrue(self.chat.deliver(__file__))
        self.assertEqual(self.output.getvalue(), "")
        run.assert_called_once()
        frame = self.snapshot()
        self.assertEqual(frame.pop("metrics")["history"][-1]["phase"], "sent")
        self.assertEqual(frame, dict(phase="sent", text="收到", startedAt=1700000000123,
                                     thread=THREAD, follow=True))

    def test_turbo_directory_stays_out_of_workspace_metrics(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "large-v3-turbo"
            source.mkdir()
            factory = Mock(return_value=self.model)
            with patch.dict(os.environ, BBDK_ASR_MODEL=str(source), BBDK_ASR_DEVICE="cpu"), \
                    patch.dict(sys.modules, faster_whisper=Mock(WhisperModel=factory)), \
                    patch.object(sys, "argv", ["live_chat.py", THREAD]), \
                    patch.object(live.dictate, "main", side_effect=lambda live: live.ready()):
                live.main()
            factory.assert_called_once_with(str(source), device="cpu", compute_type="int8",
                                            local_files_only=True)
            metrics = self.snapshot()["metrics"]
            self.assertEqual(metrics["model"], "large-v3-turbo")
            self.assertNotIn(folder, json.dumps(metrics))

    def test_metrics_represent_runtime_and_separate_preview_final_and_delivery(self):
        self.model.model = SimpleNamespace(device="cuda", compute_type="float16")
        loaded = live.worker.LoadedModel(self.model, "small")
        self.chat = live.LiveChat(THREAD, loaded, self.chat.settings, load_ms=930)
        self.chat.ready()
        idle = self.snapshot()["metrics"]
        self.assertGreater(idle["readyAt"], 0)
        self.assertEqual(idle, dict(v=1, pid=os.getpid(), model="small", device="cuda",
                                    compute="float16", fallback=None, readyAt=idle["readyAt"],
                                    loadMs=930, history=[]))
        with patch.object(live, "elapsed_ms", side_effect=[100, 152, 317, 320, 358]), \
                patch.object(live.dictate, "record_while_held", return_value=(bytes(4880), False)), \
                patch.object(live, "send_workspace", return_value="draft"):
            self.chat.record(Mock(pressed_at=lambda: 1010), 1000)
            self.assertEqual(self.snapshot()["metrics"]["history"], [])
            self.assertTrue(self.chat.deliver(__file__))
        metrics = self.snapshot()["metrics"]
        row, = metrics["history"]
        self.assertGreaterEqual(row["at"], idle["readyAt"])
        self.assertEqual(row, dict(phase="draft", at=row["at"], audioMs=2440, waitMs=52,
                                   finalMs=165, totalMs=217, deliveryMs=38))
        encoded = json.dumps(metrics, ensure_ascii=False)
        for secret in ("收到", "聽見", THREAD, __file__):
            self.assertNotIn(secret, encoded)

    def test_history_is_bounded_and_failed_takes_have_no_fake_timings(self):
        self.model.model = SimpleNamespace(device="cpu", compute_type="int8_float32")
        loaded = live.worker.LoadedModel(self.model, "small", "runtime")
        self.chat = live.LiveChat(THREAD, loaded, self.chat.settings)
        self.chat.ready()
        self.model.transcribe.side_effect = RuntimeError("secret path")
        with patch.object(live.dictate, "record_while_held", return_value=None):
            for i in range(20):
                self.chat.record(Mock(pressed_at=lambda: 1010), 1000)
        with patch.object(live.dictate, "record_while_held", return_value=(bytes(2000), False)):
            self.chat.record(Mock(pressed_at=lambda: 1011), 1000)
            self.chat.deliver(__file__)
        metrics = self.snapshot()["metrics"]
        self.assertEqual((metrics["device"], metrics["compute"], metrics["fallback"]),
                         ("cpu", "int8", "runtime"))
        self.assertNotIn("secret path", str(metrics))
        history = metrics["history"]
        self.assertEqual([r["phase"] for r in history], ["cancelled"] * 19 + ["error"])
        self.assertIsNone(history[-2]["audioMs"])
        self.assertIsNone(history[-2]["waitMs"])
        self.assertEqual(history[-1]["audioMs"], 1000)
        for row in history:
            for key in ("totalMs", "finalMs", "deliveryMs"):
                self.assertIsNone(row[key])

    def test_missing_preview_or_cancel_never_falls_back_to_pinned(self):
        with patch.object(live.subprocess, "run") as run, \
                patch.object(live.dictate, "record_while_held", return_value=None):
            self.assertIsNone(self.chat.record(Mock(pressed_at=lambda: 4321), 1000))
            self.assertEqual(self.snapshot()["phase"], "cancelled")
            self.chat.status.memory = None
            self.assertTrue(self.chat.deliver(__file__))
            run.assert_not_called()
        self.assertEqual(self.output.getvalue(), "")

    def test_unknown_ack_or_launch_error_no_retry_and_no_fallback(self):
        self.chat.status.started = 1700000000123
        for result, phase in [
            (FileNotFoundError(), "draft"),
            (live.subprocess.TimeoutExpired("wsl", 45), "unconfirmed"),
            (SimpleNamespace(returncode=0, stdout=b'{"take":"stale","phase":"sent"}\n'), "unconfirmed"),
            (SimpleNamespace(returncode=0, stdout=b"[]\n"), "unconfirmed"),
            (SimpleNamespace(returncode=0, stdout=b""), "unconfirmed"),
        ]:
            with self.subTest(result=result), patch.object(live.subprocess, "run", side_effect=[result]) as run:
                self.assertTrue(self.chat.deliver(__file__))
                run.assert_called_once()
                self.assertEqual(self.snapshot()["phase"], phase)
                self.assertEqual(self.snapshot()["text"], "收到")
                self.assertEqual(self.output.getvalue(), "")

    @unittest.skipUnless(sys.platform.startswith("linux"), "WSL socket integration")
    def test_real_socket_round_trip_no_receiver_and_lost_reply(self):
        import socket
        import subprocess
        from concurrent.futures import ThreadPoolExecutor

        native_run = subprocess.run
        with tempfile.TemporaryDirectory() as home:
            def launch(args, **kwargs):
                self.assertEqual(args[:3], ["wsl.exe", "--exec", "python3"])
                return native_run([sys.executable, *args[3:]], **kwargs)

            def respond(reply):
                with server.accept()[0] as client, client.makefile("rb") as reader:
                    msg = json.loads(reader.readline())
                    self.assertEqual(msg["text"], "收到")
                    if reply:
                        client.sendall((json.dumps({"take": msg["take"], "phase": reply}) + "\n").encode())

            self.chat.status.started = 1700000000123
            with patch.dict(os.environ, HOME=home), patch.object(live.subprocess, "run", side_effect=launch), \
                    socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server, ThreadPoolExecutor() as pool:
                self.assertTrue(self.chat.deliver(__file__))
                self.assertEqual(self.snapshot()["phase"], "draft")
                endpoint = Path(home) / ".cache/bbdk-chat" / (THREAD + ".workspace.sock")
                endpoint.parent.mkdir(parents=True)
                server.bind(str(endpoint))
                server.listen()
                server.settimeout(3)
                for reply in ("sent", "draft", None):
                    future = pool.submit(respond, reply)
                    self.assertTrue(self.chat.deliver(__file__))
                    future.result(timeout=4)
                    self.assertEqual(self.snapshot()["phase"], reply or "unconfirmed")
            self.assertEqual(self.output.getvalue(), "")
