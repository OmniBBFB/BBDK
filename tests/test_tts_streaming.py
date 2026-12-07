"""Sentence boundaries and playback lookahead for the Windows CosyVoice client."""
import sys
from pathlib import Path
from threading import Event
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "tts"))
import speak


class StreamingTests(unittest.TestCase):
    def test_quotes_numbers_and_line_breaks(self):
        text = "模型版本是 1.15。你问我“你是谁？”，我也问你“你是谁？”\nDone. Next!"
        self.assertEqual(list(speak.speech_segments(text)), [
            "模型版本是 1.15。", "你问我“你是谁？”，我也问你“你是谁？”", "Done.", "Next!",
        ])

    def test_long_unpunctuated_input_is_complete_and_bounded(self):
        text = "测试很长的一句话" * 70
        parts = list(speak.speech_segments(text))
        self.assertEqual("".join(parts), text)
        self.assertLessEqual(max(map(len, parts)), 160)

    def test_next_sentence_can_synthesize_while_first_is_playing(self):
        second_started, release_second = Event(), Event()

        def synthesize(state, text, speed):
            if text == "第二句。":
                second_started.set()
                if not release_second.wait(2):
                    raise TimeoutError("playback blocked the producer")
            return text

        with patch.object(speak, "generate_segment", synthesize):
            chunks = speak.cosy_chunks("第一句。第二句。最后一句。", {}, 1.15)
            try:
                self.assertEqual(next(chunks), "第一句。")
                self.assertTrue(second_started.wait(2))
            finally:
                release_second.set()
            self.assertEqual(list(chunks), ["第二句。", "最后一句。"])
