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
        self.pin = dict(self.view, thread=str(uuid4()))

    def test_only_pinned_view_resumes_the_voice_thread(self):
        bound = bridge.command(self.view, self.sockets, self.pin)
        self.assertIn("-R", bound)
        self.assertTrue(bound[-1].endswith("agent-done codex resume " + self.pin["thread"]))

        other_view = dict(self.view, id="000000000002")
        new = bridge.command(other_view, self.sockets, self.pin)
        self.assertTrue(new[-1].endswith("agent-done codex"))

        other_host = bridge.command(dict(other_view, host="elsewhere"), self.sockets, self.pin)
        self.assertNotIn("-R", other_host)

    def test_voice_request_without_configuration_has_a_response(self):
        request = dict(op="voiceInfo", id="000000000000")
        result = subprocess.run([sys.executable, bridge.__file__, "--no-voice"],
                                input=json.dumps(request) + "\n", text=True, capture_output=True,
                                check=True, timeout=5)
        self.assertEqual(json.loads(result.stdout)["op"], "voiceError")

    def test_pinned_id_rejects_changed_target(self):
        for change in (dict(host="elsewhere"), dict(cwd="~"), dict(kind="codex")):
            with self.subTest(change=change), self.assertRaises(ValueError):
                bridge.command(dict(self.view, **change), self.sockets, self.pin)

    def test_screen_compatibility_quotes_project_directory(self):
        cmd = bridge.command(dict(self.view, kind="codex"), self.sockets)
        self.assertIn("screen -U -d -R -S ws-" + self.view["id"], cmd[-1])
        self.assertIn('cd -- "$HOME"/\'some project\'', cmd[-1])
        self.assertNotIn("-R", cmd)

    def test_invalid_ssh_target_and_multiline_directory_are_rejected(self):
        for change in (dict(host=""), dict(host="-x"), dict(cwd="one\ntwo")):
            with self.subTest(change=change), self.assertRaises(ValueError):
                bridge.command(dict(self.view, **change), self.sockets)
