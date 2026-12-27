mod resources;
use crate::{helpers::publish, voice_metrics::Metrics};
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

fn mapping_name(thread: &str) -> Vec<u16> {
    format!(r"Local\BBDK.Voice.{thread}")
        .encode_utf16()
        .chain([0])
        .collect()
}

#[tauri::command]
pub async fn voice_resources(thread: String) -> Result<Value, String> {
    let channel = uuid::Uuid::parse_str(&thread)
        .map_err(|_| "无效的语音通道")?
        .to_string();
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = snapshot(&mapping_name(&channel));
        let frame = bytes
            .as_deref()
            .and_then(|data| serde_json::from_slice::<Value>(data).ok());
        let recorder = frame
            .filter(|msg| msg["thread"] == channel)
            .and_then(|msg| Metrics::read(&msg["metrics"]));
        resources::sample(recorder.map(|m| m.pid))
    })
    .await
    .map_err(crate::explain)
}

impl Preview {
    pub fn subscribe(app: AppHandle, binding: &Value) -> Option<Self> {
        let thread = uuid::Uuid::parse_str(binding["thread"].as_str()?)
            .ok()?
            .to_string();
        let name = mapping_name(&thread);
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
            | "draft"
            | "error"
            | "unconfirmed"
    ) {
        return None;
    }
    let text = msg["text"].as_str()?;
    let started = msg["startedAt"].as_u64()?;
    Some(
        json!({"op":"voicePreview","thread":thread,"phase":phase,"text":text,"startedAt":started,
               "follow":msg["follow"] == true,"metrics":Metrics::read(&msg["metrics"])}),
    )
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preview_preserves_follow_and_unsent_text_without_dispatching_it() {
        let frame = json!({"thread":"base","follow":true,"phase":"draft",
                           "startedAt":1234,"text":"保留在本地"});
        let bytes = serde_json::to_vec(&frame).unwrap();
        let message = payload(&bytes, "base").unwrap();
        assert_eq!(message["op"], "voicePreview");
        assert_eq!(message["follow"], true);
        assert_eq!(message["text"], frame["text"]);
        assert!(message["metrics"].is_null());
        assert!(payload(&bytes, "another").is_none());
    }

    #[test]
    fn a_bad_monitor_extension_cannot_hide_a_draft() {
        let frame = json!({"thread":"base", "phase":"draft", "startedAt":1, "text":"保留",
            "metrics":{"device":"cuda", "pid":99, "history":[{"text":"私密内容"}]}});
        let message = payload(&serde_json::to_vec(&frame).unwrap(), "base").unwrap();
        assert_eq!(message["text"], "保留");
        assert!(message["metrics"].is_null());
    }

    #[test]
    #[ignore = "requires a separate BBDK test channel with one completed synthetic take"]
    fn monitor_reads_test_recorder() {
        let channel = std::env::var("BBDK_TEST_CHANNEL").unwrap();
        let raw = snapshot(&mapping_name(&channel)).unwrap();
        let frame = payload(&raw, &channel).unwrap();
        let metrics = &frame["metrics"];
        let take = &metrics["history"][0];
        assert_eq!(take["phase"], "draft");
        assert_eq!(
            take["totalMs"].as_u64().unwrap(),
            take["waitMs"].as_u64().unwrap() + take["finalMs"].as_u64().unwrap()
        );
        let read = || tauri::async_runtime::block_on(voice_resources(channel.clone())).unwrap();
        let first = read();
        assert_eq!(first["asr"]["pid"], metrics["pid"]);
        assert!(first["asr"]["cpuPct"].is_null());
        thread::sleep(Duration::from_secs(1));
        let sample = read();
        assert!(sample["asr"]["rssBytes"].as_u64().unwrap() > 0);
        assert!(sample["asr"]["cpuPct"].is_number());
        assert!(sample["cpuPct"].is_number());
        assert!(sample["totalBytes"].as_u64().unwrap() > 0);
        println!("{}", json!({"metrics":metrics,"resources":sample}));
    }
}
