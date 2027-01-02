//! One worker process, three independent bounded stdio pumps. Blocking a
//! worker pipe cannot prevent the owner from timing out the current request.
mod exchange;
#[cfg(test)]
mod tests;
mod wire;

use super::{Failure, cancelled};
use serde_json::Value;
use std::collections::VecDeque;
use std::io::{self, BufRead, BufReader, Write};
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

const LIMIT: usize = 32 * 1024 * 1024;
const GRACE: Duration = Duration::from_secs(5);
const EXIT_WAIT: Duration = Duration::from_secs(2);
const BROKEN: &str = "The connection to the worker broke.";

#[derive(Debug)]
enum Fault {
    Crash(&'static str),
    Protocol(String),
    Interrupted { stopped: bool },
}

#[derive(Debug)]
enum Reply {
    Success(Value),
    Remote(String, String),
}

#[derive(Debug)]
enum Body {
    Progress(Value),
    Final(Reply),
}

#[derive(Debug)]
struct Message {
    id: String,
    body: Body,
}

struct Packet {
    line: Vec<u8>,
    flushed: SyncSender<()>,
}

struct Pipes {
    input: SyncSender<Packet>,
    output: Receiver<Result<Message, Fault>>,
    sequence: u64,
    grace: Duration,
}

#[derive(Default)]
struct Tail {
    observed: bool,
    lines: VecDeque<String>,
}

impl Tail {
    fn append(&mut self, line: &[u8]) {
        let text = String::from_utf8_lossy(line);
        if !text.trim().is_empty() {
            if self.lines.len() == 20 {
                self.lines.pop_front();
            }
            self.lines.push_back(text.trim().to_owned());
        }
    }
}

fn drain_errors(mut input: impl BufRead, tail: &Mutex<Tail>) {
    const LINE: usize = 4096;
    let mut line = Vec::new();
    while let Ok(bytes) = input.fill_buf() {
        let count = bytes.len();
        if count == 0 {
            break;
        }
        let mut tail = tail.lock().unwrap_or_else(|e| e.into_inner());
        tail.observed = true;
        for chunk in bytes.split_inclusive(|&byte| byte == b'\n') {
            line.extend_from_slice(&chunk[..chunk.len().min(LINE - line.len())]);
            if chunk.ends_with(b"\n") {
                tail.append(&line);
                line.clear();
            }
        }
        input.consume(count);
    }
    tail.lock().unwrap_or_else(|e| e.into_inner()).append(&line);
}

fn write_packets(mut input: impl Write, requests: Receiver<Packet>) {
    for packet in requests {
        if input
            .write_all(&packet.line)
            .and_then(|_| input.flush())
            .is_err()
            || packet.flushed.send(()).is_err()
        {
            break;
        }
    }
}

fn read_packets(mut output: impl BufRead, responses: SyncSender<Result<Message, Fault>>) {
    loop {
        let response = wire::read(&mut output, LIMIT);
        let failed = response.is_err();
        if responses.send(response).is_err() || failed {
            break;
        }
    }
}

pub(super) struct Transport {
    child: Child,
    pipes: Option<Pipes>,
    pumps: Vec<JoinHandle<()>>,
    tail: Arc<Mutex<Tail>>,
    status: Option<(Option<i32>, bool)>,
}

pub(super) fn launch(path: &Path) -> Result<Transport, Failure> {
    let dir = path
        .parent()
        .filter(|_| path.is_absolute())
        .ok_or_else(|| Failure::crash("Expected an absolute worker executable path."))?;
    let child = Command::new(path)
        .current_dir(dir)
        .creation_flags(CREATE_NO_WINDOW)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| {
            Failure::crash(format!(
                "The worker at '{}' could not be started: {error}",
                path.display()
            ))
        })?;
    // Take ownership before starting any thread. Drop also covers a partial
    // startup, e.g. if the operating system cannot allocate a pump thread.
    let mut transport = Transport {
        child,
        pipes: None,
        pumps: Vec::new(),
        tail: Arc::default(),
        status: None,
    };
    if let Err(error) = transport.connect() {
        transport.stop(true);
        return Err(Failure::crash(format!(
            "Could not open the worker pipes: {error}"
        )));
    }
    Ok(transport)
}

