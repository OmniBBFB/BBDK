use crate::{explain, target::session_id, Reply};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    env,
    io::{BufRead, BufReader, Write},
    process::{Child, Command, Stdio},
    sync::{mpsc, Arc, Mutex},
    thread,
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, State};

// Only the existing Go helper reads the pairing. The host checks for a file
// so an empty profile never has to launch the helper on startup.
#[tauri::command]
pub fn has_remote_profile(app: AppHandle) -> bool {
    #[cfg(windows)]
    let profile = app
        .path()
        .local_data_dir()
        .map(|base| base.join("Workspace/remote.dat"));
    #[cfg(not(windows))]
    let profile = app
        .path()
        .config_dir()
        .map(|base| base.join("Workspace/remote.json"));
    profile.is_ok_and(|path| path.is_file())
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Remote,
    Wsl,
}

impl Kind {
    fn command(self) -> Result<Command, String> {
        let path = env::current_exe().map_err(explain)?;
        let folder = path.parent().ok_or("找不到应用目录")?;
        let program = match self {
            Self::Remote => Command::new(folder.join(if cfg!(windows) {
                "Workspace.Remote.exe"
            } else {
                "Workspace.Remote"
            })),
            #[cfg(not(windows))]
            Self::Wsl => return Err("WSL 会话仅适用于 Windows".into()),
            #[cfg(windows)]
            Self::Wsl => wsl_script(folder, "bridge.py")?,
        };
        Ok(program)
    }
}

#[cfg(windows)]
fn wsl_script(folder: &std::path::Path, name: &str) -> Result<Command, String> {
    let script = folder.join("app").join(name);
    let s = script.to_str().ok_or("WSL 路径无效")?;
    let s = s.strip_prefix(r"\\?\").unwrap_or(s);
    let drive = s
        .as_bytes()
        .first()
        .copied()
        .filter(u8::is_ascii_alphabetic)
        .ok_or("WSL 需要本机磁盘")?;
    if !s[1..].starts_with(":\\") || !script.is_file() {
        return Err(format!("请检查安装目录中的 app/{name}"));
    }
    let mount = format!(
        "/mnt/{}/{}",
        (drive as char).to_ascii_lowercase(),
        s[3..].replace('\\', "/")
    );
    let mut cmd = Command::new(crate::target::system_path("wsl.exe"));
    cmd.args(["--exec", "python3", "-u", &mount]);
    Ok(cmd)
}

#[cfg(windows)]
#[tauri::command]
pub async fn reverse_tunnel(action: String) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || tunnel_action(&action))
        .await
        .map_err(explain)?
}

#[cfg(windows)]
fn tunnel_action(action: &str) -> Result<Value, String> {
    use std::os::windows::process::CommandExt;
    let path = env::current_exe().map_err(explain)?;
    let folder = path.parent().ok_or("找不到应用目录")?;
    let mut cmd = wsl_script(folder, "reverse.py")?;
    cmd.creation_flags(0x08000000)
        .stdin(Stdio::null())
        .stderr(Stdio::null());
    match action {
        "start" => {
            // A separate wsl.exe keeps the distro alive when all panes close.
            cmd.arg("run")
                .stdout(Stdio::null())
                .spawn()
                .map_err(explain)?;
            Ok(json!({"state":"starting","host":"","detail":""}))
        }
        "status" | "stop" => {
            let output = cmd.arg(action).output().map_err(explain)?;
            if !output.status.success() {
                return Err("无法访问反向连接，请检查 WSL 和 Python 3".into());
            }
            serde_json::from_slice(&output.stdout).map_err(|_| "无法读取反向连接状态".into())
        }
        _ => Err("未知的反向连接操作".into()),
    }
}

