"""Exercise the actual Unix endpoints without starting a microphone or contacting Codex."""
import json
import os
from pathlib import Path
import selectors
import socket
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import bridge, voice


def line(frame):
    return (json.dumps(frame, ensure_ascii=False) + "\n").encode()


class FollowTests(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory(dir="/tmp")))
        self.enterContext(patch.object(voice, "HOME", self.home))
        self.pin = dict(id="0123456789ab", thread=str(uuid4()), host="work")
        self.profile = self.home / ".config/workspace/voice.json"
        self.profile.parent.mkdir(parents=True)
        self.enterContext(patch.object(voice, "PROFILE", self.profile))
        self.enterContext(patch.object(voice, "MASTER", self.home / "master"))
        self.take = dict(thread=self.pin["thread"], take=uuid4().hex, startedAt=1234, text="定稿\n中文")
        self.target = dict(id=self.pin["id"], take=self.take["take"], kind="managed",
                           thread=str(uuid4()), pane="b01234567890")
        self.poll = self.enterContext(selectors.DefaultSelector())
        self.events = []
        self.router = voice.Router(self.pin, self.poll,
                                   lambda op, sid, **msg: self.events.append((op, sid, msg)))
        self.addCleanup(self.router.close)

    def handle(self):
        ready = self.poll.select(1)
        self.assertTrue(ready)
        for key, mask in ready:
            key.data(mask)

    def connect(self, path):
        peer = self.enterContext(socket.socket(socket.AF_UNIX))
        peer.settimeout(1)
        peer.connect(str(path))
        return peer

    def record(self):
        peer = self.connect(self.router.path)
        self.handle()
        peer.sendall(line(self.take))
        self.handle()
        return peer

    def test_managed_view_checked_and_transcript_immutable(self):
        listener = self.enterContext(socket.socket(socket.AF_UNIX))
        listener.settimeout(1)
        listener.bind(str(self.router.path.with_name(self.pin["thread"] + ".sock")))
        listener.listen(1)
        peer = self.record()
        self.assertEqual(self.events, [("voiceTake", self.pin["id"], self.take)])
        agents = {self.target["pane"]: "work"}
        self.router.reply(dict(self.target, take=uuid4().hex), agents)
        self.router.reply(dict(self.target, text="替换"), agents)
        self.router.reply(dict(self.target, kind="draft"), agents)
        worker = self.enterContext(listener.accept()[0])
        worker.settimeout(1)
        self.handle()
        self.assertEqual(json.loads(worker.recv(4096)),
                         {**{k: self.target[k] for k in ("pane", "thread", "take")}, "text": self.take["text"]})
        worker.sendall(line({"take": self.take["take"], "status": "queued"}))
        self.handle()
        self.assertEqual(json.loads(peer.recv(1024)), {"take": self.take["take"], "phase": "sent"})
        self.assertEqual(self.record().recv(1024), b"")
        self.assertEqual(len(self.events), 1)

    def test_disconnect_cross_host_missing_relay_keep_draft(self):
        for views in ({}, {self.target["pane"]: "another"}, {self.target["pane"]: "work"}):
            self.take["take"] = self.target["take"] = uuid4().hex
            peer = self.record()
            self.router.reply(self.target, views)
            self.assertEqual(json.loads(peer.recv(1024))["phase"], "draft")

    def test_invalid_subscription_conflict_and_expired_response(self):
        with self.assertRaises(BlockingIOError):
            voice.Router(self.pin, self.poll, None)
        peer = self.record()
        self.router.deadline = 0
        self.router.expire()
        self.router.reply(self.target, {self.target["pane"]: "work"})
        self.assertEqual(json.loads(peer.recv(1024))["phase"], "unconfirmed")
        self.assertIsNone(self.router.worker)

    def test_reject_malformed_follow_in_profile(self):
        for follow in (None, 0, 1, "false", [], {}):
            self.profile.write_text(json.dumps(dict(self.pin, follow=follow)))
            with self.subTest(follow=follow), self.assertRaises(ValueError):
                voice.load()

    def test_reject_invalid_or_ambiguous_channels(self):
        cfg = dict(id=self.pin["id"], host="work", channel=str(uuid4()))
        for invalid in (dict(cfg, thread=self.pin["thread"]), dict(cfg, follow=False),
                        dict(cfg, channel=None), dict(cfg, channel="invalid"),
                        dict(channel=cfg["channel"], host="work")):
            self.profile.write_text(json.dumps(invalid))
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                voice.load()

    def test_running_bridge_ignores_old_pane_fields_and_labels_only_fixed_delivery(self):
        for follow in (True, False):
            pin = dict(self.pin, thread=str(uuid4()), follow=follow)
            legacy = dict(pin, name="原会话", cwd="~", autoOpen=True)
            self.profile.write_text(json.dumps(legacy))
            result = subprocess.run([sys.executable, "-B", bridge.__file__],
                                    env={**os.environ, "HOME": str(self.home)},
                                    input=line(dict(op="voiceInfo", id="000000000000")),
                                    capture_output=True, check=True, timeout=5)
            expected = dict(op="voiceInfo", **pin)
            if not follow:
                expected["name"] = legacy["name"]
            with self.subTest(follow=follow):
                self.assertEqual(json.loads(result.stdout.splitlines()[0]), expected)

    def test_running_bridge_direct_ack_without_managed_endpoint(self):
        pin = dict(self.pin, thread=str(uuid4()))
        self.profile.write_text(json.dumps(dict(id=pin["id"], host=pin["host"], channel=pin["thread"])))
        cmd = [sys.executable, "-u", bridge.__file__]
        with subprocess.Popen(cmd, env={**os.environ, "HOME": str(self.home)}, stdin=subprocess.PIPE,
                              stdout=subprocess.PIPE, bufsize=0) as proc:
            try:
                proc.stdin.write(line({"op": "voiceInfo", "id": "000000000000"}))
                self.assertEqual(json.loads(proc.stdout.readline()), dict(op="voiceInfo", follow=True, **pin))
                self.assertEqual(json.loads(proc.stdout.readline())["op"], "voiceState")
                peer = self.connect(self.router.path.with_name(pin["thread"] + ".workspace.sock"))
                peer.sendall(line(dict(self.take, thread=pin["thread"])))
                event = json.loads(proc.stdout.readline())
                self.assertEqual(event["op"], "voiceTake")
                proc.stdin.write(line(dict(op="voiceReply", kind="sent", id=pin["id"], take=event["take"])))
                self.assertEqual(json.loads(peer.recv(1024))["phase"], "sent")
            finally:
                proc.stdin.close()
                proc.wait(timeout=3)
            self.assertEqual(proc.returncode, 0)
