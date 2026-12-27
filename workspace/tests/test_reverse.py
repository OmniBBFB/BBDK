"""Exercise the standalone tunnel supervisor without touching a network."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import reverse


class ReverseTest(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        self.env = dict(os.environ, HOME=folder.name, PATH=folder.name)
        self.profile = self.home / ".config/workspace/tunnel.json"
        self.profile.parent.mkdir(parents=True)
        self.helper = [sys.executable, "-B", reverse.__file__]

    def request(self, action):
        output = subprocess.check_output(self.helper + [action], env=self.env, timeout=5)
        return json.loads(output)

    def wait_for(self, phase, outtray=None):
        deadline = time.monotonic() + 6
        while time.monotonic() < deadline:
            status = self.request("status")
            if status["state"] == phase and (outtray is None or status.get("outtray") == outtray):
                return status
            time.sleep(.05)
        self.fail(f"Expected {phase}/{outtray}, got {status}")

    def test_requires_explicit_valid_configuration(self):
        self.assertEqual(self.request("status")["state"], "unconfigured")
        for invalid in ({}, {"host": "-oCommand"}, {"host": "name;echo"},
                        {"host": "work", "reuseWorkspace": "false"},
                        {"host": "work", "reuseWorkspace": True, "identityFile": str(self.profile)},
                        {"host": "work", "outtray": "false"},
                        {"host": "work", "identityFile": "relative"}):
            self.profile.write_text(json.dumps(invalid))
            self.assertEqual(self.request("status")["state"], "unconfigured")

    def test_dedicated_ssh(self):
        self.profile.write_text(json.dumps({"host": "user@work", "identityFile": str(self.profile)}))
        with patch.object(reverse, "PROFILE", self.profile):
            _, args, outtray = reverse.configuration()
        self.assertFalse(outtray)
        self.assertEqual(args[-3:], ["-R", "127.0.0.1:2222:127.0.0.1:22", "user@work"])
        self.assertEqual(args[args.index("-S") + 1], "none")
        for option in ("StrictHostKeyChecking=yes", "BatchMode=yes", "ExitOnForwardFailure=yes",
                       "ServerAliveInterval=15", "IdentitiesOnly=yes", str(self.profile)):
            self.assertIn(option, args)

    def test_reuse_requires_the_configured_workspace_host(self):
        with patch.object(reverse.voice, "load", return_value={"host": "work"}):
            with self.assertRaises(ValueError):
                reverse.shared_command("other")
            args = reverse.shared_command("work")
        self.assertIn("ProxyCommand=false", args)
        self.assertIn("ExitOnForwardFailure=yes", args)
        self.assertEqual(args[args.index("-R") + 1], "127.0.0.1:2222:127.0.0.1:22")

    def test_shared_stop_cancels_only_the_reverse_forward(self):
        self.profile.write_text('{"host":"work","reuseWorkspace":true}')
        fake = self.home / "ssh"
        fake.write_text(f"#!{sys.executable}\n" + """
from pathlib import Path
import sys, time
if '-O' in sys.argv:
    (Path.home() / 'control').write_text(' '.join(sys.argv[sys.argv.index('-O'):]))
else:
    print('workspace-forward-ready',file=sys.stderr,flush=True)
    time.sleep(10)
""")
        fake.chmod(0o700)
        # Keep voice.py's per-user SSH directory out of this simulated session.
        (self.home / "voice.py").write_text(
            "from pathlib import Path\nMASTER = Path.home()\ndef load(): return {'host':'work'}\n"
        )
        script = self.home / "reverse.py"
        script.write_bytes(Path(reverse.__file__).read_bytes())
        worker = subprocess.Popen([sys.executable, "-B", script, "run"], env=self.env)
        try:
            self.wait_for("connected")
            self.assertEqual(self.request("stop")["state"], "off")
            self.assertEqual(worker.wait(timeout=3), 0)
        finally:
            if worker.poll() is None:
                worker.terminate()
                worker.wait(timeout=3)
        self.assertEqual((self.home / "control").read_text(),
                         "-O cancel -R 127.0.0.1:2222:127.0.0.1:22 work")

    def test_windows_forwards_retry_independently_and_close_on_stop(self):
        self.profile.write_text(json.dumps({
            "host": "user@work", "outtray": True, "identityFile": str(self.profile)
        }))
        fake = self.home / "ssh"
        fake.write_text(f"#!{sys.executable}\n" + """
