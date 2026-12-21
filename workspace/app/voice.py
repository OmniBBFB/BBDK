"""Opt-in handoff of a pinned BBDK thread. Never send voice to a different pane."""
import json
import os
from pathlib import Path
import re
import subprocess
from uuid import UUID

HOME = Path.home()
PROFILE = HOME / ".config/workspace/voice.json"
MASTER = Path("/tmp") / ("workspace-voice-" + str(os.getuid()))


def load():
    if not PROFILE.exists():
        return None
    cfg = json.loads(PROFILE.read_text())
    cfg["thread"] = str(UUID(cfg["thread"]))
    if not re.fullmatch("[0-9a-f]{12}", cfg["id"]):
        raise ValueError("Invalid voice view ID")
    MASTER.mkdir(mode=0o700, parents=True, exist_ok=True)
    if MASTER.is_symlink() or MASTER.stat().st_uid != os.getuid() or MASTER.stat().st_mode & 0o077:
        raise ValueError("Unsafe Workspace control directory")
    return cfg


def connected(cfg):
    sock = HOME / ".cache/bbdk-chat" / (cfg["thread"] + ".sock")
    return sock.is_socket() and any(line.rstrip().endswith(" " + str(sock))
        for line in Path("/proc/net/unix").read_text(errors="replace").splitlines())


def ensure_capture(cfg):
    # Leave an existing capture process alone, even if another target owns it.
    script = r"""
$ErrorActionPreference='Stop'
$dir=Join-Path $env:LOCALAPPDATA 'bbdk'
if(!(Test-Path (Join-Path $dir 'bbdk.cmd'))){exit 2}
if(Get-CimInstance Win32_Process -Filter "Name='bbdk.exe'" | Where-Object {$_.CommandLine -match '\s(chat|dictate|whatever-talk)\b'}){exit}
Set-Location $dir
if (!$env:BBDK_CHAT_PREVIEW) { $env:BBDK_CHAT_PREVIEW='1' }
& .\bbdk.cmd chat THREAD
"""
    subprocess.Popen(["/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe",
        "-NoProfile", "-NonInteractive", "-Command", script.replace("THREAD", cfg["thread"])],
        start_new_session=True, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL)
