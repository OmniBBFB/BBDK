"""Keep the WSL reverse tunnel and optional Windows Outtray forwards alive."""
import argparse
import asyncio
import fcntl
import json
import os
from pathlib import Path
import re
import signal
import stat
import subprocess
import sys

if __package__:
    from . import voice
else:
    import voice

PROFILE = Path.home() / ".config/workspace/tunnel.json"
RUNTIME = Path.home() / ".cache/workspace-tunnel"
CONTROL = RUNTIME / "control.sock"
LISTEN = "127.0.0.1:2222"
DESTINATION = "127.0.0.1:22"
FORWARD = LISTEN + ":" + DESTINATION
WINDOWS_SSH = "/mnt/c/Windows/System32/OpenSSH/ssh.exe"
SSH_OPTIONS = ("-o", "StrictHostKeyChecking=yes", "-o", "BatchMode=yes",
               "-o", "ExitOnForwardFailure=yes", "-o", "ConnectTimeout=10",
               "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3")


def configuration():
    try:
        data = json.loads(PROFILE.read_text(encoding="utf-8"))
        host = data["host"]
        if not re.fullmatch(r"(?:[\w][\w.-]*@)?[\w][\w.-]*", host, re.ASCII):
            raise ValueError
        reuse = data.get("reuseWorkspace", False)
        outtray = data.get("outtray", False)
        if not isinstance(reuse, bool) or not isinstance(outtray, bool):
            raise ValueError
        if reuse:
            if "identityFile" in data:
                raise ValueError
            return host, [], outtray
        args = ["ssh", "-NTv", "-S", "none", "-o", "ControlMaster=no",
                "-o", "ForkAfterAuthentication=no", *SSH_OPTIONS]
        if "identityFile" in data:
            path = Path(data["identityFile"]).expanduser()
            if not path.is_absolute() or not path.is_file():
                raise ValueError
            args += ["-i", str(path), "-o", "IdentitiesOnly=yes", "-o", "IdentityAgent=none"]
        return host, args + ["-R", FORWARD, host], outtray
    except (OSError, RuntimeError, KeyError, ValueError, TypeError):
        return "", [], False


def state(phase, host, detail=""):
    return dict(state=phase, host=host, detail=detail)


def outtray_command(host):
    # Bind in Windows itself, even if WSL localhost forwarding is disabled.
    return [WINDOWS_SSH, "-T", *SSH_OPTIONS, "-o", "ForwardAgent=no",
            "-L", "127.0.0.1:28766:127.0.0.1:8766",
            "-L", "127.0.0.1:28767:127.0.0.1:8767",
            host, "echo workspace-outtray-ready >&2; exec cat >/dev/null"]


def shared_command(host):
    pin = voice.load()
    if not pin or pin.get("host") != host:
        raise ValueError("目标与 WSL 托管会话不匹配")
    # A channel with an open stdin keeps ControlPersist from expiring.
    return ["ssh", "-T", "-S", str(voice.MASTER / "%C"), "-o", "ProxyCommand=false",
            "-o", "BatchMode=yes", "-o", "ExitOnForwardFailure=yes",
            "-R", FORWARD, host, "echo workspace-forward-ready >&2; exec cat >/dev/null"]


def cancel_shared(host):
    # Multiplexed forwards belong to the master, not to the requesting channel.
    subprocess.run(["ssh", "-S", str(voice.MASTER / "%C"), "-O", "cancel", "-R", FORWARD, host],
                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                   stderr=subprocess.DEVNULL, timeout=2)


async def finish(child, windows):
    # EOF reaches the Windows SSH client even when its WSL launcher exits.
    if windows:
        child.stdin.close()
        try:
            await asyncio.wait_for(child.wait(), 1)
            return
        except asyncio.TimeoutError:
            pass
    if child.returncode is None:
        try:
            child.terminate()
            await asyncio.wait_for(child.wait(), 1)
        except asyncio.TimeoutError:
            child.kill()
        except ProcessLookupError:
            pass
    await child.wait()


