//! One worker owns the native terminal processes and their window lifetimes.
#[cfg(any(windows, test))]
mod wezterm;
#[cfg(windows)]
mod win32;
#[cfg(target_os = "linux")]
mod x11;

#[cfg(target_os = "linux")]
use std::{
    env,
    os::unix::fs::PermissionsExt,
    process::{Command, Stdio},
};
#[cfg(target_os = "linux")]
use x11::Display;
#[cfg(target_os = "linux")]
type Window = u32;
#[cfg(target_os = "linux")]
const RENDERER: &str = "kitty";
#[cfg(windows)]
use win32::Display;
#[cfg(windows)]
type Window = isize;
#[cfg(windows)]
const RENDERER: &str = "wezterm";

use crate::{helpers::publish, target, Reply, Target};
#[cfg(target_os = "linux")]
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    process::Child,
    sync::mpsc::{self, RecvTimeoutError},
    thread,
    time::{Duration, Instant},
};
use tauri::{async_runtime, AppHandle, Manager, State, WebviewWindow};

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

impl Rect {
    fn pixels(&self, viewport: &Layout, width: u32, height: u32) -> Option<(i32, i32, u32, u32)> {
        let x = |n: f64| {
            (n / viewport.width * f64::from(width))
                .round()
                .clamp(0., f64::from(width)) as i32
        };
        let y = |n: f64| {
            (n / viewport.height * f64::from(height))
                .round()
                .clamp(0., f64::from(height)) as i32
        };
        let (left, top) = (x(self.x), y(self.y));
        let (w, h) = (x(self.x + self.width) - left, y(self.y + self.height) - top);
        (w > 0 && h > 0).then_some((left, top, w as u32, h as u32))
    }
}

#[cfg(target_os = "linux")]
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

#[cfg(target_os = "linux")]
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
        #[cfg(target_os = "linux")]
        let (path, display) = {
            let path = kitty_path()?;
            let RawWindowHandle::Xlib(parent) = window.window_handle().ok()?.as_raw() else {
                return None;
            };
            (path, Display::new(parent.window.try_into().ok()?).ok()?)
        };
        #[cfg(windows)]
        let (path, display) = (
            wezterm::path()?,
            Display::new(window.hwnd().ok()?.0 as isize)?,
        );
        let app = window.app_handle().clone();
        let (tx, rx) = mpsc::channel();
        thread::Builder::new()
            .name(format!("workspace-{RENDERER}"))
            .spawn(move || {
                run(app, path, display, rx);
            })
            .ok()?;
        Some(tx)
    }

    fn send(&self, request: Request) -> Reply {
        self.0
            .as_ref()
            .ok_or("当前环境不支持内嵌终端")?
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
pub fn native_available(host: State<'_, Host>) -> Option<&'static str> {
    host.0.as_ref().map(|_| RENDERER)
}

#[tauri::command]
pub async fn native_open(
    host: State<'_, Host>,
    id: String,
    renderer: String,
    target: Target,
) -> Reply {
    if renderer != RENDERER {
        return Err("当前平台不支持此终端".into());
    }
    if !target::session_id(&id) {
        return Err("无效的终端标识".into());
    }
    let (tx, mut rx) = async_runtime::channel(1);
    host.send(Request::Open(id, target, tx))?;
    rx.recv().await.ok_or("已取消启动本机终端")?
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
        window: Window,
        visible: bool,
    },
}

struct Pane {
    child: Child,
    phase: Phase,
    #[cfg(windows)]
    codex_title: Option<String>,
}

impl Drop for Pane {
    fn drop(&mut self) {
        if !matches!(self.child.try_wait(), Ok(Some(_))) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

#[cfg(target_os = "linux")]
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
    #[cfg(target_os = "linux")]
    let mut cmd = kitty_command(path, tag, target)?;
    #[cfg(windows)]
    let mut cmd = wezterm::command(path, tag, target)?;
    cmd.spawn()
        .map_err(|err| format!("无法启动 {RENDERER}：{err}"))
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
                                #[cfg(windows)]
                                codex_title: matches!(target, Target::Codex(_)).then(String::new),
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
        if display.events(&mut panes, |msg| publish(&app, msg)).is_err() {
            for id in panes.keys() {
                publish(
                    &app,
                    json!({"op":"nativeExit","id":id,"detail":"本机终端窗口连接已断开"}),
                );
            }
            return;
        }
        panes.retain(|id, pane| {
            let exited = !matches!(pane.child.try_wait(), Ok(None));
            #[cfg(windows)]
            let exited = exited || matches!(pane.phase, Phase::Embedded { window, .. } if !display.owns(window, pane.child.id()));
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
                #[cfg(target_os="linux")]
                let reason = "无法嵌入 Kitty，请检查版本是否支持隐藏启动和 X11";
                #[cfg(windows)]
                let reason = "无法嵌入 WezTerm，请检查本机安装和启动配置";
                let _ = ready.try_send(Err(reason.into()));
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

#[cfg(all(test, target_os = "linux"))]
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
