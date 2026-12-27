use windows_sys::Win32::{
    Foundation::HWND,
    UI::{
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::*,
    },
};

pub(crate) fn install(window: HWND) -> Result<(), &'static str> {
    if unsafe { SetWindowSubclass(window, Some(menu_proc), 1, 0) } == 0 {
        return Err("无法安装 Workspace 窗口菜单处理程序");
    }
    Ok(())
}

unsafe extern "system" fn menu_proc(
    window: HWND,
    msg: u32,
    wp: usize,
    lp: isize,
    id: usize,
    _: usize,
) -> isize {
    // RegisterHotKey consumes X, so releasing Alt can enter a menu loop that
    // blocks voice events. Alt+Space and mnemonics carry a nonzero character.
    if msg == WM_SYSCOMMAND
        && wp as u32 & 0xfff0 == SC_KEYMENU
        && lp == 0
        && GetMenu(window).is_null()
    {
        return 0;
    }
    if msg == WM_NCDESTROY {
        RemoveWindowSubclass(window, Some(menu_proc), id);
    }
    DefSubclassProc(window, msg, wp, lp)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ptr::{null, null_mut};
    use windows_sys::core::w;

    // Observe commands that reach the next handler without entering a real menu loop.
    unsafe extern "system" fn observe(
        window: HWND,
        msg: u32,
        wp: usize,
        lp: isize,
        _: usize,
        _: usize,
    ) -> isize {
        if msg == WM_SYSCOMMAND {
            return 1;
        }
        DefSubclassProc(window, msg, wp, lp)
    }

    #[test]
    fn alt_release_skips_invisible_menu_but_explicit_commands_still_work() {
        unsafe {
            let window = CreateWindowExW(
                0,
                w!("STATIC"),
                null(),
                WS_OVERLAPPEDWINDOW,
                0,
                0,
                10,
                10,
                null_mut(),
                null_mut(),
                null_mut(),
                null(),
            );
            assert!(!window.is_null());
            assert_ne!(SetWindowSubclass(window, Some(observe), 1, 0), 0);
            install(window).unwrap();
            let send = |cmd: u32, key| SendMessageW(window, WM_SYSCOMMAND, cmd as usize, key);
            assert_eq!(send(SC_KEYMENU, 0), 0);
            assert_eq!(send(SC_KEYMENU | 1, 0), 0);
            assert_eq!(send(SC_KEYMENU, ' ' as isize), 1);
            assert_eq!(send(SC_KEYMENU, 'f' as isize), 1);
            assert_eq!(send(SC_MOUSEMENU, 0), 1);
            assert_eq!(send(SC_CLOSE, 0), 1);
            assert_ne!(SetMenu(window, CreateMenu()), 0);
            assert_eq!(send(SC_KEYMENU, 0), 1);
            DestroyWindow(window);
        }
    }
}