from pathlib import Path
import json, sys, time
home = Path.home()
if sys.argv[0].endswith(".exe"):
    with (home / 'windows').open('a') as log:
        print(json.dumps(sys.argv[1:]), file=log)
    print("workspace-outtray-ready", file=sys.stderr, flush=True)
    if len((home / 'windows').read_text().splitlines()) == 1:
        while not (home / 'drop-windows').exists():
            time.sleep(.02)
        sys.exit("bind [127.0.0.1]:28767: Address already in use")
    sys.stdin.read()
    (home / 'stdin-closed').touch()
else:
    log = home / 'wsl'
    if not log.exists():
        log.write_text("1")
        sys.exit("Error: remote port forwarding failed for listen port 2222")
    log.write_text(log.read_text() + "1")
    print("remote forward success for: listen 127.0.0.1:2222, connect 127.0.0.1:22",
          file=sys.stderr, flush=True)
    time.sleep(15)
""")
        fake.chmod(0o700)
        (self.home / "ssh.exe").symlink_to(fake)
        command = [sys.executable, "-B", "-c",
                   "import asyncio, reverse; reverse.WINDOWS_SSH = 'ssh.exe'; "
                   "asyncio.run(reverse.main('run'))"]
        env = dict(self.env, PYTHONPATH=str(Path(reverse.__file__).parent))
        worker = subprocess.Popen(command, env=env)
        try:
            status = self.wait_for("retrying", "connected")
            self.assertIn("2222", status["detail"])
            self.assertIn("Outtray 已连接", status["detail"])
            self.wait_for("connected", "connected")
            (self.home / "drop-windows").touch()
            self.assertIn("28767", self.wait_for("connected", "retrying")["detail"])
            self.wait_for("connected", "connected")
            self.assertEqual((self.home / "wsl").read_text(), "11")
            launches = (self.home / "windows").read_text().splitlines()
            self.assertEqual(len(launches), 2)
            args = json.loads(launches[0])
            self.assertEqual([args[i + 1] for i, x in enumerate(args) if x == "-L"],
                             ["127.0.0.1:28766:127.0.0.1:8766", "127.0.0.1:28767:127.0.0.1:8767"])
            self.assertNotIn("-i", args)
            self.assertNotIn("-R", args)
            for option in ("user@work", "StrictHostKeyChecking=yes", "BatchMode=yes",
                           "ExitOnForwardFailure=yes", "ServerAliveInterval=15"):
                self.assertIn(option, args)
            self.assertEqual(self.request("stop")["state"], "off")
            self.assertEqual(worker.wait(timeout=3), 0)
            self.assertTrue((self.home / "stdin-closed").is_file())
        finally:
            if worker.poll() is None:
                worker.terminate()
                worker.wait(timeout=3)

    def test_retries_only_its_own_ssh_and_stops_after_config_removed(self):
        self.profile.write_text('{"host":"work"}')
        fake = self.home / "ssh"
        fake.write_text(f"#!{sys.executable}\n" + """
from pathlib import Path
import sys, time
count = Path.home() / "starts"
if not count.exists():
    count.write_text("1")
    sys.exit("Error: remote port forwarding failed for listen port 2222")
count.write_text(count.read_text() + "1")
print("debug1: remote forward success for: listen 127.0.0.1:2222, connect 127.0.0.1:22",
      file=sys.stderr, flush=True)
if count.read_text() == "11":
    while not (Path.home() / "drop").exists():
        time.sleep(.05)
else:
    time.sleep(9)
""")
        fake.chmod(0o700)
        self.assertEqual(self.request("status")["state"], "off")
        worker = subprocess.Popen(self.helper + ["run"], env=self.env)
        try:
            self.assertIn("2222", self.wait_for("retrying")["detail"])
            subprocess.run(self.helper + ["run"], env=self.env, timeout=2, check=True)
            self.assertEqual(self.wait_for("connected")["host"], "work")
            self.assertEqual((self.home / "starts").read_text(), "11")
            (self.home / "drop").touch()
            self.wait_for("retrying")
            self.wait_for("connected")
            self.assertEqual((self.home / "starts").read_text(), "111")
            self.profile.unlink()
            self.assertEqual(self.request("stop")["state"], "off")
            self.assertEqual(worker.wait(timeout=3), 0)
            self.assertEqual(self.request("stop")["state"], "unconfigured")
        finally:
            if worker.poll() is None:
                worker.terminate()
                worker.wait(timeout=3)
