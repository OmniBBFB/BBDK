"""Windows integration test for truncated multi-sentence CosyVoice replies.

Set BBDK_TEST_EXE to the build under test and provide its normal ASR/TTS environment.
"""
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest


@unittest.skipUnless(os.name == "nt" and os.environ.get("BBDK_TEST_EXE"), "requires Windows, CosyVoice and Whisper small")
class CosyVoiceCompleteness(unittest.TestCase):
    def test_quoted_riddle_reaches_the_final_question(self):
        exe = os.environ["BBDK_TEST_EXE"]
        text = "我住在山谷里，最爱学人说话。你问我“你是谁？”，我也问你“你是谁？”猜猜我是谁？"
        with tempfile.TemporaryDirectory() as folder:
            wav = Path(folder) / "riddle.wav"
            subprocess.run([exe, "speak", "--engine", "cosyvoice3", "--output", str(wav), "-"],
                           input=text.encode("utf-8"), check=True, timeout=180)
            heard = subprocess.check_output([exe, "transcribe", str(wav)], encoding="utf-8", timeout=120)
        words = re.sub(r"[^\w]", "", heard).translate(str.maketrans("學說話問誰", "学说话问谁"))
        self.assertRegex(words, r"山谷.*学人说话.*你问我.*我也问你.*猜.*我是谁", heard)


if __name__ == "__main__":
    unittest.main()
