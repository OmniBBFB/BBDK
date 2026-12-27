use super::{Layout, Panes, Phase};
use serde_json::json;
use std::{
    ptr::{null, null_mut},
    time::{Duration, Instant},
};
use windows_sys::{
    core::w,
    Win32::{
        Foundation::{HWND, POINT, RECT},
        Graphics::Gdi::MapWindowPoints,
        UI::{
            Input::KeyboardAndMouse::{GetFocus, SetFocus},
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::*,
        },
    },
};

const PANE: *const u16 = w!("BBDK.Workspace.WezTerm");
const SELECTED: *const u16 = w!("BBDK.Workspace.SelectedPane");

pub(super) struct Display {
    parent: isize,
    focus_message: u32,
    focused: isize,
    layout: Option<Layout>,
    next_check: Instant,
}

// SetParent shares the GUI input queues. Keep SetFocus on the Workspace
// thread, leaving the terminal's mouse, keyboard and IME messages intact.
unsafe extern "system" fn workspace_proc(
    parent: HWND,
    msg: u32,
    wp: usize,
    lp: isize,
    focus_message: usize,
    _: usize,
) -> isize {
    if msg == WM_NCDESTROY {
        RemovePropW(parent, SELECTED);
        RemoveWindowSubclass(parent, Some(workspace_proc), focus_message);
    } else if msg as usize == focus_message {
        // During startup WezTerm may activate itself before SetParent returns.
        // Only transfer activation from a terminal that belongs to this host.
        let foreground = GetForegroundWindow();
        if !foreground.is_null()
            && GetPropW(foreground, PANE) == parent
            && GetAncestor(foreground, GA_PARENT) == parent
        {
            SetForegroundWindow(parent);
        }
        let target = lp as HWND;
        if target == parent {
            RemovePropW(parent, SELECTED);
            // Wry forwards WM_SETFOCUS on its parent to WebView2.
            if GetForegroundWindow() == parent
                && (GetFocus().is_null() || GetPropW(GetFocus(), PANE) == parent)
            {
                SetFocus(parent);
            }
        } else if GetAncestor(target, GA_PARENT) == parent && GetPropW(target, PANE) == parent {
            SetPropW(parent, SELECTED, target);
            if GetForegroundWindow() == parent && IsWindowVisible(target) != 0 {
                SetFocus(target);
            }
        }
        return 0;
    } else if msg == WM_PARENTNOTIFY
        && matches!(
            wp as u32 & 0xffff,
            WM_LBUTTONDOWN | WM_MBUTTONDOWN | WM_RBUTTONDOWN
        )
    {
        let point = POINT {
            x: lp as i16 as i32,
            y: (lp >> 16) as i16 as i32,
        };
        let child = ChildWindowFromPointEx(parent, point, CWP_SKIPINVISIBLE);
        if child != parent && GetPropW(child, PANE) == parent {
            SetPropW(parent, SELECTED, child);
            if GetForegroundWindow() == parent {
                SetFocus(child);
            }
        }
    } else if msg == WM_ACTIVATE && wp as u32 & 0xffff == WA_ACTIVE {
        let child = GetPropW(parent, SELECTED);
        if !child.is_null() {
            PostMessageW(parent, focus_message as u32, 0, child as isize);
        }
    }
    DefSubclassProc(parent, msg, wp, lp)
}

fn pid_of(hwnd: HWND) -> u32 {
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
    pid
}

fn child_style(style: u32) -> u32 {
    (style & !(WS_POPUP | WS_OVERLAPPEDWINDOW | WS_MAXIMIZE | WS_MINIMIZE))
        | WS_CHILD
        | WS_CLIPSIBLINGS
}

type Bounds = (i32, i32, u32, u32);

