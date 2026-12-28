//! Run each session in a child of the *same* binary. The child has no GUI,
//! project handle, TIA transport, project path or environment. Only these
//! bounded frames cross the two anonymous pipes. Never block egui on JS.
use super::engine::Engine;
use super::protocol::{Call, Report};
use anyhow::{Context, Result, bail, ensure};
use serde::{Serialize, de::DeserializeOwned};
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver, SyncSender, TryRecvError};
use std::time::Duration;

const INPUT_LIMIT: usize = 96 * 1024 * 1024;
const OUTPUT_LIMIT: usize = 1024 * 1024;
const TIMEOUT: Duration = Duration::from_secs(2);
pub const ARG: &str = "--internal-simulator-pipe";
type Reply = Result<Report, String>;

fn send(out: &mut impl Write, message: impl Serialize, limit: usize) -> Result<()> {
    let bytes = serde_json::to_vec(&message)?;
    ensure!(
        bytes.len() <= limit,
        "Script message exceeds its size limit"
    );
    out.write_all(&(bytes.len() as u32).to_le_bytes())?;
    out.write_all(&bytes)?;
    out.flush()?;
    Ok(())
}

fn receive<T: DeserializeOwned>(input: &mut impl Read, limit: usize) -> Result<T> {
    let mut prefix = [0; 4];
    input.read_exact(&mut prefix)?;
    let len = u32::from_le_bytes(prefix) as usize;
    ensure!(len <= limit, "Oversized script message");
    let mut bytes = vec![0; len];
    input.read_exact(&mut bytes)?;
    Ok(serde_json::from_slice(&bytes)?)
}

// A second layer of isolation in addition to the JS capability boundary.
// The child has no need to open a file, start a process, or create a socket.
// Refuse to start a session if installation of the filter fails.
#[cfg(all(
    target_os = "linux",
    any(
        target_arch = "x86_64",
        target_arch = "aarch64",
        target_arch = "riscv64"
    )
))]
fn restrict() -> Result<()> {
    use seccompiler::{
        BpfProgram, SeccompAction, SeccompCmpArgLen, SeccompCmpOp, SeccompCondition, SeccompFilter,
        SeccompRule,
    };
    let allowed = [
        libc::SYS_brk,
        libc::SYS_mmap,
        libc::SYS_munmap,
        libc::SYS_mprotect,
        libc::SYS_madvise,
        libc::SYS_mremap,
        libc::SYS_futex,
        libc::SYS_getrandom,
        libc::SYS_clock_gettime,
        libc::SYS_gettimeofday,
        libc::SYS_rt_sigreturn,
        libc::SYS_rt_sigprocmask,
        libc::SYS_sigaltstack,
        libc::SYS_exit,
        libc::SYS_exit_group,
    ];
    let mut rules = std::collections::BTreeMap::from_iter(allowed.map(|n| (n, vec![])));
    for (syscall, fd) in [(libc::SYS_read, 0), (libc::SYS_write, 1)] {
        let condition = SeccompCondition::new(0, SeccompCmpArgLen::Dword, SeccompCmpOp::Eq, fd)?;
        rules.insert(syscall, vec![SeccompRule::new(vec![condition])?]);
    }
    let program: BpfProgram = SeccompFilter::new(
        rules,
        SeccompAction::Errno(libc::EPERM as u32),
        SeccompAction::Allow,
        std::env::consts::ARCH.try_into()?,
    )?
    .try_into()?;
    seccompiler::apply_filter(&program)?;
    Ok(())
}

pub fn serve() -> Result<()> {
    #[cfg(all(
        target_os = "linux",
        any(
            target_arch = "x86_64",
            target_arch = "aarch64",
            target_arch = "riscv64"
        )
    ))]
    restrict()?;
    let mut engine = Engine::new()?;
    let mut input = std::io::stdin().lock();
    let mut output = std::io::stdout().lock();
    output.write_all(b"DEIFINU/1\n")?;
    output.flush()?;
    loop {
        if input.fill_buf()?.is_empty() {
            return Ok(());
        }
        let call: Call = receive(&mut input, INPUT_LIMIT)?;
        let reply: Reply = engine
            .invoke(call)
            .map_err(|e| format!("{e:#}").chars().take(2048).collect());
        send(&mut output, &reply, OUTPUT_LIMIT)?;
        // A failed call can leave pending jobs or a partially initialized
        // module. Never reuse that JavaScript runtime.
        if reply.is_err() {
            return Ok(());
        }
    }
}

