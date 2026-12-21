import io
import json
import os
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from asr import worker


class TextRoutingTest(unittest.TestCase):
    def test_same_config_raw_or_formatted(self):
        config = {"postprocess": True, "replacements": {"听见": "收到"}, "terms": ["BBDK"]}
        with patch.dict(sys.modules, {"opencc": None}):
            raw = worker.DictationSettings(config, raw=True)
            self.assertEqual(raw.correct("聽見?听见"), "聽見?听见")
            self.assertEqual(raw.prompt, "BBDK, 收到")
        module = Mock()
        module.OpenCC.return_value.convert.side_effect = lambda s: s.replace("聽見", "听见")
        with patch.dict(sys.modules, {"opencc": module}):
            normal = worker.DictationSettings(config)
            self.assertEqual(normal.correct("聽見?"), "收到？")
            self.assertEqual(normal.prompt, raw.prompt)

    def test_legacy_and_explicit_bypass(self):
        config = {"replacements": {"甲": "乙"}}
        self.assertEqual(worker.DictationSettings(config).correct("甲?"), "乙?")
        self.assertEqual(worker.DictationSettings(config, raw=True).correct("甲?"), "甲?")
        config["postprocess"] = False
        self.assertEqual(worker.DictationSettings(config).correct("甲?"), "甲?")
        for invalid in ("true", 1, None, {}):
            with self.assertRaisesRegex(ValueError, "postprocess"):
                worker.DictationSettings({"postprocess": invalid})

    def test_batch_applies_only_after_segments_join(self):
        model = Mock()
        model.transcribe.return_value = ([SimpleNamespace(text=s) for s in ("甲", "乙?")], None)
        for raw, expected in [(True, "甲乙?"), (False, "收到?")]:
            with patch.object(worker, "load_model", return_value=model), \
                 patch.object(worker, "read_settings", side_effect=lambda path, **kw:
                              worker.DictationSettings({"replacements": {"甲乙": "收到"}}, **kw)), \
                 patch.object(sys, "stdin", io.StringIO(json.dumps(__file__) + "\n")), \
                 patch.object(sys, "stdout", io.StringIO()) as output:
                self.assertEqual(worker.main(raw=raw), 0)
                self.assertEqual(json.loads(output.getvalue().splitlines()[1]), {"text": expected})

    def test_batch_chat_uses_opt_in_only_and_finishes_joined_text_once(self):
        model = Mock()
        model.transcribe.return_value = ([SimpleNamespace(text="我能聽"), SimpleNamespace(text="見今天的話")], None)
        module = Mock()
        module.OpenCC.return_value.convert.side_effect = lambda s: s.replace("聽見", "听见").replace("話", "话")
        config = {"replacements": {"听见": "知道", "知道": "确认"}}
        for flag, options, expected in [
            ("1", config, "我能知道今天的话。"),
            ("1", dict(config, postprocess=False), "我能聽見今天的話"),
            ("0", dict(config, postprocess=True), "我能聽見今天的話"),
        ]:
            with self.subTest(flag=flag, config=options), \
                    patch.dict(os.environ, {"BBDK_CHAT_POSTPROCESS": flag}), \
                    patch.dict(sys.modules, {"opencc": module}), \
                    patch.object(worker, "load_model", return_value=model), \
                    patch.object(worker, "read_settings", side_effect=lambda path, **kw:
                                 worker.DictationSettings(options, **kw)), \
                    patch("sys.stdin", io.StringIO(json.dumps(__file__) + "\n")), \
                    patch("sys.stdout", io.StringIO()) as output:
                self.assertEqual(worker.main(chat=True), 0)
                self.assertEqual([json.loads(x) for x in output.getvalue().splitlines()],
                                 [{"ready": True}, {"text": expected}])

    def test_chat_missing_dependency_falls_back_to_raw_without_affecting_dictation(self):
        with patch.dict(os.environ, {"BBDK_CHAT_POSTPROCESS": "1"}), \
                patch.dict(sys.modules, {"opencc": None}), patch("sys.stderr", io.StringIO()) as errors:
            self.assertEqual(worker.read_settings(chat=True).finalize("聽見"), "聽見")
            self.assertIn("OpenCC", errors.getvalue())
            self.assertEqual(worker.read_settings().finalize("聽見"), "聽見")
            self.assertEqual(worker.read_settings(raw=True).finalize("聽見"), "聽見")
            with self.assertRaises(ValueError):
                worker.DictationSettings({"postprocess": True})

    def test_chat_default_ignores_even_enabled_dictation_config(self):
        with patch.dict(os.environ, {}, clear=True), patch.dict(sys.modules, {"opencc": None}):
            config = {"postprocess": True, "replacements": {"聽見": "收到"}}
            self.assertEqual(worker.DictationSettings(config, chat=True).finalize("聽見?"), "聽見?")
