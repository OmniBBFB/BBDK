"""WSL bridge routing tests. Build SSH arguments without opening connections."""

import json
from pathlib import Path
import subprocess
import sys
import unittest
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import bridge


class BridgeRoutingTest(unittest.TestCase):
    def setUp(self):
        self.sockets = Path("/tmp/test-sockets")
        self.view = dict(id="000000000001", kind="native", host="work", cwd="~/some project")
        self.profile = dict(id=self.view["id"], host="work", thread=str(uuid4()), follow=True)

    def test_voice_id_does_not_reserve_or_resume_a_pane(self):
        for follow in (True, False):
            profile = dict(self.profile, follow=follow, cwd="~", autoOpen=True)
            with self.subTest(follow=follow):
                cmd = bridge.command(self.view, self.sockets, profile)
                self.assertTrue(cmd[-1].endswith("agent-done codex"))
                screen = bridge.command(dict(self.view, kind="codex"), self.sockets, profile)
                self.assertIn("screen -U", screen[-1])

    def test_voice_forwarding_and_control_path_depend_only_on_host(self):
        other_view = dict(self.view, id="000000000002")
        cmd = bridge.command(other_view, self.sockets, self.profile)
        self.assertEqual(cmd[cmd.index("-R") + 1], "127.0.0.1:2223:127.0.0.1:22")
        self.assertEqual(cmd[cmd.index("-S") + 1], str(bridge.voice.MASTER / "%C"))
        self.assertTrue(cmd[-1].endswith("agent-done codex"))

        other_host = bridge.command(dict(self.view, host="elsewhere"), self.sockets, self.profile)
        self.assertNotIn("-R", other_host)
        self.assertEqual(other_host[other_host.index("-S") + 1], str(self.sockets / "%C"))

    def test_explicit_native_resume_does_not_require_or_use_the_voice_profile(self):
        thread = str(uuid4())
        view = dict(self.view, resumeThread=thread)
        for profile in (None, self.profile, dict(self.profile, host="elsewhere")):
            with self.subTest(profile=profile):
                cmd = bridge.command(view, self.sockets, profile)
                self.assertTrue(cmd[-1].endswith("agent-done codex resume " + thread))

    def test_refuse_invalid_or_non_native_resume(self):
        thread = "01234567-89ab-4cde-8012-3456789abcde"
        for invalid in (None, False, 123, "", thread.upper(), thread.replace("-", ""),
                        "{" + thread + "}", thread + "\n", thread + "; echo bad"):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                bridge.command(dict(self.view, resumeThread=invalid), self.sockets)
        for kind in ("local", "shell", "codex"):
            with self.subTest(kind=kind), self.assertRaises(ValueError):
                bridge.command(dict(self.view, kind=kind, resumeThread=thread), self.sockets)

    def test_voice_request_without_configuration_has_a_response(self):
        request = dict(op="voiceInfo", id="000000000000")
        result = subprocess.run([sys.executable, bridge.__file__, "--no-voice"],
                                input=json.dumps(request) + "\n", text=True, capture_output=True,
                                check=True, timeout=5)
        self.assertEqual(json.loads(result.stdout)["op"], "voiceError")

    def test_screen_compatibility_quotes_project_directory(self):
        cmd = bridge.command(dict(self.view, kind="codex"), self.sockets)
        self.assertIn("screen -U -d -R -S ws-" + self.view["id"], cmd[-1])
        self.assertIn('cd -- "$HOME"/\'some project\'', cmd[-1])
        self.assertNotIn("-R", cmd)
        self.assertIn('tui.terminal_title=["status","thread-title"]', cmd[-1])
        shell = bridge.command(dict(self.view, kind="shell"), self.sockets)
        self.assertNotIn("terminal_title", shell[-1])

    def test_invalid_ssh_target_and_multiline_directory_are_rejected(self):
        for change in (dict(host=""), dict(host="-x"), dict(cwd="one\ntwo")):
            with self.subTest(change=change), self.assertRaises(ValueError):
                bridge.command(dict(self.view, **change), self.sockets)
