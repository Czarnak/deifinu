//! Windows worker host. Only the verified, adjacent worker loads Openness.
//! One CLI command owns the worker until the command's output is complete.
mod cache;
mod changes;
mod commands;
mod files;
mod live;
mod maintenance;
mod transport;

use super::{
    parser::Integration,
    startup::{Session, WorkerEvent, WorkerLog},
    usage::EOL,
};
use anyhow::Result;
use serde_json::Value;
use std::fmt;
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};
use windows_sys::Win32::System::Console::{CTRL_BREAK_EVENT, CTRL_C_EVENT, SetConsoleCtrlHandler};

const EXE: &str = "Deifinu.Worker.exe";
static CANCELLED: AtomicBool = AtomicBool::new(false);

// Windows invokes the handler on a system thread. Never perform IO or unwind
// there. The owner of the outstanding request sends cooperative cancellation.
unsafe extern "system" fn interrupt(event: u32) -> i32 {
    if matches!(event, CTRL_C_EVENT | CTRL_BREAK_EVENT) {
        CANCELLED.store(true, Ordering::Relaxed);
        1
    } else {
        0
    }
}

fn cancelled() -> bool {
    CANCELLED.load(Ordering::Relaxed)
}

struct Runtime<'a> {
    app: &'a Path,
    data_root: &'a Path,
    packaged: bool,
}

#[derive(Debug)]
struct Failure {
    code: String,
    message: String,
}

impl Failure {
    fn preparation(error: anyhow::Error) -> Self {
        if error
            .downcast_ref::<std::io::Error>()
            .is_some_and(|e| e.kind() == std::io::ErrorKind::Interrupted)
        {
            Self::remote("cancelled", "The operation was canceled.")
        } else {
            Self::crash(format!("Could not prepare the worker: {error}"))
        }
    }

    fn remote(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    fn crash(message: impl Into<String>) -> Self {
        Self::remote("worker_crashed", message)
    }

    fn protocol(message: impl Into<String>) -> Self {
        Self::remote("worker_protocol", message)
    }

    fn timeout(operation: &str, timeout: Duration, stopped: bool) -> Self {
        let detail = if stopped {
            "It was stopped and starts again with the next request."
        } else {
            "The request was cancelled; the worker keeps running."
        };
        let seconds = format!("{:.1}", timeout.as_secs_f64());
        let seconds = seconds.strip_suffix(".0").unwrap_or(&seconds);
        Self::remote(
            "worker_timeout",
            format!("The worker did not answer \"{operation}\" within {seconds} seconds. {detail}"),
        )
    }
}

impl fmt::Display for Failure {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str(&self.message)
    }
}

impl std::error::Error for Failure {}

struct Client<'a> {
    session: &'a Session,
    transport: Option<transport::Transport>,
    log: WorkerLog,
}

impl<'a> Client<'a> {
    fn new(session: &'a Session) -> Self {
        Self {
            session,
            transport: None,
            log: session.worker_log(),
        }
    }

    fn start(
        &self,
        operation: &str,
        timeout: Duration,
        started: Instant,
    ) -> Result<transport::Transport, Failure> {
        let executable =
            std::env::current_exe().map_err(|error| Failure::crash(error.to_string()))?;
        let runtime = Runtime {
            app: executable
                .parent()
                .ok_or_else(|| Failure::crash("Missing CLI directory."))?,
            data_root: &self.session.data_root,
            packaged: self.session.packaged,
        };
        let elapsed = || started.elapsed() >= timeout;
        let prepared = cache::prepare_until(&runtime, elapsed).map_err(|error| {
            if !cancelled() && elapsed() {
                Failure::timeout(operation, timeout, true)
            } else {
                Failure::preparation(error)
            }
        })?;
        if cancelled() {
            return Err(Failure::remote("cancelled", "The operation was canceled."));
        }
        if elapsed() {
            return Err(Failure::timeout(operation, timeout, true));
        }
        // Keep the gate and verified file handles alive across process
        // creation. A failed launch must not become the most recent use.
        let transport = transport::launch(prepared.executable())?;
        self.log.record(WorkerEvent::Started);
        prepared.record_use();
        Ok(transport)
    }

    fn send(&mut self, operation: &str, payload: Value) -> Result<Value, Failure> {
        let seconds = if operation == "session.attach" {
            300
        } else {
            30
        };
        self.request(
            operation,
            payload,
            Duration::from_secs(seconds),
            &mut |_| {},
        )
    }

    fn request(
        &mut self,
        operation: &str,
        payload: Value,
        timeout: Duration,
        progress: &mut dyn FnMut(&Value),
    ) -> Result<Value, Failure> {
        // The first request pays for cache verification and process startup.
        let started = Instant::now();
        let transport = match self.transport {
            Some(ref mut running) => running,
            None => {
                let ready = self
                    .start(operation, timeout, started)
                    .inspect_err(|error| {
                        if error.code == "worker_crashed" {
                            self.log.record(WorkerEvent::StartFailed);
                        }
                    })?;
                self.transport.insert(ready)
            }
        };
        transport.request(operation, payload, timeout, started, progress)
    }

    fn finish(&mut self) {
        let Some(mut transport) = self.transport.take() else {
            return;
        };
        let (exit, stderr) = transport.finish();
        if stderr {
            self.log.record(WorkerEvent::StandardError);
        }
        self.log.record(WorkerEvent::Exited(exit));
    }
}

impl Drop for Client<'_> {
    fn drop(&mut self) {
        self.finish();
    }
}

pub(super) fn run(session: &Session, command: &Integration) -> Result<u8> {
    // SAFETY: the handler is a process-lifetime function with the Windows ABI.
    // A CLI process executes one command and has no subsequent console owner.
    if unsafe { SetConsoleCtrlHandler(Some(interrupt), 1) } == 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    if let Integration::Bundle {
        target,
        device,
        output,
        keep,
        options,
    } = command
    {
        return live::run(session, target, device, output, keep.as_deref(), options);
    }
    if matches!(
        command,
        Integration::Compile { .. } | Integration::Probe { .. }
    ) {
        return changes::run(session, command);
    }
    let result = commands::run(&mut Client::new(session), command);
    match result {
        Ok(()) => Ok(0),
        Err(error) => {
            let failure = error.downcast::<Failure>()?;
            write!(
                std::io::stderr().lock(),
                "Error ({}): {}{EOL}",
                failure.code,
                failure.message
            )?;
            Ok(1)
        }
    }
}
