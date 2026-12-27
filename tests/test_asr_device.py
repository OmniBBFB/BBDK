import io
import os
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

from asr.worker import LoadedModel, load_model, load_model_with_fallback


class AsrDeviceTest(unittest.TestCase):
    def setUp(self):
        self.cpu = Mock()
        self.gpu = Mock()
        self.cuda_count = Mock(return_value=1)
        self.create = Mock(side_effect=lambda *args, device, **kwargs:
                           self.gpu if device == "cuda" else self.cpu)
        self.stderr = io.StringIO()
        for context in (
            patch.dict(os.environ, {"BBDK_ASR_DEVICE": "auto"}),
            patch.dict(sys.modules, {
                "faster_whisper": Mock(WhisperModel=self.create),
                "ctranslate2": Mock(get_cuda_device_count=self.cuda_count),
                "numpy": Mock(),
            }),
            patch("sys.stderr", self.stderr),
        ):
            context.start()
            self.addCleanup(context.stop)
        os.environ.pop("BBDK_ASR_MODEL", None)

    def test_default_and_explicit_cpu_do_not_probe_cuda(self):
        for device in (None, "cpu"):
            if device is None:
                os.environ.pop("BBDK_ASR_DEVICE")
            else:
                os.environ["BBDK_ASR_DEVICE"] = device
            self.assertIs(load_model(), self.cpu)
            self.create.assert_called_with("small", device="cpu", compute_type="int8",
                                           local_files_only=True)
        self.cuda_count.assert_not_called()
        self.cpu.transcribe.assert_not_called()

    def test_auto_warms_up_and_consumes_gpu_segments_before_ready(self):
        segments = iter(["ignored"])
        self.gpu.transcribe.return_value = segments, None
        self.assertIs(load_model(), self.gpu)
        self.create.assert_called_once_with("small", device="cuda", compute_type="float16",
                                            local_files_only=True)
        self.assertFalse(self.gpu.transcribe.call_args.kwargs["vad_filter"])
        self.assertEqual(list(segments), [])
        self.assertIn("CUDA", self.stderr.getvalue())

    def test_turbo_stays_offline_on_gpu_and_cpu_fallback(self):
        os.environ["BBDK_ASR_MODEL"] = "large-v3-turbo"
        self.gpu.transcribe.return_value = ([], None)
        self.assertIs(load_model(), self.gpu)
        self.create.assert_called_once_with("large-v3-turbo", device="cuda", compute_type="float16",
                                            local_files_only=True)
        self.gpu.transcribe.side_effect = RuntimeError("CUDA unavailable")
        loaded = load_model_with_fallback()
        self.assertIs(loaded.model, self.cpu)
        self.assertEqual(loaded.name, "large-v3-turbo")
        self.assertEqual(loaded.fallback, "cuda_init")
        self.create.assert_called_with("large-v3-turbo", device="cpu", compute_type="int8",
                                       local_files_only=True)

    def test_invalid_model_is_rejected_before_loading(self):
        with tempfile.TemporaryDirectory() as folder:
            for value in ("", "turbo", "./large-v3-turbo", folder, str(Path(folder) / "large-v3-turbo")):
                os.environ["BBDK_ASR_MODEL"] = value
                with self.subTest(value=value), self.assertRaisesRegex(ValueError, "BBDK_ASR_MODEL"):
                    load_model()
        self.create.assert_not_called()

    def test_auto_skips_gpu_when_no_device(self):
        self.cuda_count.return_value = 0
        self.assertIs(load_model(), self.cpu)
        self.assertEqual(self.create.call_count, 1)
        self.assertIn("CPU", self.stderr.getvalue())

    def test_auto_falls_back_if_model_fails_to_load(self):
        self.create.side_effect = [RuntimeError("CUDA unavailable"), self.cpu]
        self.assertIs(load_model(), self.cpu)
        self.assertIn("CUDA unavailable", self.stderr.getvalue())

    def test_fallback_only_reports_sanitized_categories(self):
        self.gpu.transcribe.return_value = ([], None)
        self.assertEqual(load_model_with_fallback(), LoadedModel(self.gpu, "small"))
        self.cuda_count.return_value = 0
        self.assertEqual(load_model_with_fallback(), LoadedModel(self.cpu, "small", "no_device"))
        self.cuda_count.return_value = 1
        for detail, category in (("out of memory", "out_of_memory"),
                                 ("private/cublas64_12.dll", "runtime"),
                                 ("CUDA unavailable", "cuda_init")):
            self.gpu.transcribe.side_effect = RuntimeError(detail)
            self.assertEqual(load_model_with_fallback(), LoadedModel(self.cpu, "small", category))
        os.environ["BBDK_ASR_DEVICE"] = "cpu"
        self.assertEqual(load_model_with_fallback(), LoadedModel(self.cpu, "small"))

    def test_bad_device_name_is_rejected(self):
        os.environ["BBDK_ASR_DEVICE"] = "typo"
        with self.assertRaisesRegex(ValueError, "BBDK_ASR_DEVICE"):
            load_model()
        self.create.assert_not_called()

    def test_missing_cuda_library_during_lazy_inference_uses_cpu(self):
        def segments():
            yield "ignored"
            raise RuntimeError("cublas64_12.dll missing")

        self.gpu.transcribe.return_value = segments(), None
        self.assertIs(load_model(), self.cpu)
        self.assertIn("cublas64_12.dll", self.stderr.getvalue())
        self.assertIn("CPU", self.stderr.getvalue())
