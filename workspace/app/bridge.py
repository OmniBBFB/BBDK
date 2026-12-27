"""WSL terminal bridge. stdin and stdout are UTF-8 JSON lines, never terminal data."""
import base64
import sys
if __package__:
    from . import voice
else:
    import voice
import fcntl
import json
import os
import pty
import pwd
import re
import selectors
import shlex
import signal
import struct
import subprocess
import time
import tempfile
import termios
from pathlib import Path
from uuid import UUID


def emit(op, sid, **fields):
    print(json.dumps(dict(op=op, id=sid, **fields)), flush=True)


def control_path(host, sockets, pin):
    return str((voice.MASTER if pin and host == pin["host"] else sockets) / "%C")


def command(msg, sockets, pin=None):
    kind = msg["kind"]
    resume = msg.get("resumeThread")
    if "resumeThread" in msg:
        if kind != "native" or not isinstance(resume, str) or str(UUID(resume)) != resume:
            raise ValueError("仅支持使用规范的 UUID 恢复托管会话")
    if kind == "local":
        return [pwd.getpwuid(os.getuid()).pw_shell or "/bin/bash", "-l"]
    if kind not in ("codex", "shell", "native"):
        raise ValueError("未知会话类型")
    host = msg["host"].strip()
    if not re.fullmatch(r"(?:[a-zA-Z0-9_][a-zA-Z0-9_.-]*@)?[a-zA-Z0-9_][a-zA-Z0-9_.-]*", host, re.ASCII):
        raise ValueError("请使用 SSH 别名、主机名或 user@host")
    cwd = msg.get("cwd") or "~"
    if any(c in cwd for c in "\0\r\n"):
        raise ValueError("目录包含无效字符")
    if cwd == "~":
        path = '"$HOME"'
    elif cwd.startswith("~/"):
        path = '"$HOME"/' + shlex.quote(cwd[2:])
    else:
        path = shlex.quote(cwd)

    run = ("codex -c " + shlex.quote('tui.terminal_title=["status","thread-title"]')
           if kind == "codex" else '"$SHELL" -l')
    # Screen in a Chinese locale doubles ambiguous glyphs like ─ and █.
    # Match xterm.js for Screen only, then restore the caller's locale.
    remote = (f"cd -- {path} && exec env LC_ALL=C.UTF-8 screen -U -d -R -S ws-{msg['id']} "
              f'-T screen-256color env LC_ALL="${{LC_ALL-}}" {run}')
    if kind == "native":
        remote = (f'cd -- {path} && export PATH="$HOME/.local/bin:$PATH" '
                  f'WORKSPACE_VIEW=WS-{msg["id"]} && exec agent-done codex')
        if resume:
            remote += " resume " + resume
    forwarding = ["-R", "127.0.0.1:2223:127.0.0.1:22"] if pin and host == pin["host"] else []
    return ["ssh", "-tt", "-e", "none", "-o", "ConnectTimeout=10",
            "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
            "-o", "ControlMaster=auto", "-o", "ControlPersist=45s",
            "-S", control_path(host, sockets, pin), *forwarding, host, remote]


def resize(fd, msg):
    rows = max(1, min(1000, int(msg.get("rows", 24))))
    cols = max(1, min(1000, int(msg.get("cols", 80))))
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))


def spawn(argv, msg):
    pid, fd = pty.fork()
    if not pid:
        try:
            signal.signal(signal.SIGCHLD, signal.SIG_DFL)
            signal.signal(signal.SIGPIPE, signal.SIG_DFL)
            resize(0, msg)
            os.chdir(Path.home())
            os.environ.update(TERM="xterm-256color", COLORTERM="truecolor")
            os.execvp(argv[0], argv)
        except Exception as exc:
            os.write(2, str(exc).encode())
            os._exit(1)
    os.set_blocking(fd, False)
    return fd


STATUS = r"""
import json,os,re,subprocess
rows=[]
data=json.loads(subprocess.check_output([os.path.expanduser('~/.local/bin/agent-done'),'status','-json']))
for session in data.get('sessions') or []:
    for view in session.get('views') or []:
        if not view.get('active'): continue
        pid=view['owner_pid']
        try:
            start=open('/proc/%d/stat'%pid).read().rsplit(')',1)[1].split()[19]
            if start!=str(view['owner_start_ticks']): continue
            env=open('/proc/%d/environ'%pid,'rb').read().split(b'\0')
        except (OSError,IndexError): continue
        for item in env:
            if re.fullmatch(rb'WORKSPACE_VIEW=WS-[0-9a-f]{12}',item):
                rows.append(dict(token=item.split(b'=')[1].decode(), id=session['id'],
                                 title=session.get('title'), phase=session['phase'],
                                 pending=bool(session.get('pending'))))
print(json.dumps(rows))
"""


