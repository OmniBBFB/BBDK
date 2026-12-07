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

pub fn run(python: &OsStr, config: Option<&Path>, mode: Mode<'_>) -> Result<(), String> {
    if !cfg!(windows) {
        return Err("bbdk dictate requires a Windows desktop".into());
    }
    eprintln!("正在加载本机 Whisper small…");
    let mut asr = LocalAsr::start_with_config(python, config).map_err(|e| e.to_string())?;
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
            if !text.is_empty() {
                if let Err(error) = send_to_chat(thread, &text) {
                    eprintln!("本句未取得发送确认，请核对会话：{error}");
                }
            }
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
