use crate::{target, Target};
use std::{
    env,
    path::Path,
    process::{Command, Stdio},
};

#[cfg(windows)]
pub(super) fn path() -> Option<std::path::PathBuf> {
    use std::path::PathBuf;
    let installed = [
        ("ProgramFiles", "WezTerm"),
        ("LOCALAPPDATA", r"Programs\WezTerm"),
        ("USERPROFILE", r"scoop\apps\wezterm\current"),
    ];
    installed
        .into_iter()
        .filter_map(|(key, dir)| env::var_os(key).map(|base| PathBuf::from(base).join(dir)))
        .chain(env::split_paths(&env::var_os("PATH").unwrap_or_default()))
        .chain(
            env::current_exe()
                .ok()
                .and_then(|exe| Some(exe.parent()?.join("WezTerm"))),
        )
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join("wezterm-gui.exe"))
        .find(|file| file.is_file())
}

pub(super) fn command(path: &Path, tag: &str, target: &Target) -> Result<Command, String> {
    let mut cmd = Command::new(path);
    cmd.args([
        // OpenGL can leave a reparented Win32 pane blank while its PTY stays active.
        "--config",
        "front_end='WebGpu'",
        "--config",
        "window_decorations='NONE'",
        "--config",
        "hide_tab_bar_if_only_one_tab=true",
        "--config",
        "adjust_window_size_when_changing_font_size=false",
        "--config",
        "quit_when_all_windows_are_closed=true",
        "--config",
        "check_for_updates=false",
        "start",
        "--always-new-process",
        "--no-auto-connect",
        "--class",
        tag,
        "--position=-30000,-30000",
    ]);
    if let Some(home) = env::var_os("USERPROFILE") {
        cmd.current_dir(home);
    }
    match target {
        Target::Local => {}
        Target::Ssh(_) | Target::Codex(_) => {
            // Run Windows OpenSSH even if the user's default domain is WSL.
            cmd.args(["--domain", "local", "--"])
                .args(target::command(target)?.get_argv());
        }
        _ => return Err("内嵌 WezTerm 仅支持本地终端、SSH 和远程 Codex".into()),
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    Ok(cmd)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::ffi::OsString;

    fn assert_embedded_renderer(cmd: &Command) {
        let options: Vec<_> = cmd.get_args().take_while(|arg| *arg != "start").collect();
        assert!(options
            .windows(2)
            .any(|pair| pair == ["--config", "front_end='WebGpu'"]));
    }

    #[test]
    fn wezterm_uses_the_local_profile_and_isolates_each_window() {
        let cmd = command(Path::new("wezterm-gui.exe"), "only-me", &Target::Local).unwrap();
        assert_embedded_renderer(&cmd);
        let args: Vec<_> = cmd.get_args().collect();
        assert!(args.contains(&std::ffi::OsStr::new("--always-new-process")));
        assert!(args.windows(2).any(|pair| pair == ["--class", "only-me"]));
        assert!(!args.iter().any(|a| *a == "--" || *a == "--skip-config"));
    }

    #[test]
    fn wezterm_uses_validated_ssh_arguments_only_for_supported_sessions() {
        let build = |target: &Target| command(Path::new("wezterm-gui.exe"), "test", target);
        for kind in ["ssh", "codex"] {
            let remote = serde_json::from_value(
                json!({"kind":kind,"host":"user@work","cwd":"~/a b'$(pwd)"}),
            )
            .unwrap();
            let cmd = build(&remote).unwrap();
            assert_embedded_renderer(&cmd);
            let args: Vec<OsString> = cmd.get_args().map(Into::into).collect();
            let split = args.iter().position(|s| s == "--").unwrap();
            assert_eq!(
                &args[split + 1..],
                target::command(&remote).unwrap().get_argv()
            );
            let invalid =
                serde_json::from_value(json!({"kind":kind,"host":"-oProxyCommand=bad"})).unwrap();
            assert!(build(&invalid).is_err());
        }
        let screen = serde_json::from_value(
            json!({"kind":"screen-shell","host":"work","session":"0123456789ab"}),
        )
        .unwrap();
        assert!(build(&screen).is_err());
    }
}
