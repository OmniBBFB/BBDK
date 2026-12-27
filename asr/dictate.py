"""Capture one WAV per hotkey hold. stdout carries its JSON path; stdin acknowledges use."""

import ctypes
from ctypes import wintypes
import json
from pathlib import Path
import sys
import tempfile
import time
import wave

import sounddevice as sd


WM_HOTKEY = 0x0312
HOTKEY_ID, CANCEL_ID = 1, 2
VK_MENU, VK_X, VK_C = 0x12, ord("X"), ord("C")  # VK_MENU is the Windows virtual key for Alt
MOD_ALT, MOD_NOREPEAT = 0x0001, 0x4000


def notice(message):
    print(message, file=sys.stderr, flush=True)


class Hotkey:
    def __init__(self):
        self.api = ctypes.WinDLL("user32", use_last_error=True)
        self.tick_count = ctypes.WinDLL("kernel32").GetTickCount
        self.tick_count.restype = wintypes.DWORD
        self.api.RegisterHotKey.argtypes = (wintypes.HWND, ctypes.c_int, wintypes.UINT, wintypes.UINT)
        self.api.UnregisterHotKey.argtypes = (wintypes.HWND, ctypes.c_int)
        self.api.GetAsyncKeyState.argtypes = (ctypes.c_int,)
        self.api.GetAsyncKeyState.restype = ctypes.c_short
        self.api.PeekMessageW.argtypes = (
            ctypes.POINTER(wintypes.MSG), wintypes.HWND, wintypes.UINT, wintypes.UINT, wintypes.UINT,
        )

    def __enter__(self):
        if not self.api.RegisterHotKey(None, HOTKEY_ID, MOD_ALT | MOD_NOREPEAT, VK_X):
            error = ctypes.WinError(ctypes.get_last_error())
            raise RuntimeError(f"无法注册 Alt + X（可能已被占用）：{error}")
        return self

    def __exit__(self, *_):
        self.api.UnregisterHotKey(None, HOTKEY_ID)

    def pop_press(self, hotkey_id=HOTKEY_ID):
        msg = wintypes.MSG()
        while self.api.PeekMessageW(ctypes.byref(msg), None, WM_HOTKEY, WM_HOTKEY, 1):
            if msg.wParam == hotkey_id:
                if hotkey_id == HOTKEY_ID:
                    self.press_tick = msg.time
                return True
        return False

    def pressed_at(self):
        # MSG.time and GetTickCount share a 32-bit millisecond clock.
        delay = (self.tick_count() - self.press_tick) & 0xffffffff
        return time.time_ns() // 1_000_000 - delay

    def down(self, key):
        return bool(self.api.GetAsyncKeyState(key) & 0x8000)

    def held(self):
        return self.down(VK_X) and self.down(VK_MENU)



class DraftTarget:
    def __init__(self):
        import os
        import comtypes.client as client

        self.uia = client.GetModule(str(Path(os.environ["SystemRoot"]) / "System32/UIAutomationCore.dll"))
        self.automation = client.CreateObject(self.uia.CUIAutomation, interface=self.uia.IUIAutomation)
        self.user32 = ctypes.WinDLL("user32", use_last_error=True)
        self.user32.GetForegroundWindow.restype = wintypes.HWND

    def snapshot(self):
        from comtypes import COMError

        try:
            hwnd = self.user32.GetForegroundWindow()
            element = self.automation.GetFocusedElement()
            if not hwnd or not element.CurrentHasKeyboardFocus or element.CurrentIsPassword:
                return None
            pattern = element.GetCurrentPattern(self.uia.UIA_TextPattern2Id)
            if not pattern:
                return None
            text = pattern.QueryInterface(self.uia.IUIAutomationTextPattern2)
            active, caret = text.GetCaretRange()
            selection = text.GetSelection()
            if not active or not caret or not selection or selection.Length != 1:
                return None
            selected = selection.GetElement(0)
            if selected.CompareEndpoints(0, selected, 1) != 0:
                return None
            return hwnd, element, caret.Clone()
        except (COMError, OSError, ValueError):
            return None

    def matches(self, original):
        from comtypes import COMError

        if original is None:
            return False
        current = self.snapshot()
        if current is None or current[0] != original[0]:
            return False
        try:
            return bool(self.automation.CompareElements(original[1], current[1])
                        and original[2].CompareEndpoints(0, current[2], 0) == 0)
        except (COMError, OSError, ValueError):
            return False

    def deliver(self, original, decision):
        if decision == "skip":
            return
        if "type" in decision:
            value = decision["type"]
            # A held modifier would turn Unicode input into an application shortcut.
            keys = (0x10, 0x11, 0x12, 0x5B, 0x5C)
            if not any(self.user32.GetAsyncKeyState(k) & 0x8000 for k in keys) and self.matches(original) and self.user32.GetForegroundWindow() == original[0]:
                if type_unicode(self.user32, value):
                    notice("已填入草稿，按回车发送。")
                    return
        else:
            value = decision["clipboard"]
        copy_unicode(self.user32, value)
        notice("已复制到剪贴板，请在 Codex 粘贴，核对后按回车。")


