//! Linux Kitty panes. One thread owns the X11 connection, child processes and
//! their transition from a hidden launch to an embedded terminal.
mod x11;

use crate::{helpers::publish, target, Reply, Target};
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::HashMap,
    env,
    os::unix::fs::PermissionsExt,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::mpsc::{self, RecvTimeoutError},
    thread,
    time::{Duration, Instant},
};
use tauri::{async_runtime, AppHandle, Manager, State, WebviewWindow};
use x11::Display;

#[derive(Deserialize)]
pub struct Layout {
    width: f64,
    height: f64,
    panes: Vec<Rect>,
    focus: Option<String>,
}

#[derive(Deserialize)]
struct Rect {
    id: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

fn kitty_path() -> Option<PathBuf> {
    let home = env::var_os("HOME").map(|h| PathBuf::from(h).join(".local/bin"));
    env::split_paths(&env::var_os("PATH").unwrap_or_default())
        .chain(home)
        .filter(|p| p.is_absolute())
        .map(|p| p.join("kitty"))
        .find(|p| {
            p.metadata()
                .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        })
}

pub fn prepare() {
    // Set GTK's preference before initialization, without changing the shell environment.
    if env::var_os("GDK_BACKEND").is_none()
        && env::var_os("DISPLAY").is_some()
        && kitty_path().is_some()
    {
        gdk::set_allowed_backends("x11,wayland");
    }
}

type Ready = async_runtime::Sender<Reply>;
enum Request {
    Open(String, Target, Ready),
    Close(String),
    Layout(Layout),
    Stop(mpsc::Sender<()>),
}

pub struct Host(Option<mpsc::Sender<Request>>);

impl Host {
    pub fn new(window: &WebviewWindow) -> Self {
        Self(Self::connect(window))
    }

    fn connect(window: &WebviewWindow) -> Option<mpsc::Sender<Request>> {
        let path = kitty_path()?;
        let RawWindowHandle::Xlib(parent) = window.window_handle().ok()?.as_raw() else {
            return None;
        };
        let display = Display::new(parent.window.try_into().ok()?).ok()?;
        let app = window.app_handle().clone();
        let (tx, rx) = mpsc::channel();
        thread::Builder::new()
            .name("workspace-kitty".into())
            .spawn(move || {
                run(app, path, display, rx);
            })
            .ok()?;
        Some(tx)
    }

    fn send(&self, request: Request) -> Reply {
        self.0
            .as_ref()
            .ok_or("内嵌 Kitty 需要 X11 或 XWayland")?
            .send(request)
            .map_err(|_| "内嵌终端已退出".into())
    }