impl Transport {
    fn connect(&mut self) -> io::Result<()> {
        let stdin = self
            .child
            .stdin
            .take()
            .ok_or_else(|| io::Error::other("Missing stdin."))?;
        let stdout = self
            .child
            .stdout
            .take()
            .ok_or_else(|| io::Error::other("Missing stdout."))?;
        let stderr = self
            .child
            .stderr
            .take()
            .ok_or_else(|| io::Error::other("Missing stderr."))?;
        let (input, requests) = mpsc::sync_channel(1);
        // Rendezvous on each response, including progress. A fast writer
        // cannot force an unbounded queue of parsed documents in the CLI.
        let (responses, output) = mpsc::sync_channel(0);
        let tail = Arc::clone(&self.tail);
        self.pumps.push(
            thread::Builder::new().spawn(move || drain_errors(BufReader::new(stderr), &tail))?,
        );
        self.pumps
            .push(thread::Builder::new().spawn(move || write_packets(stdin, requests))?);
        self.pumps.push(
            thread::Builder::new()
                .spawn(move || read_packets(BufReader::new(stdout), responses))?,
        );
        self.pipes = Some(Pipes {
            input,
            output,
            sequence: 0,
            grace: GRACE,
        });
        Ok(())
    }

    pub(super) fn request(
        &mut self,
        operation: &str,
        payload: Value,
        timeout: Duration,
        started: Instant,
        progress: &mut dyn FnMut(&Value),
    ) -> Result<Value, Failure> {
        if cancelled() {
            return Err(cancel_failure());
        }
        let pipes = self.pipes.as_mut().ok_or_else(|| Failure::crash(BROKEN))?;
        let remaining = timeout.saturating_sub(started.elapsed());
        match pipes.exchange(operation, payload, remaining, progress, &cancelled) {
            Ok(Reply::Success(value)) => Ok(value),
            Ok(Reply::Remote(code, message)) => Err(Failure::remote(code, message)),
            Err(Fault::Crash(message)) => {
                self.stop(true);
                let mut details = message.to_owned();
                let tail = self.tail.lock().unwrap_or_else(|e| e.into_inner());
                for (i, line) in tail.lines.iter().enumerate() {
                    details.push_str(if i == 0 { " " } else { " | " });
                    details.push_str(line);
                }
                Err(Failure::crash(details))
            }
            Err(Fault::Protocol(message)) => {
                self.stop(true);
                Err(Failure::protocol(message))
            }
            Err(Fault::Interrupted { stopped }) => {
                if stopped {
                    self.stop(true);
                }
                if cancelled() {
                    return Err(cancel_failure());
                }
                Err(Failure::timeout(operation, timeout, stopped))
            }
        }
    }

    fn wait_for_exit(&mut self) -> Option<i32> {
        let start = Instant::now();
        loop {
            match self.child.try_wait() {
                Ok(Some(status)) => return status.code(),
                Ok(None) if start.elapsed() < EXIT_WAIT => thread::sleep(Duration::from_millis(10)),
                _ => return None,
            }
        }
    }

    fn stop(&mut self, force: bool) -> (Option<i32>, bool) {
        if let Some(status) = self.status {
            return status;
        }
        // Closing the request channel sends EOF on normal shutdown. Never
        // send a synthetic detach or terminate a separate TIA process.
        self.pipes.take();
        let mut code = if force { None } else { self.wait_for_exit() };
        if code.is_none() {
            let _ = self.child.kill();
            code = self.wait_for_exit();
        }
        // A pipe handle inherited by another process must not block Drop.
        let start = Instant::now();
        while self.pumps.iter().any(|h| !h.is_finished()) && start.elapsed() < EXIT_WAIT {
            thread::sleep(Duration::from_millis(5));
        }
        for thread in self.pumps.drain(..) {
            if thread.is_finished() {
                let _ = thread.join();
            }
        }
        let observed = self.tail.lock().unwrap_or_else(|e| e.into_inner()).observed;
        self.status = Some((code, observed));
        (code, observed)
    }

    pub(super) fn finish(&mut self) -> (Option<i32>, bool) {
        self.stop(false)
    }
}

fn cancel_failure() -> Failure {
    Failure::remote("cancelled", "The operation was canceled.")
}

impl Drop for Transport {
    fn drop(&mut self) {
        self.finish();
    }
}