def type_unicode(user32, text):
    class Keyboard(ctypes.Structure):
        _fields_ = [("vk", wintypes.WORD), ("scan", wintypes.WORD), ("flags", wintypes.DWORD),
                    ("time", wintypes.DWORD), ("extra", wintypes.WPARAM)]

    class Mouse(ctypes.Structure):
        _fields_ = [("x", wintypes.LONG), ("y", wintypes.LONG), ("data", wintypes.DWORD),
                    ("flags", wintypes.DWORD), ("time", wintypes.DWORD), ("extra", wintypes.WPARAM)]

    class Payload(ctypes.Union):
        _fields_ = [("key", Keyboard), ("mouse", Mouse)]

    class Input(ctypes.Structure):
        _fields_ = [("kind", wintypes.DWORD), ("payload", Payload)]

    raw = text.encode("utf-16-le")
    events = (Input * len(raw))()
    for i in range(0, len(raw), 2):
        unit = raw[i] | raw[i + 1] << 8
        for index, flags in ((i, 4), (i + 1, 6)):  # KEYEVENTF_UNICODE / KEYUP
            events[index].kind = 1
            events[index].payload.key = Keyboard(0, unit, flags, 0, 0)
    sent = user32.SendInput(len(events), ctypes.byref(events), ctypes.sizeof(Input))
    if 0 < sent < len(events):
        notice("部分字符可能已键入，请核对草稿。")
    return sent == len(events)


def copy_unicode(user32, text):
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.GetConsoleWindow.restype = wintypes.HWND
    kernel.GlobalAlloc.argtypes = (wintypes.UINT, ctypes.c_size_t)
    kernel.GlobalAlloc.restype = wintypes.HGLOBAL
    kernel.GlobalLock.argtypes = (wintypes.HGLOBAL,)
    kernel.GlobalLock.restype = ctypes.c_void_p
    kernel.GlobalUnlock.argtypes = kernel.GlobalFree.argtypes = (wintypes.HGLOBAL,)
    user32.OpenClipboard.argtypes = (wintypes.HWND,)
    user32.SetClipboardData.argtypes = (wintypes.UINT, wintypes.HANDLE)
    user32.SetClipboardData.restype = wintypes.HANDLE
    data = (text + "\0").encode("utf-16-le")
    handle = kernel.GlobalAlloc(2, len(data))
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        ptr = kernel.GlobalLock(handle)
        if not ptr:
            raise ctypes.WinError(ctypes.get_last_error())
        ctypes.memmove(ptr, data, len(data))
        kernel.GlobalUnlock(handle)
        for _ in range(12):
            if user32.OpenClipboard(kernel.GetConsoleWindow()):
                break
            time.sleep(0.025)
        else:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            if not user32.EmptyClipboard() or not user32.SetClipboardData(13, handle):
                raise ctypes.WinError(ctypes.get_last_error())
            handle = None  # The clipboard owns the memory.
        finally:
            user32.CloseClipboard()
    finally:
        if handle:
            kernel.GlobalFree(handle)