    pub fn shutdown(&self) {
        let (tx, rx) = mpsc::channel();
        if self.send(Request::Stop(tx)).is_ok() {
            let _ = rx.recv_timeout(Duration::from_secs(1));
        }
    }
}

#[tauri::command]
pub fn native_available(host: State<'_, Host>) -> bool {
    host.0.is_some()
}

#[tauri::command]
pub async fn native_open(host: State<'_, Host>, id: String, target: Target) -> Reply {
    if !target::session_id(&id) {
        return Err("无效的终端标识".into());
    }
    let (tx, mut rx) = async_runtime::channel(1);
    host.send(Request::Open(id, target, tx))?;
    rx.recv().await.ok_or("已取消启动 Kitty")?
}

#[tauri::command]
pub fn native_close(host: State<'_, Host>, id: String) -> Reply {
    host.send(Request::Close(id))
}

#[tauri::command]
pub fn native_layout(host: State<'_, Host>, layout: Layout) -> Reply {
    if layout.width < 1. || layout.height < 1. || layout.panes.len() > 4 {
        return Err("无效的终端布局".into());
    }
    host.send(Request::Layout(layout))
}

enum Phase {
    Starting {
        tag: String,
        deadline: Instant,
        ready: Ready,
    },
    Embedded {
        window: u32,
        visible: bool,
    },
}

struct Pane {
    child: Child,
    phase: Phase,
}

impl Drop for Pane {
    fn drop(&mut self) {
        if !matches!(self.child.try_wait(), Ok(Some(_))) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

fn kitty_command(path: &Path, tag: &str, target: &Target) -> Result<Command, String> {
    let mut cmd = Command::new(path);
    cmd.args([
        "--start-as=hidden",
        "--class",
        tag,
        "--title",
        tag,
        "-o",
        "linux_display_server=x11",
        "-o",
        "startup_session=none",
        "-o",
        "remember_window_size=no",
    ]);
    if let Some(home) = env::var_os("HOME") {
        cmd.current_dir(home);
    }
    match target {
        Target::Local => {} // Kitty decides the shell and its environment.
        Target::Ssh(_) | Target::Codex(_) => {
            cmd.args(target::command(target)?.get_argv());
        }
        _ => return Err("内嵌 Kitty 仅支持本地终端、SSH 和远程 Codex".into()),
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    Ok(cmd)
}

fn launch(path: &Path, tag: &str, target: &Target) -> Result<Child, String> {
    kitty_command(path, tag, target)?
        .spawn()
        .map_err(|err| format!("无法启动 Kitty：{err}"))
}

type Panes = HashMap<String, Pane>;

fn run(app: AppHandle, path: PathBuf, mut display: Display, rx: mpsc::Receiver<Request>) {
    let mut panes = Panes::new();
    loop {
        let wait = if panes.is_empty() {
            Duration::MAX
        } else {
            Duration::from_millis(12)
        };
        match rx.recv_timeout(wait) {
            Ok(Request::Open(id, target, ready)) => {
                if panes.contains_key(&id) || panes.len() >= 8 {
                    let _ = ready.try_send(Err("终端已打开或达到数量上限".into()));
                    continue;
                }
                let tag = format!("workspace-{}-{id}", std::process::id());
                match launch(&path, &tag, &target) {
                    Ok(child) => {
                        let deadline = Instant::now() + Duration::from_secs(10);
                        panes.insert(
                            id,
                            Pane {
                                child,
                                phase: Phase::Starting {
                                    tag,
                                    deadline,
                                    ready,
                                },
                            },
                        );
                    }
                    Err(e) => {
                        let _ = ready.try_send(Err(e));
                    }
                }
            }
            Ok(Request::Close(id)) => {
                panes.remove(&id);
            }
            Ok(Request::Layout(layout)) => {
                let _ = display.layout(&mut panes, layout);
            }
            Ok(Request::Stop(done)) => {
                panes.clear();
                let _ = done.send(());
                return;
            }
            Err(RecvTimeoutError::Disconnected) => return,
            Err(RecvTimeoutError::Timeout) => {}
        }
        if display.events(&panes, |msg| publish(&app, msg)).is_err() {
            for id in panes.keys() {
                publish(
                    &app,
                    json!({"op":"nativeExit","id":id,"detail":"X11 连接已断开"}),
                );
            }
            return;
        }
        panes.retain(|id, pane| {
            let exited = !matches!(pane.child.try_wait(), Ok(None));
            let Phase::Starting {
                tag,
                ready,
                deadline,
            } = &pane.phase
            else {
                if exited {
                    publish(&app, json!({"op":"nativeExit","id":id}));
                }
                return !exited;
            };
            if exited || Instant::now() >= *deadline {
                let _ = ready.try_send(Err(
                    "无法嵌入 Kitty，请检查版本是否支持隐藏启动和 X11".into()
                ));
                return false;
            }
            if let Some(window) = display.attach(pane.child.id(), tag) {
                if ready.try_send(Ok(())).is_err() {
                    return false;
                }
                pane.phase = Phase::Embedded {
                    window,
                    visible: false,
                };
            }
            true
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;

    #[test]
    fn kitty_owns_the_local_shell_but_reuses_validated_remote_argv() {
        let command = |value| {
            let target: Target = serde_json::from_value(value).unwrap();
            kitty_command(Path::new("/usr/bin/kitty"), "test-id", &target)
        };
        let local = command(json!({"kind":"local"})).unwrap();
        let prefix: Vec<OsString> = local.get_args().map(Into::into).collect();
        assert_eq!(prefix[0], "--start-as=hidden");
        assert_eq!(local.get_envs().count(), 0);
        for kind in ["ssh", "codex"] {
            let value = json!({"kind":kind, "host":"user@work", "cwd":"~/project's dir"});
            let remote = command(value.clone()).unwrap();
            let argv: Vec<OsString> = remote.get_args().map(Into::into).collect();
            assert!(argv.starts_with(&prefix));
            let pty = target::command(&serde_json::from_value(value).unwrap()).unwrap();
            assert_eq!(&argv[prefix.len()..], pty.get_argv());
            assert_eq!(argv[prefix.len()], "/usr/bin/ssh");
            assert!(command(json!({"kind":kind,"host":"-oProxyCommand=bad"})).is_err());
        }
        assert!(
            command(json!({"kind":"screen-codex","host":"work","session":"0123456789ab"})).is_err()
        );
    }
}