fn validate(msg: &Value) -> Result<Kind, String> {
    let id = msg["id"].as_str().ok_or("无效的请求标识")?;
    let op = msg["op"].as_str().ok_or("缺少请求类型")?;
    if op == "remote" {
        if id.len() != 36
            || uuid::Uuid::parse_str(id).is_err()
            || !msg["method"].is_string()
            || !msg["params"].is_object()
        {
            return Err("无效的直连请求".into());
        }
        return Ok(Kind::Remote);
    }
    if !session_id(id)
        || !matches!(
            op,
            "open" | "close" | "resize" | "input" | "voiceInfo" | "voiceReply"
        )
    {
        return Err("无效的 WSL 请求".into());
    }
    if op == "open" && !matches!(msg["kind"].as_str(), Some("local" | "native")) {
        return Err("未知的 WSL 会话类型".into());
    }
    if op == "voiceReply" {
        let take = msg["take"].as_str().unwrap_or_default();
        let valid = match msg["kind"].as_str() {
            Some("draft" | "unconfirmed" | "sent") => true,
            Some("managed") => {
                msg["pane"].as_str().is_some_and(session_id)
                    && msg["thread"]
                        .as_str()
                        .is_some_and(|s| uuid::Uuid::parse_str(s).is_ok())
            }
            _ => false,
        };
        if !valid || take.len() != 32 || !take.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("无效的语音回执".into());
        }
    }
    Ok(Kind::Wsl)
}

#[derive(Default)]
pub struct Helpers {
    remote: Slot,
    wsl: Slot,
}

type Slot = Arc<Mutex<Option<Running>>>;

struct Running {
    child: Child,
    queue: mpsc::SyncSender<Vec<u8>>,
    pending: HashSet<String>,
    voice: bool,
    #[cfg(windows)]
    preview: Option<crate::win::Preview>,
}

