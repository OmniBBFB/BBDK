"""Check the WSL capture supervisor without touching the desktop or microphone."""
from io import BytesIO
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import voice


def child(output=b"", code=None):
    return Mock(stdout=BytesIO(output), poll=Mock(return_value=code))


class CaptureTests(unittest.TestCase):
    def setUp(self):
        home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.enterContext(patch.object(voice, "HOME", home))
        self.log = home / ".cache/bbdk-chat/capture.log"
        self.clock = self.enterContext(patch.object(voice.time, "monotonic", return_value=100))
        self.launch = self.enterContext(patch.object(voice, "launch_capture"))
        self.cfg = dict(thread=str(uuid4()), id="0123456789ab", startCapture=True)
        self.watch = voice.CaptureWatch(self.cfg)

    def tick(self, seconds=0):
        self.clock.return_value += seconds
        self.watch.tick()

    def until_restart(self, limit):
        before = self.launch.call_count
        for elapsed in range(limit + 1):
            self.tick(1 if elapsed else 0)
            if self.launch.call_count > before:
                return elapsed
        self.fail(f"capture still down after {limit} seconds")

    def test_opt_out_never_starts_capture(self):
        self.watch = voice.CaptureWatch(dict(self.cfg, startCapture=False))
        self.tick()
        self.tick(60)
        self.launch.assert_not_called()

    def test_busy_leaves_existing_owner_alone(self):
        other = child(b'{"event":"busy"}\n', 0)
        self.launch.return_value = other
        self.tick()
        self.tick(3)
        self.tick(120)
        self.launch.assert_called_once()
        other.kill.assert_not_called()
        other.terminate.assert_not_called()

    def test_recover_from_exit_without_duplicate_and_log_only_diagnostics(self):
        # WSL ignores SIGCHLD, so poll() can report zero even on failure.
        first = child(b'{"event":"exit","code":17,"reason":"audio","text":"private"}\n')
        self.launch.side_effect = [first, child()]
        self.tick()
        self.tick(3)
        self.tick(3)
        self.launch.assert_called_once()
        first.poll.return_value = 0
        self.until_restart(4)
        self.tick(120)
        self.assertEqual(self.launch.call_count, 2)
        report = self.log.read_text()
        self.assertIn("audio", report)
        self.assertIn("17", report)
        self.assertNotIn("private", report)
        self.assertEqual(self.log.stat().st_mode & 0o777, 0o600)

    def test_launch_failure_and_bad_output_do_not_leak(self):
        self.launch.side_effect = [OSError("private"), child(b"private\n", 1),
                                   child(b'{"event":"failed","reason":"private"}\n', 0), child()]
        self.tick()
        self.until_restart(4)
        self.until_restart(60)
        self.until_restart(60)
        self.assertNotIn("private", self.log.read_text())

    def test_repeated_empty_exits_back_off_and_stable_run_resets_delay(self):
        stable = child()
        self.launch.side_effect = [child(code=0) for _ in range(8)] + [stable, child()]
        self.tick()
        delays = [self.until_restart(60) for _ in range(8)]
        self.assertLessEqual(delays[0], 4)
        self.assertGreater(delays[-1], delays[0])
        self.tick(61)
        stable.poll.return_value = 0
        self.until_restart(4)
