use super::{Layout, Panes, Phase, Rect};
use serde_json::json;
use std::collections::HashMap;
use x11rb::{
    connection::Connection,
    protocol::{xproto::*, Event},
    rust_connection::RustConnection,
    CURRENT_TIME, NONE,
};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

pub(super) struct Display {
    conn: RustConnection,
    root: Window,
    parent: Window,
    pid: Atom,
    shortcuts: HashMap<Keycode, String>,
    focused: Option<Window>,
}

impl Display {
    pub fn new(parent: Window) -> Result<Self> {
        let (conn, _) = x11rb::connect(None)?;
        let root = conn.query_tree(parent)?.reply()?.root;
        conn.change_window_attributes(
            parent,
            &ChangeWindowAttributesAux::new().event_mask(EventMask::FOCUS_CHANGE),
        )?
        .check()?;
        let pid = conn.intern_atom(false, b"_NET_WM_PID")?.reply()?.atom;
        let first = conn.setup().min_keycode;
        let keys = conn
            .get_keyboard_mapping(first, conn.setup().max_keycode - first + 1)?
            .reply()?;
        let mut shortcuts = HashMap::new();
        for (offset, syms) in keys
            .keysyms
            .chunks(keys.keysyms_per_keycode.into())
            .enumerate()
        {
            if let Some(c @ ('h' | 'j' | 'k' | 'l' | 'n')) = char::from_u32(syms[0]) {
                shortcuts.insert(
                    first + offset as u8,
                    format!("Key{}", c.to_ascii_uppercase()),
                );
            }
        }
        Ok(Self {
            conn,
            root,
            parent,
            pid,
            shortcuts,
            focused: None,
        })
    }

    // Kitty may also create a short-lived GL probe named "temp". Match the
    // child PID, our private WM_CLASS and the exact hidden title before adoption.
    fn owned(&self, window: Window, pid: u32, tag: &str) -> Result<bool> {
        let c = &self.conn;
        let prop = c
            .get_property(false, window, AtomEnum::WM_CLASS, AtomEnum::STRING, 0, 64)?
            .reply()?;
        if !prop.value.split(|b| *b == 0).any(|s| s == tag.as_bytes()) {
            return Ok(false);
        }
        let title = c
            .get_property(false, window, AtomEnum::WM_NAME, AtomEnum::STRING, 0, 64)?
            .reply()?;
        let owner = c
            .get_property(false, window, self.pid, AtomEnum::CARDINAL, 0, 1)?
            .reply()?;
        Ok(title.value == tag.as_bytes()
            && owner.value32().and_then(|mut iter| iter.next()) == Some(pid)
            && c.get_window_attributes(window)?.reply()?.map_state == MapState::UNMAPPED)
    }

    pub fn attach(&self, pid: u32, tag: &str) -> Option<Window> {
        let c = &self.conn;
        let tree = c.query_tree(self.root).ok()?.reply().ok()?;
        let w = tree
            .children
            .into_iter()
            .rev()
            .find(|&w| self.owned(w, pid, tag).unwrap_or(false))?;
        c.change_window_attributes(
            w,
            &ChangeWindowAttributesAux::new().event_mask(EventMask::STRUCTURE_NOTIFY),
        )
        .ok()?
        .check()
        .ok()?;
        c.reparent_window(w, self.parent, 0, 0).ok()?.check().ok()?;
        // Passive grabs belong to this child alone. Replay every pointer click
        // after handing keyboard focus to the terminal so selection still works.
        c.grab_button(
            false,
            w,
            EventMask::BUTTON_PRESS,
            GrabMode::SYNC,
            GrabMode::ASYNC,
            NONE,
            NONE,
            ButtonIndex::M1,
            ModMask::ANY,
        )
        .ok()?
        .check()
        .ok()?;
        for &key in self.shortcuts.keys() {
            for locks in [
                ModMask::default(),
                ModMask::M2,
                ModMask::LOCK,
                ModMask::M2 | ModMask::LOCK,
            ] {
                c.grab_key(
                    false,
                    w,
                    ModMask::M1 | locks,
                    key,
                    GrabMode::ASYNC,
                    GrabMode::ASYNC,
                )
                .ok()?;
            }
        }
        c.flush().ok()?;
        Some(w)
    }

