mod dictate;

use bbdk::asr::LocalAsr;
use std::{env, ffi::OsStr, path::Path, process::ExitCode};

const USAGE: &str =
    "usage: bbdk chat [thread-uuid] [--config <settings.json>]\n       bbdk dictate [--draft|--clipboard] [--config <settings.json>]\n       bbdk whatever-talk [--config <settings.json>]\n       bbdk transcribe [--config <settings.json>] [--] <recording.wav> [more recordings...]\n       bbdk tts on|off|status\n       bbdk speak [--engine piper|cosyvoice3] [--speed factor] [--model voice.onnx] [--lexicon words.json] [--output reply.wav] <text|->";

fn valid_thread_id(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, ch)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                ch == b'-'
            } else {
                ch.is_ascii_hexdigit()
            }
        })
}

fn run() -> Result<ExitCode, String> {
    let mut args = env::args_os().skip(1).peekable();
    let python = env::var_os("BBDK_PYTHON").unwrap_or_else(|| {
        if cfg!(windows) {
            "python".into()
        } else {
            "python3".into()
        }
    });
    let command = args.next();
    let chat = command.as_deref() == Some(OsStr::new("chat"));
    let dictation = match command.as_deref() {
        Some(cmd) if cmd == OsStr::new("whatever-talk") => {
            let options = args.collect::<Vec<_>>();
            let config = match options.as_slice() {
                [] => None,
                [flag] if flag == "--help" => {
                    println!("bbdk whatever-talk [--config <settings.json>]\n按一下 Alt + X 开始实时转写，再按一下结束本段。Ctrl+C 退出。");
                    return Ok(ExitCode::SUCCESS);
                }
                [flag, path] if flag == "--config" => Some(path.as_os_str()),
                _ => return Err(USAGE.into()),
            };
            dictate::whatever_talk(&python, config)?;
            return Ok(ExitCode::SUCCESS);
        }
        Some(cmd) if cmd == OsStr::new("speak") || cmd == OsStr::new("tts") => {
            let interpreter = env::var_os("BBDK_TTS_PYTHON").unwrap_or(python);
            let mut tts = std::process::Command::new(interpreter);
            tts.args(["-X", "utf8", "-c"]);
            if cmd == OsStr::new("tts") {
                tts.arg(include_str!("../tts/resident.py"));
            } else {
                // Preserve a self-contained executable while giving speak its normal Python import.
                tts.args([
                    "import sys, types\nm = sys.modules['resident'] = types.ModuleType('resident')\nexec(sys.argv.pop(1), m.__dict__)\nexec(sys.argv.pop(1))",
                    include_str!("../tts/resident.py"),
                    include_str!("../tts/speak.py"),
                ]);
            }
            let status = tts
                .args(args)
                .status()
                .map_err(|e| format!("start TTS Python: {e}"))?;
            return Ok(ExitCode::from(
                status
                    .code()
                    .and_then(|n| u8::try_from(n).ok())
                    .unwrap_or(1),
            ));
        }
        Some(cmd) if cmd == OsStr::new("dictate") || chat => true,
        Some(cmd) if cmd == OsStr::new("transcribe") => false,
        _ => return Err(USAGE.into()),
    };
    if dictation
        && args.len() == 1
        && args.peek().map(|s| s.as_os_str()) == Some(OsStr::new("--help"))
    {
        if chat {
            println!("bbdk chat [thread-uuid] [--config <settings.json>]\n按住 Alt + X 说话，录音中加按 C 取消本段，直接松开发送到绑定的 Codex 会话。");
        } else {
            println!("bbdk dictate [--draft|--clipboard] [--config <settings.json>]\n按住 Alt + X 录音，录音中加按 C 取消本段，直接松开识别。Ctrl+C 退出。");
        }
        return Ok(ExitCode::SUCCESS);
    }
    if dictation {
        let mut mode = dictate::Mode::Terminal;
        let mut config = None;
        let mut thread = None;
        while let Some(option) = args.next() {
            if !chat && option == "--draft" && matches!(mode, dictate::Mode::Terminal) {
                mode = dictate::Mode::Draft;
            } else if !chat && option == "--clipboard" && matches!(mode, dictate::Mode::Terminal) {
                mode = dictate::Mode::Clipboard;
            } else if option == "--config" && config.is_none() {
                config = Some(args.next().ok_or(USAGE)?);
            } else if chat && thread.is_none() && !option.to_string_lossy().starts_with('-') {
                thread = Some(option);
            } else {
                return Err(USAGE.into());
            }
        }
        if chat {
            thread = thread.or_else(|| env::var_os("BBDK_CHAT_THREAD"));
            let id = thread
                .as_deref()
                .and_then(OsStr::to_str)
                .ok_or("请指定会话 UUID 或设置 BBDK_CHAT_THREAD")?;
            if !valid_thread_id(id) {
                return Err("聊天需要完整的 Codex 会话 UUID".into());
            }
            if env::var_os("BBDK_CHAT_WORKSPACE").as_deref() == Some(OsStr::new("1")) {
                eprintln!("语音目标见 Workspace 底栏。按住 Alt + X 说话，按 C 取消本段。");
            } else {
                eprintln!(
                    "聊天已绑定会话 {id}。按住 Alt + X 说话，录音中加按 C 取消本段，直接松开发送。"
                );
            }
            if cfg!(windows) {
                let interpreter = env::var_os("BBDK_TTS_PYTHON").unwrap_or_else(|| python.clone());
                let warmup = std::process::Command::new(interpreter)
                    .args([
                        "-X",
                        "utf8",
                        "-c",
                        include_str!("../tts/resident.py"),
                        "warmup",
                    ])
                    .status();
                if !matches!(warmup, Ok(status) if status.success()) {
                    eprintln!("TTS 预加载失败。热键听写仍可使用。");
                }
            }
            mode = dictate::Mode::Chat(id);
        }
        dictate::run(&python, config.as_deref().map(Path::new), mode)?;
        return Ok(ExitCode::SUCCESS);
    }
    let config = if args.peek().map(|v| v.as_os_str()) == Some(OsStr::new("--config")) {
        args.next();
        Some(args.next().ok_or(USAGE)?)
    } else {
        None
    };
    if args.peek().map(|v| v.as_os_str()) == Some(OsStr::new("--")) {
        args.next();
    }
    if args.peek().is_none() {
        return Err(USAGE.into());
    }

    let mut worker = match config {
        Some(path) => LocalAsr::start_with_config(&python, Some(Path::new(&path))),
        None => LocalAsr::start(&python),
    }
    .map_err(|e| e.to_string())?;

    for file in args {
        let path = Path::new(&file);
        let line = worker
            .transcribe_file(path)
            .map_err(|e| format!("{}: {e}", path.display()))?;
        println!("{line}");
    }
    Ok(ExitCode::SUCCESS)
}

fn main() -> ExitCode {
    match run() {
        Ok(code) => code,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}