impl Running {
    fn stop(mut self) {
        // EOF gives bridge.py a chance to close its PTYs and SSH control sockets.
        // Bound the wait in case the helper is blocked on a remote connection.
        drop(self.queue);
        #[cfg(windows)]
        drop(self.preview);
        for _ in 0..25 {
            if matches!(self.child.try_wait(), Ok(Some(_))) {
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Helpers {
    pub fn shutdown(&self) {
        for slot in [&self.remote, &self.wsl] {
            let old = slot.lock().unwrap().take();
            if let Some(child) = old {
                child.stop();
            }
        }
    }
}

pub fn publish(app: &AppHandle, data: Value) {
    let _ = app.emit("workspace-message", data);
}

// A reader and a writer may notice the same broken pipe. Only the active
// helper can drain its own pending requests, never a replacement's queue.
fn disconnect(app: &AppHandle, kind: Kind, slot: &Slot, pid: u32) {
    let mut guard = slot.lock().unwrap();
    if guard.as_ref().is_none_or(|s| s.child.id() != pid) {
        return;
    }
    let mut child = guard.take().unwrap();
    drop(guard);
    let pending = std::mem::take(&mut child.pending);
    let voice = child.voice;
    child.stop();
    let detail = "WSL 服务已断开，请检查默认发行版与 Python 3。";
    for id in pending {
        publish(
            app,
            match kind {
                Kind::Remote => json!({"op":"remote","id":id,"error":"helper"}),
                Kind::Wsl => json!({"op":"exit","id":id,"detail":detail}),
            },
        );
    }
    if voice {
        publish(app, json!({"op":"voiceError","detail":detail}));
    }
}

fn receive(app: &AppHandle, kind: Kind, slot: &Slot, pid: u32, msg: Value) -> bool {
    let mut guard = slot.lock().unwrap();
    let Some(active) = guard.as_mut().filter(|s| s.child.id() == pid) else {
        return false;
    };
    let id = msg["id"].as_str().unwrap_or_default();
    let op = msg["op"].as_str().unwrap_or_default();
    match (kind, op) {
        (Kind::Remote, "remoteChanged") => {}
        (Kind::Remote, "remote") => {
            let valid = match (msg.get("result"), msg.get("error")) {
                (Some(result), None) => result.is_object(),
                (None, Some(error)) => error.is_string(),
                _ => false,
            };
            if !valid || !active.pending.remove(id) {
                return false;
            }
        }
        (Kind::Wsl, "exit") => {
            if !active.pending.remove(id) {
                return true;
            }
        }
        (Kind::Wsl, "output" | "agentState") => {
            if !active.pending.contains(id) {
                return true;
            }
        }
        (Kind::Wsl, "voiceInfo" | "voiceState" | "voiceError" | "voiceTake") if active.voice =>
        {
            #[cfg(windows)]
            match op {
                "voiceInfo" => active.preview = crate::win::Preview::subscribe(app.clone(), &msg),
                "voiceError" => active.preview = None,
                _ => {}
            }
        }
        _ => return false,
    }
    drop(guard);
    publish(app, msg);
    true
}

fn spawn(kind: Kind, slot: Slot, app: AppHandle) -> Result<Running, String> {
    let mut cmd = kind.command()?;
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(explain)?;
    let pid = child.id();
    let mut input = child.stdin.take().unwrap();
    let output = child.stdout.take().unwrap();
    let (queue, writes) = mpsc::sync_channel::<Vec<u8>>(256);
    let writer_slot = slot.clone();
    let writer_app = app.clone();
    thread::spawn(move || {
        for frame in writes {
            if input.write_all(&frame).is_err() {
                disconnect(&writer_app, kind, &writer_slot, pid);
                return;
            }
        }
    });
    thread::spawn(move || {
        for line in BufReader::new(output).lines() {
            let Some(msg) = line.ok().and_then(|s| serde_json::from_str(&s).ok()) else {
                break;
            };
            if !receive(&app, kind, &slot, pid, msg) {
                break;
            }
        }
        disconnect(&app, kind, &slot, pid);
    });
    Ok(Running {
        child,
        queue,
        pending: HashSet::new(),
        voice: false,
        #[cfg(windows)]
        preview: None,
    })
}

#[tauri::command]
pub fn helper_send(app: AppHandle, helpers: State<'_, Helpers>, message: Value) -> Reply {
    let kind = validate(&message)?;
    let id = message["id"].as_str().unwrap();
    let op = message["op"].as_str().unwrap();
    let slot = match kind {
        Kind::Remote => &helpers.remote,
        Kind::Wsl => &helpers.wsl,
    };
    let mut guard = slot.lock().map_err(explain)?;
    if op == "voiceReply" && !guard.as_ref().is_some_and(|s| s.voice) {
        return Err("语音连接已关闭".into());
    }
    if matches!(op, "input" | "resize" | "close")
        && !guard.as_ref().is_some_and(|s| s.pending.contains(id))
    {
        return Ok(());
    }
    if guard.is_none() {
        *guard = Some(spawn(kind, slot.clone(), app)?);
    }
    let active = guard.as_mut().unwrap();
    if kind == Kind::Remote && active.pending.contains(id) {
        return Err("重复的直连请求".into());
    }
    let mut frame = serde_json::to_vec(&message).map_err(explain)?;
    if kind == Kind::Remote && frame.len() >= 1024 * 1024 {
        return Err("直连请求过大".into());
    }
    frame.push(b'\n');
    active
        .queue
        .try_send(frame)
        .map_err(|_| "组件暂不可用，请稍后重试")?;
    match op {
        "open" | "remote" => {
            active.pending.insert(id.to_string());
        }
        "close" => {
            active.pending.remove(id);
        }
        "voiceInfo" => active.voice = true,
        _ => {}
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn require_an_identified_take_and_known_destination() {
        let mut reply = json!({"op":"voiceReply","id":"000000000001",
            "take":"0123456789abcdef0123456789abcdef","kind":"managed",
            "pane":"0123456789ab","thread":"11111111-2222-4333-8444-555555555555"});
        assert!(matches!(validate(&reply), Ok(Kind::Wsl)));
        reply["thread"] = json!("unknown");
        assert!(validate(&reply).is_err());
        reply["kind"] = json!("input");
        assert!(validate(&reply).is_err());
        reply["kind"] = json!("draft");
        assert!(matches!(validate(&reply), Ok(Kind::Wsl)));
        reply["take"] = json!("");
        assert!(validate(&reply).is_err());
    }

    #[test]
    fn only_known_routes_pass() {
        let id = "0123456789ab";
        for kind in ["local", "native"] {
            assert!(matches!(
                validate(&json!({"id":id,"op":"open","kind":kind})),
                Ok(Kind::Wsl)
            ));
        }
        assert!(validate(&json!({"id":id,"op":"open"})).is_err());
        for kind in ["codex", "shell"] {
            assert!(validate(&json!({"id":id,"op":"open","kind":kind})).is_err());
        }
        assert!(validate(&json!({"id":id,"op":"remote","params":{},"method":"info"})).is_err());
        assert!(validate(&json!({"id":id,"op":"spawn"})).is_err());
        assert!(matches!(
            validate(
                &json!({"id":"11111111-2222-4333-8444-555555555555","op":"remote","method":"info","params":{}})
            ),
            Ok(Kind::Remote)
        ));
    }
}