struct Guard(Child);

impl Drop for Guard {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

enum Signal {
    Start,
    Done,
    Stop,
}

pub struct Worker {
    requests: SyncSender<Call>,
    responses: Receiver<Result<Reply>>,
    // Disconnecting this channel cancels even a call stuck inside the VM.
    watchdog: SyncSender<Signal>,
}

impl Worker {
    pub fn spawn() -> Result<Self> {
        let mut command = Command::new(std::env::current_exe()?);
        #[cfg(not(test))]
        command.arg(ARG);
        #[cfg(test)]
        command.args([
            "--exact",
            "scripts::process::tests::child_entry",
            "--nocapture",
            "--test-threads=1",
        ]);
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x08000000); // CREATE_NO_WINDOW
        }
        command.env_clear();
        #[cfg(test)]
        command.env("DEIFINU_TEST_CHILD", "1");
        let mut guard = Guard(
            command
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
                .context("Cannot start the script worker")?,
        );
        let mut sink = guard.0.stdin.take().context("Missing worker input")?;
        let mut stream = BufReader::new(guard.0.stdout.take().context("Missing worker output")?);
        let (requests, calls) = mpsc::sync_channel::<Call>(1);
        let (answers, responses) = mpsc::sync_channel(1);
        let (watchdog, signal) = mpsc::sync_channel(3);
        // Keep the process handle exclusively on a supervisor thread. Closing
        // the UI, blocking a pipe, or blocking the UI thread cannot defeat it.
        std::thread::Builder::new()
            .name("script-watchdog".into())
            .spawn(move || {
                while let Ok(Signal::Start) = signal.recv() {
                    if !matches!(signal.recv_timeout(TIMEOUT), Ok(Signal::Done)) {
                        break;
                    }
                }
                drop(guard);
            })?;
        let ack = watchdog.clone();
        std::thread::Builder::new()
            .name("script-io".into())
            .spawn(move || {
                let mut first = true;
                while let Ok(call) = calls.recv() {
                    let reply = (|| {
                        if first {
                            let mut greeting = String::new();
                            #[cfg(not(test))]
                            {
                                stream.by_ref().take(32).read_line(&mut greeting)?;
                                ensure!(greeting == "DEIFINU/1\n", "Script worker did not start");
                            }
                            // On single-core hosts libtest prints the test
                            // name on the same line as the worker handshake.
                            #[cfg(test)]
                            {
                                let mut preamble = stream.by_ref().take(512);
                                while !greeting.ends_with("DEIFINU/1\n") {
                                    ensure!(
                                        preamble.read_line(&mut greeting)? > 0,
                                        "Test worker did not start"
                                    );
                                }
                            }
                            first = false;
                        }
                        send(&mut sink, call, INPUT_LIMIT)?;
                        receive::<Reply>(&mut stream, OUTPUT_LIMIT)
                    })();
                    if ack.send(Signal::Done).is_err() || answers.send(reply).is_err() {
                        break;
                    }
                }
            })?;
        Ok(Self {
            requests,
            responses,
            watchdog,
        })
    }

    pub fn start(&self, call: Call) -> Result<()> {
        self.watchdog
            .try_send(Signal::Start)
            .map_err(|_| anyhow::anyhow!("Script watchdog unavailable"))?;
        self.requests
            .try_send(call)
            .map_err(|_| anyhow::anyhow!("Script worker unavailable"))
    }

    pub fn poll(&self) -> Result<Option<Report>> {
        match self.responses.try_recv() {
            Ok(Ok(Ok(report))) => Ok(Some(report)),
            Ok(Ok(Err(e))) => bail!("{e}"),
            Ok(Err(e)) => bail!("Script worker stopped or timed out: {e}"),
            Err(TryRecvError::Disconnected) => bail!("Script worker stopped or timed out"),
            Err(TryRecvError::Empty) => Ok(None),
        }
    }
}

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.watchdog.try_send(Signal::Stop);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn child_entry() {
        if std::env::args().any(|a| a == "--exact")
            && std::env::var_os("DEIFINU_TEST_CHILD").is_some()
        {
            std::process::exit(i32::from(serve().is_err()));
        }
    }

    #[test]
    fn reject_oversize_frames_before_allocating() {
        let mut frame = vec![];
        assert!(send(&mut frame, "abc", 4).is_err());
        assert!(frame.is_empty());
        assert!(receive::<Reply>(&mut &[255u8; 4][..], OUTPUT_LIMIT).is_err());
    }
}
