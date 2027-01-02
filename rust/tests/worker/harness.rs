use crate::support;
use deifinu::hash::sha256_hex;
use serde_json::{Value, json};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::time::Duration;
use std::{env, fs, thread};
use tempfile::TempDir;

// Keep this test executable out of Cargo's application targets and release packages.
fn worker_bytes() -> &'static [u8] {
    static BINARY: OnceLock<Vec<u8>> = OnceLock::new();
    BINARY.get_or_init(|| {
        let tmp = tempfile::tempdir().unwrap();
        let exe = tmp.path().join("fixture.exe");
        let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/worker/fixture.rs");
        let build = Command::new(env::var_os("RUSTC").unwrap_or_else(|| "rustc".into()))
            .current_dir(tmp.path())
            .arg(source)
            .args(["--edition=2024", "-o"])
            .arg(&exe)
            .output()
            .unwrap();
        assert!(
            build.status.success(),
            "{}",
            String::from_utf8_lossy(&build.stderr)
        );
        fs::read(exe).unwrap()
    })
}

pub struct Lab(TempDir);

pub struct Run {
    code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub requests: Vec<Value>,
    pub executable: Option<PathBuf>,
    pub cwd: Option<PathBuf>,
}

impl Run {
    pub fn expect(&self, code: i32) {
        assert_eq!(self.code, Some(code), "{}\n{}", self.stdout, self.stderr);
    }
}

pub fn success(request: &Value, result: Value) -> String {
    json!({"id":request["id"], "ok":true, "result":result}).to_string()
}

impl Lab {
    pub fn new() -> Self {
        let app = support::portable_cli();
        let folder = app.path().join("worker");
        fs::create_dir_all(folder.join("support")).unwrap();
        let binary = worker_bytes();
        fs::write(folder.join("Deifinu.Worker.exe"), binary).unwrap();
        fs::write(folder.join("support/extra.dll"), b"fixture").unwrap();
        let lock = json!({
            "workerVersion":"0.1.7",
            "files":[
                {"path":"Deifinu.Worker.exe","sha256":sha256_hex(binary)},
                {"path":"support/extra.dll","sha256":sha256_hex(b"fixture")}
            ]
        });
        fs::write(app.path().join("worker.lock"), lock.to_string()).unwrap();
        Self(app)
    }

    pub fn root(&self) -> &Path {
        self.0.path()
    }

    // Decode requests here so a script can populate an export's assigned workFolder
    // before replying. The worker fixture only forwards raw lines, including invalid JSON.
    pub fn run(&self, args: &[&str], respond: impl FnMut(&Value) -> String) -> Run {
        self.run_with_input(args, b"", respond)
    }

    pub fn run_with_input(
        &self,
        args: &[&str],
        stdin: &[u8],
        mut respond: impl FnMut(&Value) -> String,
    ) -> Run {
        let exchange = tempfile::tempdir_in(self.root()).unwrap();
        let dir = exchange.path();
        let mut command = Command::new(self.root().join("deifinu-cli.exe"));
        command
            .args(args)
            .current_dir(dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .env("DEIFINU_TEST_WORKER_EXCHANGE", dir);
        let mut requests = Vec::new();
        let output = thread::scope(|scope| {
            let process = scope.spawn(|| {
                let mut child = command.spawn().unwrap();
                // Close the pipe after the scripted lines, including a deliberate EOF.
                if let Err(error) = child.stdin.take().unwrap().write_all(stdin) {
                    // A preflight refusal can exit without reading the answer.
                    assert_eq!(error.kind(), ErrorKind::BrokenPipe);
                }
                child.wait_with_output().unwrap()
            });
            while !process.is_finished() {
                let i = requests.len();
                let input = dir.join(format!("request-{i}"));
                if !input.try_exists().unwrap() {
                    thread::sleep(Duration::from_millis(5));
                    continue;
                }
                let request = serde_json::from_slice(&fs::read(input).unwrap()).unwrap();
                let reply = respond(&request);
                requests.push(request);
                fs::write(dir.join("reply.tmp"), reply).unwrap();
                fs::rename(dir.join("reply.tmp"), dir.join(format!("reply-{i}"))).unwrap();
            }
            process.join().unwrap()
        });
        let path = |name| fs::read_to_string(dir.join(name)).ok().map(PathBuf::from);
        Run {
            code: output.status.code(),
            stdout: String::from_utf8(output.stdout).unwrap(),
            stderr: String::from_utf8(output.stderr).unwrap(),
            requests,
            executable: path("executable"),
            cwd: path("cwd"),
        }
    }
}
