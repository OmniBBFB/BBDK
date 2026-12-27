"""Run both BBDK tool entry points against a private, simulated voice request."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from uuid import uuid4

SCRIPT = Path(__file__).resolve().parents[1] / "plugins/bbdk/scripts/speak.py"


class SpeakTest(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.env = dict(os.environ, HOME=home.name, CODEX_THREAD_ID=str(uuid4()))
        self.thread = self.env["CODEX_THREAD_ID"]
        self.turn = str(uuid4())
        self.reply_id = uuid4().hex
        self.active = Path(home.name) / ".cache/bbdk-chat/active" / self.thread
        self.active.parent.mkdir(mode=0o700, parents=True)
        self.active.write_text(json.dumps({"reply_id": self.reply_id, "turn_id": self.turn}))
        self.request = Path(home.name) / ".cache/bbdk-chat/replies" / self.reply_id
        self.request.mkdir(parents=True, mode=0o700)
        self.owner = self.request / "thread"
        self.owner.write_text(self.env["CODEX_THREAD_ID"], encoding="utf-8")
        self.speech = self.request / "speech.txt"

    def cli(self, text, mode="--current"):
        return subprocess.run(
            [sys.executable, SCRIPT, mode],
            input=text.encode(), capture_output=True, env=self.env, timeout=5,
        )

    def mcp(self, *requests):
        data = "\n".join(r if isinstance(r, str) else json.dumps({"jsonrpc": "2.0", **r})
                         for r in requests) + "\n"
        result = subprocess.run(
            [sys.executable, SCRIPT, "--mcp"], input=data.encode(), capture_output=True,
            env=self.env, timeout=5, check=True,
        )
        self.assertNotIn(self.reply_id.encode(), result.stdout + result.stderr)
        self.assertEqual(result.stderr, b"")
        return [json.loads(line) for line in result.stdout.splitlines()]

    def call(self, **args):
        meta = {
            "threadId": self.thread,
            "x-codex-turn-metadata": {"thread_id": self.thread, "turn_id": self.turn, "turn_trigger": "queue"},
        }
        return {"id": "call", "method": "tools/call",
                "params": {"name": "speak", "arguments": args, "_meta": meta}}

    def test_discovery_and_optional_utterance(self):
        text = "代码已更新，三个检查都通过了。"
        del self.env["CODEX_THREAD_ID"]
        call = self.call(text=text)
        init, tools, ok, again = self.mcp(
            {"method": "initialize", "id": 0, "params": {"protocolVersion": "2025-06-18"}},
            {"method": "notifications/initialized"},
            {"method": "tools/list", "id": 1},
            call, self.call(text="再读一次。"),
        )
        self.assertEqual(init["id"], 0)
        self.assertEqual(init["result"]["protocolVersion"], "2025-06-18")
        self.assertIn("tools", init["result"]["capabilities"])
        tool, = tools["result"]["tools"]
        self.assertEqual(tool["name"], "speak")
        self.assertEqual(init["result"]["serverInfo"]["version"], "0.3.0")
        self.assertEqual(tool["inputSchema"]["required"], ["text"])
        self.assertEqual(list(tool["inputSchema"]["properties"]), ["text"])
        self.assertNotIn("reply_id", str(tool))
        self.assertFalse(ok["result"].get("isError"))
        self.assertEqual(ok["result"]["content"][0]["text"], "已提交播放。")
        self.assertTrue(again["result"]["isError"])
        self.assertNotIn(text, str(ok))
        self.assertEqual(self.speech.read_text(encoding="utf-8"), text)

    def test_bad_request_and_notifications_do_not_write(self):
        call = self.call(text="不应该提交。")
        del call["id"]
        parse, unknown, malformed, invalid, ping = self.mcp(
            "{", {"id": 1, "method": "speak"}, call,
            {**call, "id": None},
            self.call(text="不应该提交。", command="anything"),
            {"id": 2, "method": "ping"},
        )
        self.assertEqual(parse["error"]["code"], -32700)
        self.assertEqual(unknown["error"]["code"], -32601)
        self.assertEqual(malformed["error"]["code"], -32600)
        self.assertTrue(invalid["result"]["isError"])
        self.assertEqual(ping["result"], {})
        self.assertFalse(self.speech.exists())

    def test_invalid_text_leaves_request_silent(self):
        for bad in ["", "　 ", "a" * 121, "两\n句", "换\r行", "控\x00制", "a\u2028b", "a|b",
                    "[链接](example)", "https://example.org", "`echo hi`", "**完成**", None, 1]:
            with self.subTest(text=bad):
                result, = self.mcp(self.call(text=bad))
                self.assertTrue(result["result"]["isError"])
                self.assertFalse(self.speech.exists())

    def test_cli_accepts_one_line_and_never_overwrites(self):
        text = "好" * 120
        ok = self.cli("  " + text + " \n")
        self.assertEqual(ok.returncode, 0)
        self.assertNotIn(text.encode(), ok.stdout + ok.stderr)
        self.assertNotEqual(self.cli("再来一次").returncode, 0)
        self.assertEqual(self.speech.read_bytes(), text.encode())
        self.assertEqual(self.speech.stat().st_mode & 0o777, 0o600)
        self.assertCountEqual(self.request.iterdir(), [self.owner, self.speech])

    def test_only_one_concurrent_submitter_can_succeed(self):
        sentences = ["第一个短句。", "第二个短句。", "第三个短句。"]
        with ThreadPoolExecutor(max_workers=3) as pool:
            results = list(pool.map(self.cli, sentences))
        winner, = [text for text, result in zip(sentences, results) if result.returncode == 0]
        self.assertEqual(self.speech.read_text(encoding="utf-8"), winner)
        self.assertCountEqual(self.request.iterdir(), [self.owner, self.speech])

    def test_cli_does_not_accept_a_hidden_second_line(self):
        for text in ["第一句。\n第二句。", "一句。\n\n", "一句。" + " " * 1024 + "隐含内容"]:
            self.assertNotEqual(self.cli(text).returncode, 0)
            self.assertFalse(self.speech.exists())

    def test_direct_mcp_with_thread_only(self):
        call = self.call(text="今天到这里。")
        call["params"]["_meta"] = {"threadId": self.thread}
        result, = self.mcp(call)
        self.assertFalse(result["result"]["isError"])
        self.assertEqual(self.speech.read_text(), "今天到这里。")

    def test_no_ids_accepted_as_arguments(self):
        result, = self.mcp(self.call(reply_id=self.reply_id, text="跳过"))
        self.assertTrue(result["result"]["isError"])
        old = self.cli("私密内容", self.reply_id)
        self.assertNotEqual(old.returncode, 0)
        self.assertNotIn(self.reply_id.encode(), old.stderr + old.stdout)
        self.assertNotIn("私密内容".encode(), old.stderr + old.stdout)
        self.assertFalse(self.speech.exists())

    def test_mcp_requires_context_and_checks_turn(self):
        for meta in [
            None, {}, {"threadId": 1}, {"threadId": "../" + self.thread}, {"threadId": str(uuid4())},
            {"threadId": self.thread, "x-codex-turn-metadata": "bad"},
            {"threadId": self.thread, "x-codex-turn-metadata": {"thread_id": str(uuid4())}},
            {"threadId": self.thread, "x-codex-turn-metadata": {"turn_id": str(uuid4())}},
            {"threadId": self.thread, "x-codex-turn-metadata": {"turn_id": None}},
        ]:
            with self.subTest(meta=meta):
                call = self.call(text="跳过")
                call["params"]["_meta"] = meta
                result, = self.mcp(call)
                self.assertTrue(result["result"]["isError"])
                self.assertFalse(self.speech.exists())

    def test_cli_requires_current_thread(self):
        del self.env["CODEX_THREAD_ID"]
        self.assertNotEqual(self.cli("跳过").returncode, 0)
        self.env["CODEX_THREAD_ID"] = str(uuid4())
        self.assertNotEqual(self.cli("跳过").returncode, 0)
        self.assertFalse(self.speech.exists())

    def test_pending_request_without_active_voice_never_plays(self):
        self.active.unlink()
        self.assertNotEqual(self.cli("跳过").returncode, 0)
        result, = self.mcp(self.call(text="跳过"))
        self.assertTrue(result["result"]["isError"])
        self.assertFalse(self.speech.exists())

    def test_requires_fresh_request_and_matching_thread(self):
        self.owner.write_text("invalid")
        self.assertNotEqual(self.cli("跳过").returncode, 0)
        self.owner.write_text(str(uuid4()))
        self.assertNotEqual(self.cli("跳过").returncode, 0)
        self.owner.write_text(self.thread)
        old = time.time() - 86401
        os.utime(self.owner, (old, old))
        self.assertNotEqual(self.cli("跳过").returncode, 0)
        self.assertFalse(self.speech.exists())

    def test_invalid_or_redirected_active_slot_is_rejected(self):
        target = self.active.rename(self.active.with_name("redirected"))
        self.active.symlink_to(target)
        self.assertNotEqual(self.cli("跳过").returncode, 0)
        self.active.unlink()
        for invalid in [None, {}, {"reply_id": self.reply_id},
                        {"reply_id": "../" + self.reply_id, "turn_id": self.turn}]:
            self.active.write_text(json.dumps(invalid))
            self.assertNotEqual(self.cli("跳过").returncode, 0)
        self.assertFalse(self.speech.exists())

    def test_rejects_a_redirected_request_directory(self):
        target = self.request.rename(self.request.with_name("redirected"))
        self.request.symlink_to(target, target_is_directory=True)
        self.assertNotEqual(self.cli("跳过").returncode, 0)
        self.assertFalse(self.speech.exists())
