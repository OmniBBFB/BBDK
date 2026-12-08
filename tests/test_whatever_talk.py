import io
from pathlib import Path
from queue import Empty
import sys
from threading import Event
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import wave

with patch.object(sys, "path", [str(Path(__file__).resolve().parents[1] / "asr"), *sys.path]):
    import talk
    from worker import DictationSettings


class PacedBlocks:
    """Expose one new microphone block at a time to a deterministic recognizer."""
    def __init__(self, blocks):
        self.blocks = iter(blocks)

    def get(self):
        return next(self.blocks)

    def get_nowait(self):
        raise Empty


class WhateverTalkTest(unittest.TestCase):
    rate = 10

    def run_stream(self, blocks, decode, replacements=None):
        updates = []
        settings = DictationSettings({"replacements": replacements or {}})
        final = talk.transcribe_stream(
            PacedBlocks([*blocks, None]), Event(), self.rate, decode,
            lambda stable, draft: updates.append((stable, draft)), settings.correct,
        )
        return final, updates

    def test_preview_can_change_and_stop_flushes_short_tail(self):
        results = iter([
            [(0, 1, "今天"), (1, 1.5, "想")],
            [(0, 1, "今天"), (1, 2, "讲"), (2, 3, "一个")],
            [(0, 1, "今天"), (1, 2, "讲"), (2, 3, "一个"), (3, 3.1, "故事")],
        ])
        final, updates = self.run_stream([bytes(30), bytes(30), bytes(2)], lambda *_: next(results))
        self.assertEqual(updates, [("", "今天想"), ("", "今天讲一个")])
        self.assertEqual(final, "今天讲一个故事")

    def test_live_decoder_passes_native_pcm_and_uses_one_decoding_pass(self):
        pcm = b"\x07\x00\x08\x00"
        settings = DictationSettings({"language": "zh", "terms": ["BBDK"]})

        def transcribe(audio, **options):
            with wave.open(audio, "rb") as wav:
                self.assertEqual(wav.getframerate(), 44100)
                self.assertEqual(wav.readframes(2), pcm)
            self.assertEqual(options["task"], "transcribe")
            self.assertEqual(options["temperature"], 0.0)
            self.assertEqual(options["language"], "zh")
            self.assertEqual(options["initial_prompt"], "BBDK")
            segment = SimpleNamespace(start=0, end=0.1, text="好", words=None)
            return iter([segment]), None

        model = SimpleNamespace(transcribe=transcribe)
        self.assertEqual(talk.recognize(model, settings, pcm, 44100), [(0, 0.1, "好")])

    def test_long_speech_and_pause_keep_order_and_bounded_windows(self):
        # Each 16-bit sample identifies its timestamp. One mock word per second,
        # with a full minute of silence in the middle of a five-minute turn.
        durations = []

        def decode(pcm, rate):
            begin = int.from_bytes(pcm[:2], "little")
            frames = len(pcm) // 2
            durations.append(frames / rate)
            return [((i - begin) / rate, (i + rate - begin) / rate, f" {i // rate}")
                    for i in range(begin, begin + frames - rate + 1)
                    if i % rate == 0 and not 100 <= i // rate < 160]
        pcm = b"".join(i.to_bytes(2, "little") for i in range(self.rate * 300))
        for block_size in [30, 700]:  # includes inference lag with queued audio
            with self.subTest(block_size=block_size):
                final, updates = self.run_stream(
                    [pcm[i:i+block_size] for i in range(0, len(pcm), block_size)], decode)
                self.assertEqual(final.split(), [str(i) for i in range(300) if not 100 <= i < 160])
                self.assertTrue(any(stable for stable, _ in updates))
                self.assertLessEqual(max(durations), talk.WINDOW_SECONDS)

    def test_stable_phrase_retires_once_before_final_correction(self):
        results = iter([
            [(0, 1, "开头，"), (1, 1.5, "代")],
            [(0, 1, "开头，"), (1, 2, "代码")],
            [(0, 1, "代码"), (1, 2, "结束")],
        ])
        final, updates = self.run_stream([bytes(30), bytes(30), bytes(2)],
                                         lambda *_: next(results), {"代码": "Codex"})
        self.assertEqual(updates[-1], ("开头，", "Codex"))
        self.assertEqual(final, "开头，Codex结束")

    def test_empty_and_silent_turn(self):
        def silent(*_):
            return []
        self.assertEqual(self.run_stream([], silent), ("", []))
        self.assertEqual(self.run_stream([bytes(30)] * 20, silent)[0], "")

    def test_forced_cut_keeps_word_that_crosses_boundary(self):
        words = [(0, 2, "开头"), (8.5, 10.5, "边界词"), (10.5, 11.8, "结束")]
        self.assertEqual(talk.split_window(words, [], 12.0, True), (1, 8.5))

    def test_finalizing_clears_draft_and_suppresses_inflight_preview(self):
        with patch("sys.stderr", new=io.StringIO()) as output:
            captions = talk.Captions()
            captions.update("", "暂定")
            captions.stopped()
            captions.update("", "过期草稿")
        self.assertIn("正在定稿", output.getvalue())
        self.assertNotIn("过期草稿", output.getvalue())

    def test_capture_stops_on_second_press_and_drains_queued_audio(self):
        received = []

        class Stream:
            active = True

            def __init__(self, callback, **kwargs):
                self.callback = callback

            def __enter__(self):
                self.callback(b"\x01\x00", 1, None, None)
                return self

            def __exit__(self, *args):
                self.callback(b"\x02\x00", 1, None, None)

        class Hotkey:
            def pop_press(self):
                return True

        def decode(pcm, rate):
            received.append(pcm)
            return [(0, 0.2, "收尾")]

        with patch.dict(sys.modules, sounddevice=SimpleNamespace(RawInputStream=Stream)), \
             patch("sys.stderr", new=io.StringIO()):
            result = talk.record_turn(Hotkey(), self.rate, decode, DictationSettings({}), talk.Captions())
        self.assertEqual(result, "收尾")
        self.assertEqual(received, [b"\x01\x00\x02\x00"])
