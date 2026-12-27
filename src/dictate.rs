use bbdk::asr::LocalAsr;
use bbdk::{prepare_delivery, TargetMatch};
use std::ffi::OsStr;
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

#[derive(Clone, Copy)]
pub enum Mode<'a> {
    Terminal,
    Draft,
    Clipboard,
    Chat(&'a str),
}

pub fn whatever_talk(python: &OsStr, config: Option<&OsStr>) -> Result<(), String> {
    if !cfg!(windows) {
        return Err("bbdk whatever-talk requires a Windows desktop".into());
    }
    // Supply the bundled modules over stdin to stay within Windows' command-line limit.
    let mut modules = bbdk::asr::ASR_MODULES.to_vec();
    modules.push(("dictate", include_str!("../asr/dictate.py")));
    let payload = serde_json::to_vec(&modules).map_err(|e| e.to_string())?;
    let mut child = Command::new(python)
        .args([
            "-X",
            "utf8",
            "-u",
            "-c",
            concat!(
                include_str!("../asr/bootstrap.py"),
                "\n",
                include_str!("../asr/talk.py")
            ),
        ])
        .args(config)
        .env("HF_HUB_OFFLINE", "1")
        .stdin(Stdio::piped())
        .spawn()
        .map_err(|e| format!("start Whatever Talk: {e}"))?;
    let sent = child.stdin.take().expect("piped stdin").write_all(&payload);
    let status = child.wait().map_err(|e| e.to_string())?;
    sent.map_err(|e| e.to_string())?;
    if !status.success() {
        return Err(format!("Whatever Talk exited with {status}"));
    }
    Ok(())
}

