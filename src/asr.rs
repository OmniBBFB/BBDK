use serde::Deserialize;
use std::ffi::OsStr;
use std::io::{self, BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdout, Command, Stdio};

pub const ASR_MODULES: [(&str, &str); 2] = [
    ("postprocess", include_str!("../asr/postprocess.py")),
    ("worker", include_str!("../asr/worker.py")),
];

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Reply {
    Ready(bool),
    Text(String),
    Error(String),
}

/// A local inference process. Each request is one complete recording.
pub struct LocalAsr {
    child: Child,
    output: BufReader<ChildStdout>,
}

impl LocalAsr {
    pub fn start(python: &OsStr) -> io::Result<Self> {
        Self::start_with_config(python, None)
    }

    pub fn start_with_config(python: &OsStr, config: Option<&Path>) -> io::Result<Self> {
        Self::launch(python, config, "worker.main()")
    }

    pub fn start_raw(python: &OsStr, config: Option<&Path>) -> io::Result<Self> {
        Self::launch(python, config, "worker.main(raw=True)")
    }

    pub fn start_chat(python: &OsStr, config: Option<&Path>) -> io::Result<Self> {
        Self::launch(python, config, "worker.main(chat=True)")
    }

    fn launch(python: &OsStr, config: Option<&Path>, entry: &'static str) -> io::Result<Self> {
        let script = format!(
            "{}\nimport worker\nsys.exit({entry})",
            include_str!("../asr/bootstrap.py")
        );
        let mut child = Command::new(python)
            .args(["-X", "utf8", "-u", "-c", &script])
            .args(config)
            .env("HF_HUB_OFFLINE", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .map_err(|e| io::Error::new(e.kind(), format!("start {python:?}: {e}")))?;
        let input = child.stdin.as_mut().expect("piped stdin");
        input.write_all(&serde_json::to_vec(&ASR_MODULES)?)?;
        input.write_all(b"\n")?;
        let mut worker = Self {
            output: BufReader::new(child.stdout.take().expect("piped stdout")),
            child,
        };
        match worker.read_reply()? {
            Reply::Ready(true) => Ok(worker),
            _ => Err(io::Error::other("unexpected ASR startup response")),
        }
    }

    pub fn transcribe_file(&mut self, path: &Path) -> io::Result<String> {
        let request = serde_json::to_vec(path)?;
        let input = self.child.stdin.as_mut().expect("piped stdin");
        input.write_all(&request)?;
        input.write_all(b"\n")?;
        input.flush()?;
        match self.read_reply()? {
            Reply::Text(raw) => Ok(crate::single_line(&raw)),
            _ => Err(io::Error::other("unexpected ASR transcription response")),
        }
    }

    fn read_reply(&mut self) -> io::Result<Reply> {
        let mut line = String::new();
        if self.output.read_line(&mut line)? == 0 {
            return Err(io::Error::new(
                io::ErrorKind::UnexpectedEof,
                "ASR process stopped",
            ));
        }
        match serde_json::from_str(&line)? {
            Reply::Error(message) => Err(io::Error::other(message)),
            reply => Ok(reply),
        }
    }
}

impl Drop for LocalAsr {
    fn drop(&mut self) {
        drop(self.child.stdin.take());
        let _ = self.child.wait();
    }
}
