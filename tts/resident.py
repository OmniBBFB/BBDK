"""Lifecycle of the Windows-local CosyVoice server used by BBDK."""
import argparse
from contextlib import contextmanager
import ctypes
import http.client
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import time


class SpeechStopped(RuntimeError):
    pass


def state_dir():
    return Path(os.environ["LOCALAPPDATA"]) / "bbdk" / "tts-state"


def read_state():
    try:
        return json.loads((state_dir() / "state.json").read_text(encoding="utf-8"))
    except FileNotFoundError:
        return {"enabled": True}


def save_state(state):
    path = state_dir() / "state.tmp"
    path.write_text(json.dumps(state), encoding="utf-8")
    for attempt in range(20):
        try:
            os.replace(path, state_dir() / "state.json")
            return
        except PermissionError:
            if attempt == 19:
                raise
            time.sleep(0.01)


@contextmanager
def lifecycle_lock():
    import msvcrt

    state_dir().mkdir(parents=True, exist_ok=True)
    with (state_dir() / "control.lock").open("a+b") as f:
        deadline = time.monotonic() + 65
        while True:
            f.seek(0)
            try:
                msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
                break
            except PermissionError:
                if time.monotonic() >= deadline:
                    raise TimeoutError("等待 TTS 模型控制锁超时")
                time.sleep(0.05)
        try:
            yield
        finally:
            f.seek(0)
            msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)


def creation_time(handle):
    # PID can be reused after a crash or reboot. Identify the actual process instance.
    times = [ctypes.c_ulonglong() for _ in range(4)]
    if not ctypes.windll.kernel32.GetProcessTimes(ctypes.c_void_p(int(handle)),
                                                 *(ctypes.byref(t) for t in times)):
        raise ctypes.WinError()
    return times[0].value


@contextmanager
def server_handle(state, terminate=False):
    import _winapi

    handle = None
    try:
        if state.get("pid"):
            try:
                # SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION [| PROCESS_TERMINATE]
                handle = _winapi.OpenProcess(0x101000 | int(terminate), False, state["pid"])
            except OSError as error:
                if error.winerror != 87:
                    raise
        live = (handle is not None and creation_time(handle) == state["created"]
                and _winapi.WaitForSingleObject(handle, 0) == _winapi.WAIT_TIMEOUT)
        yield handle if live else None
    finally:
        if handle is not None:
            _winapi.CloseHandle(handle)


def stop_server(state):
    import _winapi

    with server_handle(state, terminate=True) as handle:
        if handle is not None:
            _winapi.TerminateProcess(handle, 0)
            if _winapi.WaitForSingleObject(handle, 5000) != _winapi.WAIT_OBJECT_0:
                raise TimeoutError("TTS 服务仍在退出")


def ready(state):
    conn = http.client.HTTPConnection("127.0.0.1", state["port"], timeout=0.4)
    try:
        conn.request("GET", "/healthz", headers={"Authorization": "Bearer " + state["key"]})
        response = conn.getresponse()
        return response.status == 200 and json.load(response)["model"] == state["name"]
    except (OSError, http.client.HTTPException, ValueError, KeyError):
        return False
    finally:
        conn.close()


def start_server(home, weights):
    exe = home / "runtime/cosyvoice-server.exe"
    prompt = home / "models/public-prompt.gguf"
    for file in (exe, weights, prompt):
        if not file.is_file():
            raise FileNotFoundError(f"缺少 {file}，请检查 BBDK_COSY_HOME")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    state = dict(enabled=True, port=port, key=secrets.token_urlsafe(24),
                 name="bbdk-" + secrets.token_hex(8), model=str(weights), home=str(home))
    args = [exe, "--api", "--host", "127.0.0.1", "--port", str(port), "--api-key", state["key"],
            "--model", weights, "--served-model-name", state["name"], "--backend", "Vulkan0",
            "--voice-prompt", "bbdk=" + str(prompt), "--disable-fast-split", "--seed", "42"]
    log_path = state_dir() / "server.log"
    with log_path.open("wb") as log:
        proc = subprocess.Popen(args, cwd=exe.parent, stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                                creationflags=subprocess.CREATE_NO_WINDOW)
    try:
        state.update(pid=proc.pid, created=creation_time(proc._handle))
        save_state(state)
        until = time.monotonic() + 55
        while proc.poll() is None and time.monotonic() < until:
            if ready(state):
                state['ready'] = True
                save_state(state)
                return state
            time.sleep(0.08)
        raise RuntimeError(f"TTS 服务启动失败，详见 {log_path}")
    except BaseException:
        if proc.poll() is None:
            proc.kill()
            proc.wait()
        save_state({"enabled": True})
        raise


def service(action="use", model=None):
    if os.name != "nt":
        raise RuntimeError("CosyVoice 常驻服务需要在 Windows 上运行")
    with lifecycle_lock():
        state = read_state()
        if action == "off":
            state["enabled"] = False
            save_state(state)
            stop_server(state)
            save_state({"enabled": False})
            return None
        if not state["enabled"] and action != "on":
            if action in ("status", "warmup"):
                return None
            raise SpeechStopped("播报已关闭。可用 bbdk tts on 开启。")
        home = Path(os.environ.get("BBDK_COSY_HOME", state_dir().parent / "cosyvoice3")).resolve()
        weights = (model or home / "models/CosyVoice3-2512_F16.gguf").resolve()
        with server_handle(state) as handle:
            if action == "status":
                return state if handle is not None and state.get("ready") else {"enabled": True}
            if (handle is not None and state["enabled"] and str(weights) == state["model"]
                    and str(home) == state["home"] and state.get("ready")):
                return state
        stop_server(state)
        return start_server(home, weights)


def check_session(state):
    current = read_state()
    if not current["enabled"] or current.get("name") != state["name"]:
        raise SpeechStopped("本次播报已停止。")


def control():
    parser = argparse.ArgumentParser(prog="bbdk tts")
    parser.add_argument("action", choices=("on", "off", "status", "warmup"))
    action = parser.parse_args().action
    state = service(action)
    if state is None:
        print("播报已关闭。")
    elif state.get("pid"):
        print(f"播报已开启，模型已就绪（PID {state['pid']}）。")
    else:
        print("播报已开启，等待加载模型。")


if __name__ == "__main__":
    try:
        control()
    except Exception as exc:
        sys.exit(f"bbdk tts: {exc}")
