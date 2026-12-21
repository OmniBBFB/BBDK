import sys
import unittest
from unittest.mock import Mock, patch

from asr.postprocess import TextPostprocessor, punctuate_chinese


class TextPostprocessorTest(unittest.TestCase):
    def test_dictionary_only_without_opencc(self):
        with patch.dict(sys.modules, {"opencc": None}):
            process = TextPostprocessor({"甲": "短", "甲乙": "丙", "丙": "丁", "C++": "语言"})
            self.assertEqual(process("聽,甲乙和丙! C++"), "聽,丙和丁! 语言")
            self.assertEqual(TextPostprocessor({})("聽,見?"), "聽,見?")

    def test_dictionary_respects_identifiers_and_paths(self):
        process = TextPostprocessor({"错": "对"})
        protected = r"a错 错A _错 错.abc 错::类 /错 错\目录 错-1"
        self.assertEqual(process(protected + " 中文错."), protected + " 中文对.")

    def test_missing_dependency(self):
        with patch.dict(sys.modules, {"opencc": None}):
            with self.assertRaisesRegex(ValueError, "pip install opencc"):
                TextPostprocessor({}, normalize=True)

    def test_conversion_then_punctuation_then_terms(self):
        module = Mock()
        module.OpenCC.return_value.convert.side_effect = lambda s: s.replace("聽", "听")
        with patch.dict(sys.modules, {"opencc": module}):
            process = TextPostprocessor({"听，见": "听见"}, normalize=True)
            self.assertEqual(process("聽,见嗎?"), "听见嗎？")
            self.assertEqual(process("你好!好的. 这句没有标点"), "你好！好的。 这句没有标点")
            module.OpenCC.assert_called_once_with("t2s")

    def test_preserve_technical_tokens(self):
        module = Mock()
        module.OpenCC.return_value.convert.side_effect = lambda s: s.replace("聽", "听")
        with patch.dict(sys.modules, {"opencc": module}):
            process = TextPostprocessor({}, normalize=True)
            technical = r"3.14 main.py 中文.json https://example.org/聽?中文=一 C:\聽\甲,乙 /聽/甲,乙"
            self.assertEqual(process(technical), technical)


class ChatPunctuationTest(unittest.TestCase):
    def test_complete_chinese_utterances(self):
        cases = {
            "我说了一大段话然后我想看看前面说了什么": "我说了一大段话，然后我想看看前面说了什么。",
            "你好 能听到吗": "你好，能听到吗？",
            "你好能听到吗": "你好，能听到吗？",
            "为什么没生效？我来查一下": "为什么没生效？我来查一下。",
            "请解释一下。为什么没生效": "请解释一下。为什么没生效？",
            "中文输入没有标点怎么办": "中文输入没有标点怎么办？",
            "我想试试语音输入 可以吗": "我想试试语音输入，可以吗？",
            "  你能听见吗  ": "  你能听见吗？  ",
            "现在能看见吗？": "现在能看见吗？",
            "为什么还没生效": "为什么还没生效？",
            "我之所以这么做是为了省时间": "我之所以这么做是为了省时间。",
            "我想在 Codex 里面试试看": "我想在 Codex 里面试试看。",
            "检查一下 3.14 这个版本": "检查一下 3.14 这个版本。",
        }
        for raw, expected in cases.items():
            with self.subTest(raw=raw):
                self.assertEqual(punctuate_chinese(raw), expected)
                self.assertEqual(punctuate_chinese(expected), expected)

    def test_no_new_marks_in_commands_paths_english_or_existing_punctuation(self):
        for text in ("", "  ", "hello world", "原来如此！", "你好，能听到吗？", "版本 v0.2.0",
                     "git commit -m 测试", "echo 你好 然后执行", "main.py", "中文.json",
                     "https://example.org/下载然后更新", r"C:\目录\中文", "/tmp/中文",
                     "请看 `打印然后退出`", "foo=你好", "重试次数 3", "data.中文", "Set-Location 项目目录"):
            with self.subTest(text=text):
                self.assertEqual(punctuate_chinese(text), text)

    def test_basic_postprocessing_does_not_add_sentence_marks(self):
        module = Mock()
        module.OpenCC.return_value.convert.side_effect = lambda s: s
        with patch.dict(sys.modules, {"opencc": module}):
            normalize = TextPostprocessor({}, normalize=True)
            self.assertEqual(normalize("你好 能听到吗"), "你好 能听到吗")