fn send_to_chat(thread: &str, text: &str) -> io::Result<()> {
    let mut bridge = Command::new("wsl.exe")
        .args([
            "--exec",
            "python3",
            "-X",
            "utf8",
            "-c",
            include_str!("../chat/input.py"),
            "send",
            thread,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("WSL_UTF8", "1")
        .spawn()?;
    let mut input = bridge.stdin.take().expect("piped stdin");
    let write = input.write_all(text.as_bytes());
    drop(input);
    let result = bridge.wait_with_output()?;
    write?;
    if !result.status.success() {
        let diagnostics = String::from_utf8_lossy(&result.stderr);
        let detail = diagnostics
            .lines()
            .last()
            .unwrap_or("请检查 WSL 和工作机连接");
        return Err(io::Error::other(format!(
            "{}：{}",
            result.status,
            detail.trim()
        )));
    }
    eprintln!("{}", String::from_utf8_lossy(&result.stdout).trim());
    Ok(())
}

fn send_final(thread: &str, text: &str) -> &'static str {
    if text.is_empty() {
        return "empty";
    }
    if let Err(error) = send_to_chat(thread, text) {
        eprintln!("本句未取得发送确认，请核对会话：{error}");
        return "unconfirmed";
    }
    "sent"
}

fn live_chat(
    python: &OsStr,
    config: Option<&Path>,
    thread: &str,
    workspace: bool,
) -> io::Result<()> {
    let mut modules = bbdk::asr::ASR_MODULES.to_vec();
    modules.push(("dictate", include_str!("../asr/dictate.py")));
    modules.push(("talk", include_str!("../asr/talk.py")));
    let mut child = Command::new(python)
        .args([
            "-X",
            "utf8",
            "-u",
            "-c",
            concat!(
                include_str!("../asr/bootstrap.py"),
                "\n",
                include_str!("../asr/live_chat.py")
            ),
            thread,
        ])
        .args(config)
        .env("HF_HUB_OFFLINE", "1")
        .stdin(Stdio::piped())
        // Only the legacy recorder has a pipe to the pinned thread.
        .stdout(if workspace {
            Stdio::null()
        } else {
            Stdio::piped()
        })
        .spawn()?;
    let mut ack = child.stdin.take().expect("piped stdin");
    let result = (|| -> io::Result<()> {
        ack.write_all(&serde_json::to_vec(&modules)?)?;
        ack.write_all(b"\n")?;
        ack.flush()?;
        let Some(stdout) = child.stdout.take() else {
            return Ok(());
        };
        for line in BufReader::new(stdout).lines() {
            let raw: String = serde_json::from_str(&line?)?;
            let text = bbdk::single_line(&raw);
            if !text.is_empty() {
                writeln!(io::stdout().lock(), "{text}")?;
                io::stdout().flush()?;
            }
            let phase = send_final(thread, &text);
            serde_json::to_writer(&mut ack, &(phase, text))?;
            ack.write_all(b"\n")?;
            ack.flush()?;
        }
        Ok(())
    })();
    drop(ack);
    let status = child.wait()?;
    result?;
    if !status.success() {
        return Err(io::Error::other(format!("live chat exited with {status}")));
    }
    Ok(())
}

pub fn run(python: &OsStr, config: Option<&Path>, mode: Mode<'_>) -> Result<(), String> {
    if !cfg!(windows) {
        return Err("bbdk dictate requires a Windows desktop".into());
    }
    eprintln!("正在加载本机 Whisper 模型…");
    if let Mode::Chat(thread) = mode {
        let workspace = std::env::var_os("BBDK_CHAT_WORKSPACE").as_deref() == Some(OsStr::new("1"));
        if workspace || std::env::var_os("BBDK_CHAT_PREVIEW").as_deref() == Some(OsStr::new("1")) {
            return live_chat(python, config, thread, workspace).map_err(|e| e.to_string());
        }
    }
    let mut asr = match mode {
        Mode::Chat(_) => LocalAsr::start_chat(python, config),
        _ => LocalAsr::start_with_config(python, config),
    }
    .map_err(|e| e.to_string())?;
    let mut capture = Command::new(python)
        .args(["-X", "utf8", "-u", "-c", include_str!("../asr/dictate.py")])
        .args(match mode {
            Mode::Draft => Some("--draft"),
            Mode::Clipboard => Some("--clipboard"),
            _ => None,
        })
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .map_err(|e| format!("start microphone capture: {e}"))?;

    let mut ack = capture.stdin.take().expect("piped stdin");
    let paths = BufReader::new(capture.stdout.take().expect("piped stdout"));
    let result = transcribe_recordings(&mut asr, paths, &mut ack, mode);
    drop(ack);
    // On protocol failure the helper reads EOF in place of its acknowledgement.
    let status = capture.wait().map_err(|e| e.to_string())?;
    result.map_err(|e| e.to_string())?;
    if !status.success() {
        return Err(format!("microphone capture exited with {status}"));
    }
    Ok(())
}

fn transcribe_recordings(
    asr: &mut LocalAsr,
    paths: impl BufRead,
    ack: &mut impl Write,
    mode: Mode<'_>,
) -> io::Result<()> {
    let mut lines = paths.lines();
    while let Some(line) = lines.next() {
        let path: PathBuf = serde_json::from_str(&line?)?;
        let text = match asr.transcribe_file(&path) {
            Ok(text) => {
                if text.is_empty() {
                    eprintln!("未识别到语音。");
                } else {
                    writeln!(io::stdout().lock(), "{text}")?;
                    io::stdout().flush()?;
                }
                text
            }
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::BrokenPipe | io::ErrorKind::UnexpectedEof
                ) =>
            {
                return Err(error)
            }
            Err(error) => {
                eprintln!("本次识别失败：{error}");
                String::new()
            }
        };
        if let Mode::Chat(thread) = mode {
            send_final(thread, &text);
        }
        if matches!(mode, Mode::Clipboard) {
            serde_json::to_writer(&mut *ack, &text)?;
        }
        ack.write_all(b"\n")?;
        ack.flush()?;
        if matches!(mode, Mode::Draft) {
            let checks = lines
                .next()
                .transpose()?
                .ok_or_else(|| io::Error::other("capture stopped before draft delivery"))?;
            let [at_release, before_input]: [bool; 2] = serde_json::from_str(&checks)?;
            let state = |same| {
                if same {
                    TargetMatch::Same
                } else {
                    TargetMatch::Unknown
                }
            };
            let action = prepare_delivery(&text, state(at_release), state(before_input));
            serde_json::to_writer(&mut *ack, &action)?;
            ack.write_all(b"\n")?;
            ack.flush()?;
        }
    }
    Ok(())
}