fn bounds(hwnd: HWND, parent: HWND) -> Bounds {
    let mut rect = RECT::default();
    unsafe {
        GetWindowRect(hwnd, &mut rect);
        MapWindowPoints(null_mut(), parent, (&mut rect as *mut RECT).cast(), 2);
    }
    (
        rect.left,
        rect.top,
        (rect.right - rect.left) as u32,
        (rect.bottom - rect.top) as u32,
    )
}

fn place(hwnd: HWND, parent: HWND, area: Option<Bounds>, refresh: bool) {
    unsafe {
        // WezTerm can reapply its top-level decorations on config reload.
        let style = GetWindowLongW(hwnd, GWL_STYLE) as u32;
        let mut flags = SWP_NOACTIVATE | SWP_NOOWNERZORDER;
        if child_style(style) != style {
            SetWindowLongW(hwnd, GWL_STYLE, child_style(style) as i32);
            flags |= SWP_FRAMECHANGED;
        } else if !refresh
            && (style & WS_VISIBLE != 0) == area.is_some()
            && area.is_none_or(|r| bounds(hwnd, parent) == r)
        {
            return;
        }
        if let Some((x, y, w, h)) = area {
            // A queued resize must not re-show a pane after a dialog hides it.
            flags |= if style & WS_VISIBLE == 0 {
                SWP_SHOWWINDOW
            } else {
                SWP_ASYNCWINDOWPOS
            };
            SetWindowPos(hwnd, HWND_TOP, x, y, w as i32, h as i32, flags);
        } else {
            SetWindowPos(
                hwnd,
                HWND_TOP,
                0,
                0,
                0,
                0,
                flags | SWP_HIDEWINDOW | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER,
            );
        }
    }
}

impl Display {
    pub fn new(parent: isize) -> Option<Self> {
        let focus_message = unsafe { RegisterWindowMessageW(w!("BBDK.Workspace.FocusPane")) };
        if focus_message == 0
            || unsafe {
                SetWindowSubclass(
                    parent as HWND,
                    Some(workspace_proc),
                    focus_message as usize,
                    0,
                )
            } == 0
        {
            return None;
        }
        Some(Self {
            parent,
            focus_message,
            focused: 0,
            layout: None,
            next_check: Instant::now(),
        })
    }

    pub fn attach(&mut self, pid: u32, tag: &str) -> Option<isize> {
        let class: Vec<_> = tag.encode_utf16().chain([0]).collect();
        let parent = self.parent as HWND;
        unsafe {
            let hwnd = FindWindowExW(null_mut(), null_mut(), class.as_ptr(), null());
            if hwnd.is_null() || pid_of(hwnd) != pid || !GetWindow(hwnd, GW_OWNER).is_null() {
                return None;
            }
            ShowWindow(hwnd, SW_HIDE);
            let style = GetWindowLongW(hwnd, GWL_STYLE) as u32;
            SetWindowLongW(hwnd, GWL_STYLE, child_style(style) as i32);
            if GetWindowLongW(hwnd, GWL_STYLE) as u32 & WS_CHILD == 0 {
                return None;
            }
            SetParent(hwnd, parent);
            if SetPropW(hwnd, PANE, parent) == 0 || !self.owns(hwnd as isize, pid) {
                return None;
            }
            let flags =
                SWP_NOACTIVATE | SWP_NOSIZE | SWP_NOMOVE | SWP_FRAMECHANGED | SWP_HIDEWINDOW;
            (SetWindowPos(hwnd, HWND_TOP, 0, 0, 0, 0, flags) != 0).then_some(hwnd as isize)
        }
    }

    pub fn owns(&self, window: isize, pid: u32) -> bool {
        let hwnd = window as HWND;
        unsafe {
            pid_of(hwnd) == pid
                && GetAncestor(hwnd, GA_PARENT) == self.parent as HWND
                && GetPropW(hwnd, PANE) == self.parent as HWND
        }
    }

