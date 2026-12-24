use crate::helpers::publish;
use serde_json::{json, Value};
use std::{
    sync::{
        atomic::{fence, Ordering},
        mpsc,
    },
    thread,
    time::Duration,
};
use tauri::AppHandle;
use windows_sys::{
    core::w,
    Win32::{
        Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS},
        System::{
            Memory::{MapViewOfFile, OpenFileMappingW, UnmapViewOfFile, FILE_MAP_READ},
            Threading::CreateMutexW,
        },
        UI::WindowsAndMessaging::{MessageBoxW, MB_OK},
    },
};

// Hold the original desktop mutex for the lifetime of the process. This also
// prevents a legacy installation writing the same paired-device state.
pub fn first_instance() -> bool {
    unsafe {
        let handle = CreateMutexW(std::ptr::null(), 0, w!("Local\\Workspace.Codex.Desktop"));
        if !handle.is_null() && GetLastError() != ERROR_ALREADY_EXISTS {
            return true;
        }
        if !handle.is_null() {
            CloseHandle(handle);
        }
        MessageBoxW(
            std::ptr::null_mut(),
            w!("Workspace 已在运行或无法初始化，请检查任务栏。"),
            w!("Workspace"),
            MB_OK,
        );
    }
    false
}

pub struct Preview {
    _stop: mpsc::Sender<()>,
}

impl Preview {
    pub fn subscribe(app: AppHandle, binding: &Value) -> Option<Self> {
        let thread = uuid::Uuid::parse_str(binding["thread"].as_str()?)
            .ok()?
            .to_string();
        let name: Vec<u16> = format!(r"Local\BBDK.Voice.{thread}")
            .encode_utf16()
            .chain([0])
            .collect();
        let (stop, rx) = mpsc::channel();
        thread::spawn(move || {
            let mut last = Value::Null;
            while let Err(mpsc::RecvTimeoutError::Timeout) =
                rx.recv_timeout(Duration::from_millis(200))
            {
                let current=match snapshot(&name) {
                    Some(raw) if raw.is_empty()=>continue,
                    Some(raw)=>payload(&raw,&thread),
                    None=>None
                }.unwrap_or_else(||json!({"op":"voicePreview","thread":thread,"phase":"offline","text":"","startedAt":0}));
                if last != current {
                    publish(&app, current.clone());
                    last = current;
                }
            }
        });
        Some(Self { _stop: stop })
    }
}

fn payload(bytes: &[u8], thread: &str) -> Option<Value> {
    let msg: Value = serde_json::from_slice(bytes).ok()?;
    if msg["thread"].as_str() != Some(thread) {
        return None;
    }
    let phase = msg["phase"].as_str()?;
    if !matches!(
        phase,
        "idle"
            | "recording"
            | "recognizing"
            | "sending"
            | "sent"
            | "cancelled"
            | "empty"
            | "error"
            | "unconfirmed"
    ) {
        return None;
    }
    let text = msg["text"].as_str()?;
    let started = msg["startedAt"].as_u64()?;
    Some(json!({"op":"voicePreview","thread":thread,"phase":phase,"text":text,"startedAt":started}))
}

// BBDK publishes an odd sequence while writing [sequence, length, UTF-8 JSON].
// Only return a frame read between two matching even sequences. Reopen the
// read-only mapping every time so closing the recorder makes it disappear.
fn snapshot(name: &[u16]) -> Option<Vec<u8>> {
    const CAP: usize = 1 << 20;
    unsafe {
        let mapping = OpenFileMappingW(FILE_MAP_READ, 0, name.as_ptr());
        if mapping.is_null() {
            return None;
        }
        let view = MapViewOfFile(mapping, FILE_MAP_READ, 0, 0, CAP);
        CloseHandle(mapping);
        let base = view.Value.cast::<u32>();
        if base.is_null() {
            return None;
        }
        let seq = base.read_volatile();
        let mut frame = Vec::new();
        if seq != 0 && seq & 1 == 0 {
            fence(Ordering::SeqCst);
            let size = base.add(1).read_volatile() as usize;
            if (1..=CAP - 8).contains(&size) {
                frame.resize(size, 0);
                std::ptr::copy_nonoverlapping(base.add(2).cast::<u8>(), frame.as_mut_ptr(), size);
                fence(Ordering::SeqCst);
                if base.read_volatile() != seq {
                    frame.clear();
                }
            }
        }
        UnmapViewOfFile(view);
        Some(frame)
    }
}
