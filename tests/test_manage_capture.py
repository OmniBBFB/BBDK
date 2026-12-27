"""Check the Windows controller against synthetic state, without a live microphone."""

import json
import mmap
import os
from pathlib import Path
import struct
import subprocess
import tempfile
import unittest
from uuid import uuid4


@unittest.skipUnless(os.name == "nt", "requires Windows PowerShell and named memory maps")
class CaptureManagementTest(unittest.TestCase):
    def test_refuses_busy_stale_and_unsaved_takes_before_changing_settings(self):
        script = Path(__file__).resolve().parents[1] / "asr/manage.ps1"
        channel = str(uuid4())
        start = 1700000000123
        with tempfile.TemporaryDirectory() as folder, mmap.mmap(
            -1, 1048576, tagname="Local\\BBDK.Voice." + channel
        ) as mapping:
            for phase, offset, allow, notice in (
                ("recording", 0, False, "正在录音"),
                ("recognizing", 0, True, "正在录音"),
                ("sending", 0, True, "正在录音"),
                ("draft", 0, False, "未发送"),
                ("unconfirmed", 0, False, "未确认"),
                ("draft", 1, True, "已变化"),
            ):
                with self.subTest(phase=phase, offset=offset):
                    data = json.dumps({
                        "thread": channel, "phase": phase, "startedAt": start, "text": "private",
                        "metrics": {"v": 1, "pid": 888888, "readyAt": start - 10,
                                    "model": "large-v3-turbo", "device": "cuda", "compute": "float16"},
                    }).encode()
                    mapping[:8 + len(data)] = struct.pack("<II", 2, len(data)) + data
                    command = ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy",
                               "RemoteSigned", "-File", str(script), "-Channel", channel, "-Model", "small",
                               "-ExpectedPid", "888888", "-StartedAt", str(start + offset)]
                    if allow:
                        command.append("-AllowDraft")
                    run = subprocess.run(command, capture_output=True, encoding="utf-8-sig", timeout=12,
                                         env={**os.environ, "LOCALAPPDATA": folder}, check=True)
                    response = json.loads(run.stdout)
                    self.assertFalse(response["ok"])
                    self.assertIn(notice, response["message"])
                    self.assertNotIn("private", run.stdout + run.stderr)
                    self.assertFalse((Path(folder) / "bbdk/asr-model.txt").exists())