    fn area(&self, layout: &Layout, id: &str) -> Option<Bounds> {
        let rect = layout.panes.iter().find(|r| r.id == id)?;
        let mut client = RECT::default();
        unsafe { GetClientRect(self.parent as HWND, &mut client) };
        rect.pixels(layout, client.right as u32, client.bottom as u32)
    }

    pub fn layout(&mut self, panes: &mut Panes, layout: Layout) -> Result<(), String> {
        let parent = self.parent as HWND;
        let mut focus = (layout.focus.as_deref() == Some("web")).then_some(self.parent);
        for (id, pane) in panes {
            let Phase::Embedded { window, visible } = &mut pane.phase else {
                continue;
            };
            if !self.owns(*window, pane.child.id()) {
                continue;
            }
            let area = self.area(&layout, id);
            *visible = area.is_some();
            place(*window as HWND, parent, area, true);
            if *visible && layout.focus.as_ref() == Some(id) {
                focus = Some(*window);
            } else if !*visible && self.focused == *window {
                focus.get_or_insert(self.parent);
            }
        }
        if let Some(target) = focus {
            unsafe { PostMessageW(parent, self.focus_message, 0, target) };
        }
        self.layout = Some(layout);
        self.next_check = Instant::now() + Duration::from_millis(200);
        Ok(())
    }

