#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod helpers;
#[cfg(windows)]
mod key_menu;
#[cfg(any(windows, target_os = "linux"))]
mod native;
mod quota;
mod target;
#[cfg(any(windows, test))]
mod voice_manage;
#[cfg(any(windows, test))]
mod voice_metrics;
#[cfg(windows)]
mod win;
use portable_pty::{native_pty_system, Child, MasterPty, PtySize};
use std::{
    collections::HashMap,
    io::{Read, Write},
    sync::{
        mpsc::{self, SyncSender},
        Arc, Mutex,
    },
    thread,
};
use target::{command, Target};
use tauri::{
    ipc::{Channel, InvokeResponseBody},
    Manager, State,
};

fn size(rows: u16, cols: u16) -> PtySize {
    PtySize {
        rows: rows.clamp(1, 1000),
        cols: cols.clamp(2, 2000),
        ..Default::default()
    }
}

struct Session {
    master: Box<dyn MasterPty + Send>,
    child: Box<dyn Child + Send + Sync>,
    input: SyncSender<String>,
    permit: SyncSender<()>,
}

impl Drop for Session {
    fn drop(&mut self) {
        if !matches!(self.child.try_wait(), Ok(Some(_))) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

type Sessions = Arc<Mutex<HashMap<u32, Session>>>;
type Reply = Result<(), String>;

fn explain(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn start(
    sessions: Sessions,
    id: u32,
    target: Target,
    rows: u16,
    cols: u16,
    output: Channel,
) -> Reply {
    let mut all = sessions.lock().map_err(explain)?;
    if all.contains_key(&id) || all.len() >= 8 {
        return Err("请先关闭不需要的终端".into());
    }
    let cmd = command(&target)?;
    let pair = native_pty_system()
        .openpty(size(rows, cols))
        .map_err(explain)?;
    let mut reader = pair.master.try_clone_reader().map_err(explain)?;
    let mut writer = pair.master.take_writer().map_err(explain)?;
    let child = pair.slave.spawn_command(cmd).map_err(explain)?;
    drop(pair.slave);

    let (input, writes) = mpsc::sync_channel::<String>(64);
    // Each xterm write callback returns one permit. A slow WebView must backpressure the PTY.
    let (permit, permits) = mpsc::sync_channel(16);
    for _ in 0..16 {
        permit.send(()).unwrap();
    }
    all.insert(
        id,
        Session {
            master: pair.master,
            child,
            input,
            permit,
        },
    );
    drop(all);

    thread::spawn(move || {
        for text in writes {
            if writer.write_all(text.as_bytes()).is_err() {
                break;
            }
        }
    });
    thread::spawn(move || {
        let mut buf = [0u8; 16384];
        while permits.recv().is_ok() {
            let n = match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => n,
                Err(_) => break,
            };
            if output
                .send(InvokeResponseBody::Raw(buf[..n].to_vec()))
                .is_err()
            {
                break;
            }
        }
        let session = sessions.lock().unwrap().remove(&id);
        drop(session);
        let _ = output.send(InvokeResponseBody::Raw(Vec::new()));
    });
    Ok(())
}

#[tauri::command]
fn open_pty(
    sessions: State<'_, Sessions>,
    id: u32,
    target: Target,
    rows: u16,
    cols: u16,
    output: Channel,
) -> Reply {
    start(sessions.inner().clone(), id, target, rows, cols, output)
}

#[tauri::command]
fn input_pty(sessions: State<'_, Sessions>, id: u32, data: String) -> Reply {
    let all = sessions.lock().map_err(explain)?;
    let session = all.get(&id).ok_or("终端已退出")?;
    session
        .input
        .try_send(data)
        .map_err(|_| "写入失败，请检查终端连接".into())
}

#[tauri::command]
fn ack_pty(sessions: State<'_, Sessions>, id: u32) {
    if let Some(session) = sessions.lock().unwrap().get(&id) {
        let _ = session.permit.try_send(());
    }
}

#[tauri::command]
fn resize_pty(sessions: State<'_, Sessions>, id: u32, rows: u16, cols: u16) -> Reply {
    if let Some(session) = sessions.lock().map_err(explain)?.get(&id) {
        session.master.resize(size(rows, cols)).map_err(explain)?;
    }
    Ok(())
}

#[tauri::command]
fn close_pty(sessions: State<'_, Sessions>, id: u32) {
    let session = sessions.lock().unwrap().remove(&id);
    drop(session);
}

// X11 keeps clipboard ownership only while this handle is alive.
#[derive(Default)]
struct Clipboard(Mutex<Option<arboard::Clipboard>>);

impl Clipboard {
    fn access<T>(
        &self,
        action: impl FnOnce(&mut arboard::Clipboard) -> Result<T, arboard::Error>,
    ) -> Result<T, String> {
        let mut slot = self.0.lock().map_err(explain)?;
        let handle = match slot.as_mut() {
            Some(handle) => handle,
            None => slot.insert(arboard::Clipboard::new().map_err(explain)?),
        };
        action(handle).map_err(explain)
    }
}

#[tauri::command]
fn clipboard_read(clipboard: State<'_, Clipboard>) -> Result<String, String> {
    clipboard.access(arboard::Clipboard::get_text)
}

#[tauri::command]
fn clipboard_write(clipboard: State<'_, Clipboard>, text: String) -> Reply {
    clipboard.access(|handle| handle.set_text(text))
}

#[cfg(any(windows, test))]
fn outtray_url(raw: &str) -> Option<tauri::Url> {
    if !(raw.starts_with("http://127.0.0.1:8766/") || raw.starts_with("http://127.0.0.1:28766/"))
        || raw.contains('\\')
        || raw.chars().any(char::is_control)
    {
        return None;
    }
    let mut url = tauri::Url::parse(raw).ok()?;
    if url.scheme() != "http" || !matches!(url.authority(), "127.0.0.1:8766" | "127.0.0.1:28766") {
        return None;
    }
    url.set_port(Some(28766)).ok()?;
    Some(url)
}

#[cfg(windows)]
#[tauri::command]
fn open_outtray(url: String) -> Reply {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::UI::{Shell::ShellExecuteW, WindowsAndMessaging::SW_SHOWNORMAL};

    let target = outtray_url(&url).ok_or("无效的 Outtray 链接")?;
    let wide: Vec<u16> = target.as_str().encode_utf16().chain([0]).collect();
    let result = unsafe {
        ShellExecuteW(
            null_mut(),
            windows_sys::w!("open"),
            wide.as_ptr(),
            null(),
            null(),
            SW_SHOWNORMAL,
        )
    };
    if result as isize <= 32 {
        return Err("无法打开默认浏览器".into());
    }
    Ok(())
}

fn trusted(url: &tauri::Url) -> bool {
    if cfg!(windows) {
        url.scheme() == "http" && url.authority() == "tauri.localhost"
    } else {
        url.scheme() == "tauri" && url.authority() == "localhost"
    }
}

#[cfg(not(any(windows, target_os = "linux")))]
#[tauri::command]
fn native_available() -> Option<&'static str> {
    None
}

fn main() {
    #[cfg(target_os = "linux")]
    native::prepare();
    #[cfg(windows)]
    if !win::first_instance() {
        return;
    }
    tauri::Builder::default()
        .setup(|app| {
            let config = &app.config().app.windows[0];
            let _window = tauri::WebviewWindowBuilder::from_config(app, config)?
                .on_navigation(trusted)
                .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
                .build()?;
            #[cfg(windows)]
            key_menu::install(_window.hwnd()?.0)?;
            #[cfg(any(windows, target_os = "linux"))]
            app.manage(native::Host::new(&_window));
            Ok(())
        })
        .manage(helpers::Helpers::default())
        .manage(Sessions::default())
        .manage(Clipboard::default())
        .invoke_handler(tauri::generate_handler![
            helpers::helper_send,
            quota::codex_quota,
            quota::chat_outcomes,
            quota::chat_titles,
            #[cfg(windows)]
            helpers::reverse_tunnel,
            #[cfg(windows)]
            open_outtray,
            #[cfg(windows)]
            win::voice_resources,
            #[cfg(windows)]
            voice_manage::voice_manage,
            #[cfg(not(any(windows, target_os = "linux")))]
            native_available,
            #[cfg(any(windows, target_os = "linux"))]
            native::native_available,
            #[cfg(any(windows, target_os = "linux"))]
            native::native_open,
            #[cfg(any(windows, target_os = "linux"))]
            native::native_close,
            #[cfg(any(windows, target_os = "linux"))]
            native::native_layout,
            open_pty,
            input_pty,
            ack_pty,
            resize_pty,
            close_pty,
            clipboard_read,
            clipboard_write
        ])
        .on_window_event(|window, event| {
            if matches!(event, tauri::WindowEvent::Destroyed) {
                #[cfg(any(windows, target_os = "linux"))]
                window.state::<native::Host>().shutdown();
                window.state::<helpers::Helpers>().shutdown();
                let sessions = window.state::<Sessions>();
                let old = std::mem::take(&mut *sessions.lock().unwrap());
                drop(old);
            }
        })
        .run(tauri::generate_context!())
        .expect("无法启动 Workspace");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn outtray_links_stay_on_the_windows_loopback_tunnel() {
        for port in [8766, 28766] {
            let url = format!("http://127.0.0.1:{port}/diff/x?line=24&file=a%20b#row");
            let target = outtray_url(&url).unwrap();
            assert_eq!(
                target.as_str(),
                "http://127.0.0.1:28766/diff/x?line=24&file=a%20b#row"
            );
            assert!(!trusted(&target));
        }
        for invalid in [
            "http://127.0.0.1:8766@host.example/",
            "http://user@127.0.0.1:8766/",
            "http://127.0.0.1.example:8766/",
            "http://127.0.0.1:8766/\\example.org/",
            "http://127.0.0.1:8766/\0abc",
            "http://127.0.0.1:8766/\nabc",
            "http://127.0.0.1:8767/",
            "https://127.0.0.1:8766/",
            "file:///etc/hosts",
        ] {
            assert!(outtray_url(invalid).is_none(), "{invalid}");
        }
    }

    #[test]
    fn only_the_embedded_app_can_navigate() {
        let app = if cfg!(windows) {
            "http://tauri.localhost"
        } else {
            "tauri://localhost"
        };
        assert!(trusted(
            &tauri::Url::parse(&format!("{app}/index.html")).unwrap()
        ));
        for url in [
            format!("{app}:8080/"),
            format!("{app}.example.org/"),
            "https://example.org".into(),
            "file:///etc/hosts".into(),
        ] {
            assert!(!trusted(&tauri::Url::parse(&url).unwrap()), "{url}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn login_shell_has_real_tty_and_resizes() {
        use std::time::Duration;
        let sessions = Sessions::default();
        let (tx, rx) = mpsc::channel();
        let output = Channel::new(move |payload| {
            if let InvokeResponseBody::Raw(bytes) = payload {
                let _ = tx.send(bytes);
            }
            Ok(())
        });
        start(sessions.clone(), 1, Target::Local, 24, 80, output).unwrap();
        {
            let all = sessions.lock().unwrap();
            let session = &all[&1];
            session.master.resize(size(38, 94)).unwrap();
            session
                .input
                .send("stty size; printf '\\344\\270\\255\\346\\226\\207'; exit\n".into())
                .unwrap();
        }
        let mut data = vec![];
        loop {
            let bytes = rx.recv_timeout(Duration::from_secs(8)).unwrap();
            if bytes.is_empty() {
                break;
            }
            data.extend(bytes);
            if let Some(session) = sessions.lock().unwrap().get(&1) {
                let _ = session.permit.try_send(());
            }
        }
        let text = String::from_utf8_lossy(&data);
        assert!(text.contains("38 94") && text.contains("中文"), "{text}");
        assert!(sessions.lock().unwrap().is_empty());
    }
}
