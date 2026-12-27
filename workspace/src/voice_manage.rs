use serde::{Deserialize, Serialize};

#[derive(Deserialize, Serialize)]
pub struct Reply {
    ok: bool,
    message: String,
}

impl Reply {
    #[cfg(windows)]
    fn failure(message: &str) -> Self {
        Self {
            ok: false,
            message: message.into(),
        }
    }
}

fn arguments(
    thread: &str,
    model: &str,
    expected_pid: u32,
    started_at: i64,
    allow_draft: bool,
) -> Option<Vec<String>> {
    let channel = uuid::Uuid::parse_str(thread).ok()?;
    if !matches!(model, "small" | "large-v3-turbo")
        || expected_pid == 0
        || started_at < 0
        || (allow_draft && started_at == 0)
    {
        return None;
    }
    let mut args = vec![
        "-Channel".into(),
        channel.to_string(),
        "-Model".into(),
        model.into(),
        "-ExpectedPid".into(),
        expected_pid.to_string(),
        "-StartedAt".into(),
        started_at.to_string(),
    ];
    if allow_draft {
        args.push("-AllowDraft".into())
    }
    Some(args)
}

#[cfg(windows)]
#[tauri::command]
pub async fn voice_manage(
    app: tauri::AppHandle,
    thread: String,
    model: String,
    expected_pid: u32,
    started_at: i64,
    allow_draft: bool,
) -> Reply {
    use tauri::Manager;
    let Some(args) = arguments(&thread, &model, expected_pid, started_at, allow_draft) else {
        return Reply::failure("语音操作参数无效，请重新打开语音服务。");
    };
    let Ok(base) = app.path().local_data_dir() else {
        return Reply::failure("无法定位 BBDK 安装目录。");
    };
    let script = base.join(r"bbdk\manage.ps1");
    tauri::async_runtime::spawn_blocking(move || run(&script, args))
        .await
        .ok()
        .flatten()
        .unwrap_or_else(|| {
            Reply::failure("无法启动语音管理，请检查 BBDK 安装和 PowerShell 执行策略。")
        })
}

#[cfg(windows)]
fn run(script: &std::path::Path, args: Vec<String>) -> Option<Reply> {
    use std::{
        os::windows::process::CommandExt,
        process::{Command, Stdio},
        thread,
        time::{Duration, Instant},
    };
    if !script.is_file() {
        return Some(Reply::failure("未安装 BBDK 语音管理脚本，请更新 BBDK。"));
    }
    let mut child = Command::new(crate::target::system_path(
        r"WindowsPowerShell\v1.0\powershell.exe",
    ))
    .creation_flags(0x08000000)
    .args([
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "RemoteSigned",
        "-File",
    ])
    .arg(script)
    .args(args)
    .stdin(Stdio::null())
    .stdout(Stdio::piped())
    .stderr(Stdio::null())
    .spawn()
    .ok()?;
    let deadline = Instant::now() + Duration::from_secs(95);
    while Instant::now() < deadline {
        match child.try_wait() {
            Ok(None) => thread::sleep(Duration::from_millis(100)),
            Ok(Some(status)) if status.success() => {
                let bytes = child.wait_with_output().ok()?.stdout;
                return serde_json::from_slice(
                    bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes),
                )
                .ok();
            }
            Ok(Some(_)) => return None,
            Err(_) => break,
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    Some(Reply::failure("语音管理超时，请核对当前模型和采集状态。"))
}

#[cfg(test)]
mod tests {
    use super::*;
    const CHANNEL: &str = "f422f926-662a-432f-b6fd-dddba2b37214";

    #[test]
    fn restart_identifies_exact_process_and_take() {
        let args = arguments(CHANNEL, "large-v3-turbo", 404, 1770000012345, true).unwrap();
        assert_eq!(
            args,
            [
                "-Channel",
                CHANNEL,
                "-Model",
                "large-v3-turbo",
                "-ExpectedPid",
                "404",
                "-StartedAt",
                "1770000012345",
                "-AllowDraft"
            ]
        );
        let restart = arguments(CHANNEL, "small", 404, 0, false).unwrap();
        assert!(!restart.iter().any(|s| s == "-AllowDraft"));
        let reply: Reply = serde_json::from_str(r#"{"ok":false,"message":"采集繁忙"}"#).unwrap();
        assert!(!reply.ok);
        assert_eq!(reply.message, "采集繁忙");
    }

    #[test]
    fn reject_unrecognized_or_unsafe_restart_arguments() {
        for model in ["unknown", "../large-v3-turbo", "small -AllowDraft"] {
            assert!(arguments(CHANNEL, model, 404, 123, false).is_none());
        }
        assert!(arguments("not-a-channel", "small", 404, 123, false).is_none());
        assert!(arguments(CHANNEL, "small", 0, 123, false).is_none());
        assert!(arguments(CHANNEL, "small", 404, -1, false).is_none());
        assert!(arguments(CHANNEL, "small", 404, 0, true).is_none());
    }
}