async def supervise(args, status, *, windows=False):
    shared = not args
    host = status["host"]
    platform = "Windows" if windows else "WSL"
    if windows:
        ack = b"workspace-outtray-ready"
    elif shared:
        ack = b"workspace-forward-ready"
    else:
        ack = f"remote forward success for: listen {LISTEN}, connect {DESTINATION}".encode()
    delay = 2
    while True:
        status.update(state="starting", detail="")
        detail = "请在 Workspace 的 WSL 托管会话中登录工作机" if shared else "连接中断，正在重试"
        connected = False
        try:
            child = await asyncio.create_subprocess_exec(
                *(shared_command(host) if shared else args),
                stdin=asyncio.subprocess.PIPE if shared or windows else asyncio.subprocess.DEVNULL,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.PIPE, env={**os.environ, "LC_ALL": "C"})
            try:
                async for line in child.stderr:
                    if ack in line:
                        connected = True
                        status.update(state="connected", detail="复用已登录的 SSH，断线后需重新登录" if shared else "")
                        delay = 2
                    elif b"Permission denied" in line:
                        detail = f"请检查 {platform} 的 SSH 密钥授权"
                    elif b"Host key verification failed" in line:
                        detail = f"请在 {platform} 核对工作机的 SSH 主机密钥"
                    elif windows and (b"bind " in line or b"local forwarding" in line):
                        detail = "请检查 Windows 端口 28766、28767 的占用"
                    elif b"remote port forwarding failed" in line:
                        detail = "请检查工作机端口 2222 的占用和转发权限"
            finally:
                await finish(child, windows)
                if shared and connected:
                    try:
                        await asyncio.to_thread(cancel_shared, host)
                    except (OSError, subprocess.TimeoutExpired):
                        pass
        except (ValueError, KeyError):
            detail = "请检查 WSL 语音配置与反向连接目标是否一致"
        except OSError:
            detail = f"无法启动 {platform} 中的 OpenSSH"
        status.update(state="retrying", detail=detail)
        await asyncio.sleep(delay)
        delay = min(15, delay * 2)


async def run(host, args, outtray):
    with (RUNTIME / "lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return
        CONTROL.unlink(missing_ok=True)
        stop = asyncio.Event()
        status = state("starting", host)
        preview = state("starting", host) if outtray else None

        async def respond(reader, writer):
            try:
                request = await asyncio.wait_for(reader.readline(), 2)
                if request == b"stop\n":
                    stop.set()
                    await worker
                    status.update(state="off", detail="")
                answer = status.copy()
                if preview and status["state"] != "off":
                    answer["outtray"] = preview["state"]
                    message = preview["detail"] or (
                        "已连接" if preview["state"] == "connected" else "连接中")
                    answer["detail"] = " · ".join(filter(None, [status["detail"], "Outtray " + message]))
                writer.write(json.dumps(answer).encode() + b"\n")
                await writer.drain()
            except (OSError, asyncio.TimeoutError):
                pass
            finally:
                writer.close()

        for sig in (signal.SIGTERM, signal.SIGINT):
            asyncio.get_running_loop().add_signal_handler(sig, stop.set)
        server = await asyncio.start_unix_server(respond, CONTROL)
        async with server:
            async def maintain():
                try:
                    workers = [supervise(args, status)]
                    if preview:
                        workers.append(supervise(outtray_command(host), preview, windows=True))
                    await asyncio.gather(*workers)
                except asyncio.CancelledError:
                    pass
            worker = asyncio.create_task(maintain())
            await stop.wait()
            worker.cancel()
            await worker
        CONTROL.unlink(missing_ok=True)


async def main(action):
    RUNTIME.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = RUNTIME.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
        raise PermissionError("Unsafe tunnel control directory")
    if action == "run":
        host, args, outtray = configuration()
        if host:
            await run(host, args, outtray)
        return
    try:
        reader, writer = await asyncio.open_unix_connection(CONTROL)
    except (FileNotFoundError, ConnectionRefusedError):
        host, _, _ = configuration()
        print(json.dumps(state("off", host) if host else
                         state("unconfigured", "", "请检查 WSL 的 ~/.config/workspace/tunnel.json")))
        return
    writer.write((action + "\n").encode())
    try:
        answer = await asyncio.wait_for(reader.readline(), 3)
        sys.stdout.buffer.write(answer)
    finally:
        writer.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("action", choices=("run", "status", "stop"))
    asyncio.run(main(parser.parse_args().action))
