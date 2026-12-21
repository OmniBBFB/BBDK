import io
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

with patch.dict(sys.modules, {"sounddevice": Mock(PortAudioError=OSError)}):
    from asr import dictate


class CancelRecordingTests(unittest.TestCase):
    def setUp(self):
        self.api = Mock()
        with patch.object(dictate.ctypes, "WinDLL", create=True, return_value=self.api):
            self.hotkey = dictate.Hotkey()
        self.keys = {dictate.VK_MENU, dictate.VK_X}
        self.pending = []
        self.api.GetAsyncKeyState.side_effect = lambda key: 0x8000 if key in self.keys else 0
        self.api.PeekMessageW.side_effect = self.peek
        stream = patch.object(dictate.sd, "RawInputStream")
        self.stream = stream.start()
        self.addCleanup(stream.stop)

    def peek(self, pointer, *args):
        if not self.pending:
            return False
        pointer._obj.wParam = self.pending.pop(0)
        return True

    def test_short_c_tap_and_release_between_polls_cancel(self):
        def tap(*_):
            self.pending.extend([1, 2])
            self.keys.clear()

        with patch.object(dictate.time, "sleep", tap):
            self.assertIsNone(dictate.record_while_held(self.hotkey, 16000, None, None))
        self.stream.return_value.__exit__.assert_called_once()
        self.api.UnregisterHotKey.assert_called_once_with(None, 2)

    def test_y_does_not_cancel_recording(self):
        def release(_):
            self.keys.discard(dictate.VK_X)

        self.keys.add(ord("Y"))
        with patch.object(dictate.time, "sleep", release):
            self.assertIsNotNone(dictate.record_while_held(self.hotkey, 16000, None, None))
        self.api.RegisterHotKey.assert_called_once_with(
            None, dictate.CANCEL_ID, dictate.MOD_ALT | dictate.MOD_NOREPEAT, ord("C")
        )

    def test_ignore_other_hotkey_id(self):
        self.pending.append(2)
        self.assertFalse(self.hotkey.pop_press())
        self.pending.append(1)
        self.assertTrue(self.hotkey.pop_press())

    def test_conflict_rejects_take_before_recording(self):
        self.api.RegisterHotKey.return_value = False
        self.keys.clear()
        with self.assertRaisesRegex(RuntimeError, "Alt.*C"):
            dictate.record_while_held(self.hotkey, 16000, None, None)
        self.stream.assert_not_called()
        self.api.UnregisterHotKey.assert_not_called()

    def test_cancel_then_next_take_only_sends_second(self):
        notices = []
        output = io.StringIO()

        def notice(text):
            notices.append(text)
            self.assertLess(len(notices), 12)
            if text.startswith("听写就绪"):
                self.keys.add(dictate.VK_X)
                self.pending.append(1)

        def open_stream(callback, **kwargs):
            callback(b"\x01\x02", 1, None, None)
            if self.stream.call_count == 1:
                self.keys.add(ord("C"))
            else:
                self.pending.append(1)
                self.keys.discard(dictate.VK_X)
            return self.stream.return_value

        def release(*_):
            self.assertIn("已取消", notices[-1])
            self.keys.difference_update({ord("C"), dictate.VK_X})

        self.stream.side_effect = open_stream
        with tempfile.TemporaryDirectory() as folder, patch.object(dictate, "notice", notice), \
                patch.object(dictate.time, "sleep", release), patch("sys.stdout", output), \
                patch("sys.stdin", io.StringIO()), patch.object(dictate.wave, "open") as write:
            dictate.listen(self.hotkey, "test", 16000, folder)
        self.assertEqual(self.stream.call_count, 2)
        self.assertEqual(write.call_count, 1)
        self.assertEqual(len(output.getvalue().splitlines()), 1)
        self.assertEqual(sum(s.startswith("识别中") for s in notices), 1)