    pub fn events(&mut self, panes: &Panes, emit: impl Fn(serde_json::Value)) -> Result<()> {
        let c = &self.conn;
        let lookup = |w| {
            panes.iter().find_map(|(id, p)| {
                matches!(p.phase, Phase::Embedded {window,visible:true} if window==w).then_some(id)
            })
        };
        self.focused = self.focused.filter(|&w| lookup(w).is_some());
        while let Some(event) = c.poll_for_event()? {
            match event {
                // On app activation the WM focuses the top-level window. Ignore
                // grabs, synthetic events and focus moves from a child to GTK.
                Event::FocusIn(e)
                    if e.event == self.parent
                        && e.response_type & 0x80 == 0
                        && e.mode == NotifyMode::NORMAL
                        && matches!(e.detail, NotifyDetail::NONLINEAR | NotifyDetail::ANCESTOR) =>
                {
                    if let Some(window) = self.focused {
                        if c.get_input_focus()?.reply()?.focus == self.parent {
                            c.set_input_focus(InputFocus::PARENT, window, CURRENT_TIME)?;
                            c.flush()?;
                        }
                    }
                }
                // Kitty can finish --start-as=hidden after our first map.
                // Only undo a late hide while the current layout still shows it.
                Event::UnmapNotify(e) if lookup(e.window).is_some() => {
                    c.map_window(e.window)?;
                    if self.focused == Some(e.window)
                        && c.get_input_focus()?.reply()?.focus == self.parent
                    {
                        c.set_input_focus(InputFocus::PARENT, e.window, CURRENT_TIME)?;
                    }
                    c.flush()?;
                }
                Event::ButtonPress(e) => {
                    let id = lookup(e.event);
                    if id.is_some() {
                        self.focused = Some(e.event);
                        c.set_input_focus(InputFocus::PARENT, e.event, e.time)?;
                    }
                    c.allow_events(Allow::REPLAY_POINTER, e.time)?;
                    c.flush()?;
                    if let Some(id) = id {
                        emit(json!({"op":"nativeFocus","id":id}));
                    }
                }
                Event::KeyPress(e) => {
                    if let (Some(id), Some(code)) = (lookup(e.event), self.shortcuts.get(&e.detail))
                    {
                        emit(json!({"op":"nativeKey","id":id,"code":code}));
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }

    pub fn layout(&mut self, panes: &mut Panes, layout: Layout) -> Result<()> {
        let c = &self.conn;
        let geometry = c.get_geometry(self.parent)?.reply()?;
        let focus = c.get_input_focus()?.reply()?.focus;
        let active = focus == self.parent
            || panes
                .values()
                .any(|p| matches!(p.phase,Phase::Embedded{window,..} if window==focus));
        let mut next = (layout.focus.as_deref() == Some("web")).then_some(self.parent);
        for (id, pane) in panes {
            let Phase::Embedded { window, visible } = &mut pane.phase else {
                continue;
            };
            let rect = layout
                .panes
                .iter()
                .find(|r| r.id == *id)
                .and_then(|r| r.pixels(&layout, geometry.width, geometry.height));
            if let Some((x, y, width, height)) = rect {
                let area = ConfigureWindowAux::new()
                    .x(x)
                    .y(y)
                    .width(width)
                    .height(height)
                    .stack_mode(StackMode::ABOVE);
                c.configure_window(*window, &area)?;
                if !*visible {
                    c.map_window(*window)?;
                    *visible = true;
                }
                if layout.focus.as_ref() == Some(id) {
                    next = Some(*window);
                }
            } else if *visible {
                if focus == *window {
                    next.get_or_insert(self.parent);
                }
                c.unmap_window(*window)?;
                *visible = false;
            }
        }
        if let Some(w) = next {
            self.focused = (w != self.parent).then_some(w);
            if active && w != focus {
                c.set_input_focus(InputFocus::PARENT, w, CURRENT_TIME)?;
            }
        }
        c.flush()?;
        Ok(())
    }
}

impl Rect {
    fn pixels(&self, viewport: &Layout, width: u16, height: u16) -> Option<(i32, i32, u32, u32)> {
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

#[cfg(test)]
mod tests {
    use super::*;

    fn layout() -> Layout {
        Layout {
            width: 640.,
            height: 400.,
            panes: vec![Rect {
                id: "0123456789ab".into(),
                x: 20.5,
                y: 40.,
                width: 589.5,
                height: 330.,
            }],
            focus: Some("0123456789ab".into()),
        }
    }

    #[test]
    fn layout_uses_physical_edges_and_clips_outside_the_window() {
        let mut layout = layout();
        assert_eq!(
            layout.panes[0].pixels(&layout, 1280, 800),
            Some((41, 80, 1179, 660))
        );
        layout.panes[0].x = -10.;
        layout.panes[0].height = 500.;
        assert_eq!(
            layout.panes[0].pixels(&layout, 1280, 800),
            Some((0, 80, 1159, 720))
        );
        layout.panes[0].y = 401.;
        assert!(layout.panes[0].pixels(&layout, 1280, 800).is_none());
    }

    /// Run with xvfb-run -a cargo test --locked -- --ignored embedded_kitty
    #[test]
    #[ignore = "requires Kitty and a disposable X11 display"]
    fn embedded_kitty() -> Result<()> {
        use crate::native::{kitty_path, launch, Pane, Target};
        use std::time::{Duration, Instant};

        let (outer, screen) = x11rb::connect(None)?;
        let parent = outer.generate_id()?;
        let other = outer.generate_id()?;
        for w in [other, parent] {
            outer
                .create_window(
                    0,
                    w,
                    outer.setup().roots[screen].root,
                    0,
                    0,
                    1280,
                    800,
                    0,
                    WindowClass::INPUT_OUTPUT,
                    0,
                    &CreateWindowAux::new(),
                )?
                .check()?;
            outer.map_window(w)?.check()?;
        }
        let focus_window = |w| -> Result<()> {
            outer
                .set_input_focus(InputFocus::PARENT, w, CURRENT_TIME)?
                .check()?;
            Ok(())
        };
        let mut display = Display::new(parent)?;
        let tag = format!("ws-test-{}", std::process::id());
        let child = launch(&kitty_path().unwrap(), &tag, &Target::Local)?;
        let mut pane = Pane {
            child,
            phase: Phase::Starting {
                tag: tag.clone(),
                deadline: Instant::now(),
                ready: tauri::async_runtime::channel(1).0,
            },
        };
        let deadline = Instant::now() + Duration::from_secs(6);
        let window = loop {
            assert!(
                Instant::now() < deadline,
                "Kitty did not create a hidden window"
            );
            let pid = pane.child.id();
            assert!(display.attach(pid + 1, &tag).is_none());
            assert!(display.attach(pid, "wrong-class").is_none());
            if let Some(w) = display.attach(pid, &tag) {
                break w;
            }
            std::thread::sleep(Duration::from_millis(15));
        };
        assert_eq!(display.conn.query_tree(window)?.reply()?.parent, parent);
        assert_eq!(
            display
                .conn
                .get_window_attributes(window)?
                .reply()?
                .map_state,
            MapState::UNMAPPED
        );
        pane.phase = Phase::Embedded {
            window,
            visible: false,
        };
        let mut panes = Panes::from([("0123456789ab".to_owned(), pane)]);
        let focus = display.conn.get_input_focus()?.reply()?.focus;
        display.layout(&mut panes, layout())?;
        assert_eq!(display.conn.get_input_focus()?.reply()?.focus, focus);
        focus_window(parent)?;
        display.events(&panes, |_| {})?;
        assert_eq!(display.conn.get_input_focus()?.reply()?.focus, window);
        // Simulate a late --start-as=hidden after focus moved to the child.
        display.conn.unmap_window(window)?.check()?;
        display.events(&panes, |_| {})?;
        assert_eq!(
            display
                .conn
                .get_window_attributes(window)?
                .reply()?
                .map_state,
            MapState::VIEWABLE
        );
        assert_eq!(display.conn.get_input_focus()?.reply()?.focus, window);
        let geometry = display.conn.get_geometry(window)?.reply()?;
        assert_eq!(
            (geometry.x, geometry.y, geometry.width, geometry.height),
            (41, 80, 1179, 660)
        );
        // A queued reactivation must never steal focus back from another app.
        focus_window(other)?;
        focus_window(parent)?;
        focus_window(other)?;
        display.events(&panes, |_| {})?;
        assert_eq!(display.conn.get_input_focus()?.reply()?.focus, other);
        focus_window(parent)?;
        display.events(&panes, |_| {})?;
        assert_eq!(display.conn.get_input_focus()?.reply()?.focus, window);

        // A direct move from Kitty to its parent isn't an app reactivation.
        focus_window(parent)?;
        outer
            .send_event(
                false,
                parent,
                EventMask::FOCUS_CHANGE,
                FocusInEvent {
                    response_type: FOCUS_IN_EVENT,
                    event: parent,
                    detail: NotifyDetail::NONLINEAR,
                    mode: NotifyMode::NORMAL,
                    sequence: 0,
                },
            )?
            .check()?;
        display.events(&panes, |_| {})?;
        assert_eq!(display.conn.get_input_focus()?.reply()?.focus, parent);
        display.layout(&mut panes, layout())?;
        let mut updated = layout();
        updated.panes[0].width = 300.;
        updated.focus = Some("web".into());
        display.layout(&mut panes, updated)?;
        assert_eq!(display.conn.get_input_focus()?.reply()?.focus, parent);
        assert_eq!(display.conn.get_geometry(window)?.reply()?.width, 600);
        focus_window(other)?;
        focus_window(parent)?;
        display.events(&panes, |_| {})?;
        assert_eq!(display.conn.get_input_focus()?.reply()?.focus, parent);
        display.layout(&mut panes, layout())?;
        focus_window(other)?;
        display.layout(
            &mut panes,
            Layout {
                panes: vec![],
                focus: None,
                ..layout()
            },
        )?;
        focus_window(parent)?;
        display.events(&panes, |_| {})?;
        assert_eq!(display.conn.get_input_focus()?.reply()?.focus, parent);
        assert_eq!(
            display
                .conn
                .get_window_attributes(window)?
                .reply()?
                .map_state,
            MapState::UNMAPPED
        );
        Ok(())
    }
}
