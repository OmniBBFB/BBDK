use crate::target::valid_target;
use serde_json::{json, Value};
use std::{
    fs,
    io::{ErrorKind, Write},
    path::Path,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};
use tauri::Manager;

fn profile(app: &tauri::AppHandle) -> Result<std::path::PathBuf, String> {
    #[cfg(windows)]
    let base = app.path().local_data_dir();
    #[cfg(not(windows))]
    let base = app.path().config_dir();
    Ok(base.map_err(crate::explain)?.join("Workspace/quota.json"))
}

#[tauri::command]
pub async fn codex_quota(app: tauri::AppHandle) -> Result<Option<Value>, String> {
    let path = profile(&app)?;
    tauri::async_runtime::spawn_blocking(move || read(&path))
        .await
        .map_err(crate::explain)?
        .map_err(|_| "无法读取 Codex 额度".into())
}

#[tauri::command]
pub async fn chat_outcomes(
    app: tauri::AppHandle,
    sessions: std::collections::HashMap<String, i64>,
) -> Result<Option<Value>, String> {
    let path = profile(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let (_, results) = query(&path, include_bytes!("outcomes.py")).ok()??;
        Some(matched_outcomes(&sessions, &results))
    })
    .await
    .map_err(crate::explain)
}

#[tauri::command]
pub async fn chat_titles(
    app: tauri::AppHandle,
    workstation: String,
    peer: String,
    sessions: Vec<String>,
) -> Result<Option<Value>, String> {
    let path = profile(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        if [&workstation, &peer]
            .iter()
            .any(|id| id.is_empty() || id.len() > 256)
            || !(1..=4).contains(&sessions.len())
            || sessions
                .iter()
                .any(|id| id.len() != 36 || uuid::Uuid::parse_str(id).is_err())
        {
            return None;
        }
        let args = json!([workstation, peer, sessions]);
        let script = format!(
            "{}\nprint(json.dumps(titles(*{args}),ensure_ascii=False))\n",
            include_str!("titles.py")
        );
        let (_, results) = query(&path, script.as_bytes()).ok()??;
        let mut titles = json!({});
        for id in sessions {
            if let Some(title) = results[&id]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 512)
            {
                titles[id] = json!(title);
            }
        }
        Some(titles)
    })
    .await
    .map_err(crate::explain)
}

fn matched_outcomes(sessions: &std::collections::HashMap<String, i64>, results: &Value) -> Value {
    let mut selected = json!({});
    for (id, updated) in sessions {
        let row = &results[id];
        if row[0].as_i64() == Some(*updated) && matches!(row[1].as_str(), Some("done" | "error")) {
            selected[id] = row[1].clone();
        }
    }
    selected
}

fn read(path: &Path) -> Result<Option<Value>, ()> {
    let Some((host, limits)) = query(path, include_bytes!("quota.py"))? else {
        return Ok(None);
    };
    summary(&host, &limits).map(Some).ok_or(())
}

fn query(path: &Path, script: &[u8]) -> Result<Option<(String, Value)>, ()> {
    let config = match fs::read(path) {
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(()),
        Ok(bytes) => serde_json::from_slice::<Value>(&bytes).map_err(|_| ())?,
    };
    let host = config["host"]
        .as_str()
        .filter(|h| valid_target(h))
        .ok_or(())?;
    #[cfg(windows)]
    let mut ssh = {
        use std::os::windows::process::CommandExt;
        let mut cmd = Command::new(crate::target::system_path(r"OpenSSH\ssh.exe"));
        cmd.creation_flags(0x08000000);
        cmd
    };
    #[cfg(not(windows))]
    let mut ssh = Command::new("/usr/bin/ssh");
    let mut child = ssh
        .args([
            "-T",
            "-o",
            "BatchMode=yes",
            "-o",
            "StrictHostKeyChecking=yes",
            "-o",
            "ConnectTimeout=6",
            "-o",
            "ClearAllForwardings=yes",
            "--",
            host,
            "timeout 15s python3 -",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| ())?;
    let deadline = Instant::now() + Duration::from_secs(24);
    if child.stdin.take().unwrap().write_all(script).is_ok() {
        while Instant::now() < deadline {
            match child.try_wait() {
                Ok(None) => thread::sleep(Duration::from_millis(100)),
                Ok(Some(status)) if status.success() => {
                    let output = child.wait_with_output().map_err(|_| ())?;
                    let data = serde_json::from_slice(&output.stdout).map_err(|_| ())?;
                    return Ok(Some((host.to_owned(), data)));
                }
                _ => break,
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    Err(())
}

fn summary(host: &str, limits: &Value) -> Option<Value> {
    let windows: Vec<_> = ["primary", "secondary"]
        .into_iter()
        .filter_map(|key| {
            let window = &limits[key];
            let minutes = window["windowDurationMins"].as_u64().filter(|&m| m > 0)?;
            let used = window["usedPercent"].as_u64().filter(|&n| n <= 100)?;
            Some(
                json!({"minutes":minutes,"remaining":100-used,"reset":window["resetsAt"].as_u64()}),
            )
        })
        .collect();
    let credits = &limits["credits"];
    let unlimited = credits["unlimited"] == true;
    let balance = credits["balance"]
        .as_str()
        .filter(|s| s.len() <= 32 && s.parse::<f64>().is_ok_and(f64::is_finite));
    if windows.is_empty() && !unlimited && balance.is_none() {
        return None;
    }
    Some(json!({"host":host,"windows":windows,"balance":balance,"unlimited":unlimited}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn outcomes_only_for_current_chat_revisions() {
        let chat = serde_json::from_value(json!({"alpha":13,"beta":7,"old":4,"missing":1,"odd":2}))
            .unwrap();
        let report = json!({
            "alpha":[13,"done"], "beta":[7,"error"], "old":[3,"done"], "odd":[2,"other"],
            "not_in_workspace":[88,"done"]
        });
        assert_eq!(
            matched_outcomes(&chat, &report),
            json!({"alpha":"done", "beta":"error"})
        );
    }

    #[test]
    fn absent_profile_disables_queries() {
        assert_eq!(
            read(Path::new("missing-quota-profile-for-workspace-test.json")),
            Ok(None)
        );
    }

    #[test]
    fn expose_only_limit_fields_and_keep_zero_balance() {
        let limits = json!({
            "primary":{"usedPercent":5,"windowDurationMins":10080,"resetsAt":1800000000},
            "secondary":{"usedPercent":100,"windowDurationMins":300},
            "planType":"private","credits":{"hasCredits":false,"unlimited":false,"balance":"0"}
        });
        assert_eq!(
            summary("work", &limits),
            Some(json!({
                "host":"work","windows":[{"minutes":10080,"remaining":95,"reset":1800000000},
                                           {"minutes":300,"remaining":0,"reset":null}],
                "balance":"0","unlimited":false
            }))
        );
    }

    #[test]
    fn missing_or_invalid_limits_are_not_zero() {
        assert_eq!(
            summary(
                "work",
                &json!({"primary":{"usedPercent":101,"windowDurationMins":300},
                                            "credits":{"balance":"NaN"}})
            ),
            None
        );
        assert_eq!(
            summary("work", &json!({"credits":{"unlimited":true}})).unwrap()["unlimited"],
            true
        );
    }
}