def record_while_held(hotkey, rate, target, original, *, on_tick=None):
    pcm = bytearray()
    errors = []

    def receive(data, frames, timing, status):
        if status and not errors:
            errors.append(str(status))
        pcm.extend(data)

    if not hotkey.api.RegisterHotKey(None, CANCEL_ID, MOD_ALT | MOD_NOREPEAT, VK_C):
        raise RuntimeError("无法注册 Alt + C 取消键，本段未录音。")
    try:
        with sd.RawInputStream(samplerate=rate, channels=1, dtype="int16",
                               blocksize=max(1, rate // 100), latency="low", callback=receive) as stream:
            notice("录音中…按 C 取消本段。")
            while True:
                held = hotkey.held()
                # A quick C tap can already be queued when X or Alt is released.
                if hotkey.pop_press(CANCEL_ID) or hotkey.down(VK_C):
                    return None
                if not held:
                    break
                if not stream.active:
                    raise RuntimeError("麦克风已停止，请检查设备。")
                if on_tick:
                    on_tick(pcm)
                time.sleep(0.01)
            at_release = target.matches(original) if target else False
    finally:
        hotkey.api.UnregisterHotKey(None, CANCEL_ID)
    if errors:
        raise RuntimeError(f"录音不完整：{errors[0]}")
    return pcm, at_release


def listen(hotkey, device_name, rate, directory, target=None, clipboard=False, *, live=None):
    recording = Path(directory) / "utterance.wav"
    while True:
        # Ignore presses made while ASR was busy. Each take needs a fresh press.
        while hotkey.pop_press():
            pass
        notice(f"听写就绪 · {device_name} · 按住 Alt + X 说话，按 C 取消，松开识别；Ctrl+C 退出。")
        while not (hotkey.pop_press() and hotkey.held()):
            time.sleep(0.015)
        original = target.snapshot() if target else None
        try:
            take = live.record(hotkey, rate) if live else record_while_held(hotkey, rate, target, original)
        except (sd.PortAudioError, RuntimeError) as error:
            notice(f"本次录音失败：{error}")
            continue
        if take is None:
            notice("已取消本段录音。")
            while hotkey.down(VK_X) or hotkey.down(VK_C):
                time.sleep(0.01)
            continue
        pcm, at_release = take
        if not pcm:
            notice("没有采集到音频，请重新按住热键。")
            continue
        notice("识别中…")
        try:
            with wave.open(str(recording), "wb") as wav:
                wav.setparams((1, 2, rate, 0, "NONE", "not compressed"))
                wav.writeframes(pcm)
            del pcm
            if live:
                if not live.deliver(recording):
                    return
                continue
            print(json.dumps(str(recording)), flush=True)
            ack = sys.stdin.readline()
            if not ack:
                return
            if clipboard:
                text = json.loads(ack)
                if text:
                    try:
                        copy_unicode(hotkey.api, text)
                        notice("已复制到系统剪贴板。")
                    except OSError as error:
                        notice(f"复制失败，请从听写终端复制本句：{error}")
            elif target:
                print(json.dumps([at_release, target.matches(original)]), flush=True)
                action = sys.stdin.readline()
                if not action:
                    return
                try:
                    target.deliver(original, json.loads(action))
                except OSError as error:
                    notice(f"草稿投递失败，请从听写终端复制本句：{error}")
        finally:
            recording.unlink(missing_ok=True)


def main(*, live=None):
    with Hotkey() as hotkey, tempfile.TemporaryDirectory(prefix="bbdk-dictate-") as directory:
        device = sd.query_devices(kind="input")
        rate = int(device["default_samplerate"])
        sd.check_input_settings(channels=1, dtype="int16", samplerate=rate)
        target = DraftTarget() if not live and "--draft" in sys.argv[1:] else None
        if live:
            live.ready()
        listen(hotkey, device["name"], rate, directory, target, "--clipboard" in sys.argv[1:], live=live)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
    except Exception as error:
        notice(f"bbdk dictate: {error}")
        sys.exit(1)