def serve(poll, sockets):
    pin = None if "--no-voice" in sys.argv else voice.load()
    capture = voice.CaptureWatch(pin) if pin else None
    subscribed = False
    router = None
    sessions = {}
    agents = {}
    queries = {}
    next_check = 0

    def poll_agents():
        if subscribed:
            capture.tick()
            emit("voiceState", pin["id"], connected=voice.connected(pin))
        for host in set(agents.values()):
            if host in queries:
                continue
            proc = subprocess.Popen(
                ["ssh", "-S", control_path(host, sockets, pin), "-o", "BatchMode=yes", "-o", "ProxyCommand=false",
                 "-o", "ConnectTimeout=4", "-o", "ServerAliveInterval=5",
                 "-o", "ServerAliveCountMax=1", host, "python3 -c " + shlex.quote(STATUS)],
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
            queries[host] = (proc, bytearray())
            poll.register(proc.stdout, selectors.EVENT_READ, ("status", host))

    def read_status(host):
        proc, output = queries[host]
        data = os.read(proc.stdout.fileno(), 8192)
        if data:
            output.extend(data)
            return
        poll.unregister(proc.stdout)
        proc.stdout.close()
        queries.pop(host)
        try:
            rows = json.loads(output or b"[]")
            if not isinstance(rows, list):
                return
        except (ValueError, UnicodeError):
            return
        for sid, remote in agents.items():
            if host != remote:
                continue
            matches = [v for v in rows if isinstance(v, dict) and v.get("token") == "WS-"+sid]
            if len(matches) != 1:
                emit("agentState", sid, phase="", pending=False, thread=None)
            else:
                row = matches[0]
                emit("agentState", sid, phase=row.get("phase"), pending=row.get("pending"),
                     thread=row.get("id"), title=row.get("title"))


    def close(sid, detail=None):
        agents.pop(sid, None)
        if sid in sessions:
            fd, _ = sessions.pop(sid)
            poll.unregister(fd)
            os.close(fd)  # Terminal hangup detaches Screen on the other end.
        if detail is not None:
            emit("exit", sid, detail=detail)

    def dispatch(line):
        nonlocal subscribed, router
        sid = None
        try:
            msg = json.loads(line)
            sid = msg["id"]
            if not re.fullmatch("[0-9a-f]{12}", sid):
                return
            op = msg["op"]
            if op == "voiceReply":
                if router:
                    router.reply(msg, agents)
                return
            if op == "voiceInfo":
                if not pin:
                    emit("voiceError", sid, detail="尚未设置 BBDK 语音服务，请检查 ~/.config/workspace/voice.json。")
                elif not subscribed:
                    info = dict(thread=pin["thread"], host=pin["host"], follow=pin["follow"])
                    if pin["follow"]:
                        try:
                            router = voice.Router(pin, poll, emit)
                        except (OSError, ValueError) as exc:
                            emit("voiceError", sid, detail=f"无法开启语音跟随，请检查 WSL 语音服务。{exc}")
                            return
                    elif "name" in pin:
                        info["name"] = pin["name"]
                    subscribed = True
                    emit("voiceInfo", pin["id"], **info)
                    capture.tick()
                return
            if op == "open":
                close(sid)
                fd = spawn(command(msg, sockets, pin), msg)
                sessions[sid] = (fd, bytearray())
                if msg["kind"] == "native":
                    agents[sid] = msg["host"].strip()
                poll.register(fd, selectors.EVENT_READ, sid)
            elif op == "close":
                close(sid)
            elif sid in sessions:
                fd, pending = sessions[sid]
                if op == "resize":
                    resize(fd, msg)
                elif op == "input":
                    pending.extend(msg["data"].encode())
                    poll.modify(fd, selectors.EVENT_READ | selectors.EVENT_WRITE, sid)
        except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
            if isinstance(sid, str):
                close(sid, str(exc))

    buf = bytearray()
    poll.register(0, selectors.EVENT_READ)
    try:
        while True:
            if router:
                router.expire()
            if (agents or subscribed) and time.monotonic() >= next_check:
                poll_agents()
                next_check = time.monotonic() + 3
            timeout = max(0, next_check - time.monotonic()) if agents or subscribed else None
            for key, flags in poll.select(timeout):
                sid, fd = key.data, key.fd
                if callable(sid):
                    sid(flags)
                    continue
                if isinstance(sid, tuple):
                    read_status(sid[1])
                    continue
                if fd == 0:
                    chunk = os.read(0, 65536)
                    if not chunk:
                        return
                    buf.extend(chunk)
                    while b"\n" in buf:
                        end = buf.index(10)
                        dispatch(buf[:end])
                        del buf[:end + 1]
                    continue
                if sid not in sessions or poll.get_key(fd) is not key:
                    continue
                try:
                    if flags & selectors.EVENT_READ:
                        chunk = os.read(fd, 32768)
                        if not chunk:
                            close(sid, "终端已退出")
                            continue
                        emit("output", sid, data=base64.b64encode(chunk).decode())
                    if flags & selectors.EVENT_WRITE:
                        pending = sessions[sid][1]
                        if pending:
                            del pending[:os.write(fd, pending)]
                        if not pending:
                            poll.modify(fd, selectors.EVENT_READ, sid)
                except BlockingIOError:
                    continue
                except OSError:
                    close(sid, "终端已退出或连接中断")
    finally:
        if router:
            router.close()
        for proc, _ in queries.values():
            proc.terminate()
            proc.stdout.close()
            proc.wait()
        for sid in list(sessions):
            close(sid)


if __name__ == "__main__":
    signal.signal(signal.SIGCHLD, signal.SIG_IGN)
    with tempfile.TemporaryDirectory(prefix="workspace-", dir="/tmp") as directory:
        sockets = Path(directory)
        try:
            with selectors.DefaultSelector() as poll:
                serve(poll, sockets)
        except BrokenPipeError:
            pass
        finally:
            signal.signal(signal.SIGCHLD, signal.SIG_DFL)
            for sock in sockets.iterdir():
                if sock.is_socket():
                    try:
                        subprocess.run(["ssh", "-S", str(sock), "-O", "exit", "localhost"],
                                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                       stderr=subprocess.DEVNULL, timeout=2)
                    except (OSError, subprocess.TimeoutExpired):
                        pass  # ControlPersist also expires idle connections.