    pub fn events(
        &mut self,
        panes: &mut Panes,
        emit: impl Fn(serde_json::Value),
    ) -> Result<(), String> {
        let parent = self.parent as HWND;
        let mut info = GUITHREADINFO {
            cbSize: size_of::<GUITHREADINFO>() as u32,
            ..Default::default()
        };
        let active = unsafe { GetGUIThreadInfo(0, &mut info) != 0 && info.hwndActive == parent };
        let check = Instant::now() >= self.next_check;
        if check {
            self.next_check = Instant::now() + Duration::from_millis(200);
        }
        let mut focused = 0;
        for (id, pane) in panes {
            let Phase::Embedded { window, visible } = pane.phase else {
                continue;
            };
            if check && self.owns(window, pane.child.id()) {
                let area = self
                    .layout
                    .as_ref()
                    .and_then(|layout| self.area(layout, id));
                place(window as HWND, parent, area, false);
                if let Some(previous) = &mut pane.codex_title {
                    let mut buf = [0u16; 512];
                    let len = unsafe {
                        GetWindowTextW(window as HWND, buf.as_mut_ptr(), buf.len() as i32)
                    };
                    let title = String::from_utf16_lossy(&buf[..len as usize]);
                    if title != *previous {
                        emit(json!({"op":"nativeTitle","id":id,"title":title}));
                        *previous = title;
                    }
                }
            }
            if active && visible && info.hwndFocus == window as HWND {
                focused = window;
                if focused != self.focused {
                    emit(json!({"op":"nativeFocus","id":id}));
                }
            }
        }
        self.focused = focused;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct TestWindow(HWND);
    impl TestWindow {
        fn new(class: *const u16) -> Self {
            let hwnd = unsafe {
                CreateWindowExW(
                    0,
                    class,
                    null(),
                    WS_POPUP,
                    0,
                    0,
                    640,
                    400,
                    null_mut(),
                    null_mut(),
                    null_mut(),
                    null(),
                )
            };
            assert!(!hwnd.is_null());
            Self(hwnd)
        }
    }
    impl Drop for TestWindow {
        fn drop(&mut self) {
            unsafe {
                DestroyWindow(self.0);
            }
        }
    }

    #[test]
    fn only_adopt_the_requested_window_and_restore_its_pane_bounds() {
        let parent = TestWindow::new(w!("STATIC"));
        let child = TestWindow::new(w!("EDIT"));
        let mut display = Display::new(parent.0 as isize).unwrap();
        let pid = std::process::id();
        assert_eq!(display.attach(pid, "wrong-class"), None);
        assert_eq!(display.attach(0, "EDIT"), None);
        assert_eq!(display.attach(pid, "EDIT"), Some(child.0 as isize));
        assert!(display.owns(child.0 as isize, pid));
        assert!(!display.owns(child.0 as isize, 0));
        let style = || unsafe { GetWindowLongW(child.0, GWL_STYLE) as u32 };
        assert_eq!(style() & (WS_POPUP | WS_CHILD | WS_VISIBLE), WS_CHILD);
        let area = (20, 30, 400, 250);
        place(child.0, parent.0, Some(area), true);
        assert_eq!(bounds(child.0, parent.0), area);
        assert_ne!(style() & WS_VISIBLE, 0);
        unsafe {
            SetWindowLongW(child.0, GWL_STYLE, (style() | WS_CAPTION) as i32);
            MoveWindow(child.0, 0, 0, 100, 100, 0);
        }
        place(child.0, parent.0, Some(area), false);
        assert_eq!(bounds(child.0, parent.0), area);
        assert_eq!(style() & WS_CAPTION, 0);
        place(child.0, parent.0, None, true);
        assert_eq!(style() & WS_VISIBLE, 0);
        let handle = child.0 as isize;
        drop(child);
        assert!(!display.owns(handle, pid));
    }

    #[test]
    #[ignore = "requires a Windows desktop and WezTerm"]
    fn embed_real_wezterm() {
        use super::super::{wezterm, Pane, Target};
        use std::{process, thread};

        let parent = TestWindow::new(w!("STATIC"));
        let mut display = Display::new(parent.0 as isize).unwrap();
        let tag = format!("workspace-{}-test", process::id());
        let path = wezterm::path().expect("missing wezterm-gui.exe");
        let mut command = wezterm::command(&path, &tag, &Target::Local).unwrap();
        command.args([
            "--domain",
            "local",
            "--",
            "powershell.exe",
            "-NoProfile",
            "-Command",
            "Start-Sleep -Milliseconds 500; [Console]::Title='Working | WorkspaceTitleProbe'; Write-Host 'Test'; Start-Sleep 12",
        ]);
        let deadline = Instant::now() + Duration::from_secs(10);
        let mut pane = Pane {
            child: command.spawn().unwrap(),
            codex_title: Some(String::new()),
            phase: Phase::Starting {
                tag: tag.clone(),
                deadline,
                ready: tauri::async_runtime::channel(1).0,
            },
        };
        let child = loop {
            assert!(pane.child.try_wait().unwrap().is_none(), "WezTerm exited");
            if let Some(window) = display.attach(pane.child.id(), &tag) {
                break window;
            }
            assert!(
                Instant::now() < deadline,
                "WezTerm did not create its window"
            );
            thread::sleep(Duration::from_millis(20));
        };
        assert!(display.owns(child, pane.child.id()));
        let area = (24, 48, 540, 320);
        place(child as HWND, parent.0, Some(area), true);
        assert_eq!(bounds(child as HWND, parent.0), area);
        let pid = pane.child.id();
        pane.phase = Phase::Embedded {
            window: child,
            visible: false,
        };
        let mut panes = Panes::from([("0123456789ab".to_owned(), pane)]);
        let messages = std::cell::RefCell::new(vec![]);
        loop {
            unsafe {
                let mut msg = MSG::default();
                while PeekMessageW(&mut msg, null_mut(), 0, 0, PM_REMOVE) != 0 {
                    TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
            display
                .events(&mut panes, |m| messages.borrow_mut().push(m))
                .unwrap();
            if messages
                .borrow()
                .iter()
                .any(|m| m["op"] == "nativeTitle" && m["title"] == "Working | WorkspaceTitleProbe")
            {
                break;
            }
            assert!(
                Instant::now() < deadline,
                "unexpected titles: {:?}",
                messages.borrow()
            );
            thread::sleep(Duration::from_millis(50));
        }
        drop(panes);
        assert!(!display.owns(child, pid));
    }
}
