use portable_pty::CommandBuilder;
use serde::Deserialize;
use std::{env, path::Path};

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum Target {
    Local,
    Ssh(Remote),
    Codex(Remote),
    ScreenShell {
        #[serde(flatten)]
        remote: Remote,
        session: String,
    },
    ScreenCodex {
        #[serde(flatten)]
        remote: Remote,
        session: String,
    },
}

#[derive(Deserialize)]
pub struct Remote {
    host: String,
    #[serde(default)]
    cwd: Option<String>,
}

pub fn session_id(value: &str) -> bool {
    value.len() == 12
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub(crate) fn valid_target(value: &str) -> bool {
    let mut parts = value.split('@');
    let valid_part = |part: &str| {
        !part.is_empty()
            && !part.starts_with('-')
            && part
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
    };
    value.len() <= 320
        && valid_part(parts.next().unwrap())
        && parts.next().is_none_or(valid_part)
        && parts.next().is_none()
}

#[cfg(windows)]
pub fn system_path(exe: &str) -> std::path::PathBuf {
    let root = env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
    Path::new(&root).join("System32").join(exe)
}

#[cfg(windows)]
fn local() -> CommandBuilder {
    let mut cmd = CommandBuilder::new(system_path(r"WindowsPowerShell\v1.0\powershell.exe"));
    cmd.arg("-NoLogo");
    cmd
}

#[cfg(not(windows))]
fn local() -> CommandBuilder {
    let fallback = if cfg!(target_os = "macos") {
        "/bin/zsh"
    } else {
        "/bin/bash"
    };
    let shell = env::var("SHELL")
        .ok()
        .filter(|s| Path::new(s).is_absolute() && Path::new(s).is_file())
        .unwrap_or_else(|| fallback.into());
    let mut cmd = CommandBuilder::new(shell);
    cmd.arg("-l");
    cmd
}

fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

impl Remote {
    fn connect(&self, command: Option<&str>) -> Result<CommandBuilder, String> {
        if !valid_target(&self.host) {
            return Err("请输入 SSH 别名、主机名或 user@host".into());
        }
        #[cfg(windows)]
        let mut cmd = CommandBuilder::new(system_path(r"OpenSSH\ssh.exe"));
        #[cfg(not(windows))]
        let mut cmd = CommandBuilder::new("/usr/bin/ssh");
        cmd.args([
            "-tt",
            "-e",
            "none",
            "-o",
            "ConnectTimeout=12",
            "-o",
            "ServerAliveInterval=15",
            "--",
            &self.host,
        ]);
        let cwd = self.cwd.as_deref().unwrap_or("");
        if cwd.chars().any(char::is_control) {
            return Err("目录中不能包含控制字符".into());
        }
        if cwd.is_empty() || cwd == "~" {
            if let Some(run) = command {
                cmd.arg(run);
            }
        } else {
            let path = match cwd.strip_prefix("~/") {
                Some(s) => format!(r#""$HOME"/{}"#, quote(s)),
                None => quote(cwd),
            };
            let run = command.unwrap_or(r#"exec "$SHELL" -l"#);
            cmd.arg(format!("cd -- {path} && {run}"));
        }
        Ok(cmd)
    }
}

pub fn command(target: &Target) -> Result<CommandBuilder, String> {
    let mut cmd = match target {
        Target::Local => local(),
        Target::Ssh(remote) => remote.connect(None)?,
        Target::Codex(remote) => remote.connect(Some(
            r#"exec "$SHELL" -lc 'exec codex "$@"' codex -c 'tui.terminal_title=["status","thread-title"]'"#,
        ))?,
        Target::ScreenShell { remote, session } | Target::ScreenCodex { remote, session } => {
            if !session_id(session) {
                return Err("无效的 Screen 会话标识".into());
            }
            let run = if matches!(target, Target::ScreenCodex { .. }) {
                r#"codex -c 'tui.terminal_title=["status","thread-title"]'"#
            } else {
                r#""$SHELL" -l"#
            };
            remote.connect(Some(&format!(r#"exec env LC_ALL=C.UTF-8 screen -U -d -R -S ws-{session} -T screen-256color env LC_ALL="${{LC_ALL-}}" {run}"#)))?
        }
    };
    if let Some(home) = env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }) {
        cmd.cwd(home);
    }
    if env::var_os("LANG").is_none() {
        cmd.env("LANG", "en_US.UTF-8");
    }
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    Ok(cmd)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn argv(target: Value) -> Result<Vec<String>, String> {
        let cmd = command(&serde_json::from_value(target).unwrap())?;
        Ok(cmd
            .get_argv()
            .iter()
            .map(|s| s.to_string_lossy().into_owned())
            .collect())
    }

    #[test]
    fn ssh_alias_is_a_single_positional_argument() {
        for host in [
            "",
            "-oProxyCommand=sh",
            "a@-X",
            "a@b@c",
            "a@c;sh",
            "a b",
            "a\nb",
            "@x",
            "x@",
        ] {
            assert!(!valid_target(host), "{host:?}");
        }
        for host in ["work", "me@my-host.local", "test_user@127.0.0.1"] {
            let args = argv(json!({"kind":"ssh","host":host})).unwrap();
            assert!(args.ends_with(&["--".to_string(), host.to_string()]));
        }
    }

    #[test]
    fn remote_directory_is_literal_and_screen_is_opt_in() {
        let args = argv(json!({"kind":"codex","host":"work","cwd":"~/a b'$(pwd)"})).unwrap();
        let last = args.last().unwrap();
        assert_eq!(
            last,
            r#"cd -- "$HOME"/'a b'\''$(pwd)' && exec "$SHELL" -lc 'exec codex "$@"' codex -c 'tui.terminal_title=["status","thread-title"]'"#
        );
        assert!(argv(json!({"kind":"ssh","host":"work","cwd":"abc\ndef"})).is_err());
        for kind in ["screen-shell", "screen-codex"] {
            let args = argv(json!({"kind":kind,"host":"work","session":"0a0123456789"})).unwrap();
            assert!(args
                .last()
                .unwrap()
                .contains("LC_ALL=C.UTF-8 screen -U -d -R -S ws-0a0123456789 "));
            assert_eq!(
                args.last()
                    .unwrap()
                    .contains(r#"tui.terminal_title=["status","thread-title"]"#),
                kind == "screen-codex"
            );
            assert!(argv(json!({"kind":kind,"host":"work","session":"a;exit"})).is_err());
        }
    }
}
