//! Read-only Openness queries. Only the existing net48 worker loads the Siemens API.
mod cache;
mod capture;
pub use capture::{Capture, capture, compiled_summary};

use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender};
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicU64, Ordering},
};
use std::thread;
use std::time::{Duration, Instant};

const REQUEST: Duration = Duration::from_secs(30);
const ATTACH: Duration = Duration::from_secs(300);
const CANCEL_GRACE: Duration = Duration::from_secs(5);
const LINE_LIMIT: u64 = 4 * 1024 * 1024;

/// One control per user-initiated read. Sharing the handle does not share a
/// worker, attachment or standing permission.
#[derive(Clone, Default)]
pub struct ReadControl(Arc<ReadState>);
#[derive(Default)]
struct ReadState {
    cancelled: AtomicBool,
    progress: AtomicU64,
}

impl ReadControl {
    pub fn cancel(&self) {
        self.0.cancelled.store(true, Ordering::Relaxed);
    }
    pub fn cancelled(&self) -> bool {
        self.0.cancelled.load(Ordering::Relaxed)
    }
    pub fn progress(&self) -> (u32, u32) {
        let value = self.0.progress.load(Ordering::Relaxed);
        ((value >> 32) as u32, value as u32)
    }
    fn report(&self, progress: &Value) {
        let get = |key: &str| {
            progress[key]
                .as_u64()
                .filter(|n| *n <= i32::MAX as u64)
                .unwrap_or_default()
        };
        self.0
            .progress
            .store((get("done") << 32) | get("total"), Ordering::Relaxed);
    }
}

pub fn available() -> bool {
    cache::available().is_ok()
}

pub fn ping() -> Result<Value> {
    let (_, info) = Client::start(&ReadControl::default())?;
    Ok(info)
}

pub fn list_portals() -> Result<Value> {
    ReadControl::default().list_portals()
}

pub fn devices(pid: u32, project: Option<&Path>) -> Result<Value> {
    ReadControl::default().devices(pid, project)
}

impl ReadControl {
    pub fn list_portals(&self) -> Result<Value> {
        Client::start(self)?.0.portals()
    }
    pub fn devices(&self, pid: u32, project: Option<&Path>) -> Result<Value> {
        ensure!(
            pid > 0 && pid <= i32::MAX as u32,
            "Expected a running TIA Portal process ID."
        );
        let (mut client, _) = Client::start(self)?;
        let path = match project {
            Some(path) => path
                .to_str()
                .context("Expected a Unicode project path.")?
                .to_owned(),
            None => project_for(&client.portals()?, pid)?.to_owned(),
        };
        ensure!(
            Path::new(&path).is_absolute(),
            "Specify the absolute path of the project open in TIA Portal."
        );
        let result = client.request(
            "session.attach",
            json!({"processId":pid,"projectPath":path}),
            ATTACH,
        )?;
        let id = result["workerAttachmentId"]
            .as_str()
            .context("Missing worker attachment ID.")?;
        let detached =
            client.request("session.detach", json!({"workerAttachmentId":id}), REQUEST)?;
        ensure!(
            detached["confirmed"] == true && detached["workerAttachmentId"] == id,
            "Worker could not confirm detachment."
        );
        ensure!(
            result["processId"] == pid
                && result["projectPath"].is_string()
                && result["isModified"].is_boolean()
                && result["devices"].is_array()
                && result["warnings"].is_array(),
            "Invalid worker attachment response."
        );
        // The attachment ID is internal to this worker session.
        Ok(json!({
            "processId": pid, "projectPath":result["projectPath"], "isModified":result["isModified"],
            "devices": result["devices"], "warnings":result["warnings"]
        }))
    }
}

fn project_for(portals: &Value, pid: u32) -> Result<&str> {
    portals["portals"]
        .as_array()
        .context("Invalid listPortals response.")?
        .iter()
        .find(|entry| entry["processId"] == pid)
        .with_context(|| {
            format!(
                "No running TIA Portal has process ID {pid}. Run 'deifinu-cli worker list-portals'."
            )
        })?["projectPath"]
        .as_str()
        .filter(|path| !path.is_empty())
        .with_context(|| {
            format!("TIA Portal {pid} has no project open. Open the project in TIA Portal first.")
        })
}

struct Client {
    control: ReadControl,
    child: Child,
    input: Option<SyncSender<Value>>,
    output: Receiver<Result<Value>>,
    sequence: u32,
    _verified_files: Vec<(String, std::fs::File)>,
}

impl Client {
    fn start(control: &ReadControl) -> Result<(Self, Value)> {
        ensure!(!control.cancelled(), "Read cancelled.");
        let verified = cache::prepare().context("Could not verify the Windows worker.")?;
        let mut command = Command::new(verified.directory.join(cache::EXE));
        command
            .current_dir(&verified.directory)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let mut child = command
            .spawn()
            .context("Could not start the verified worker.")?;
        // Permit another launch while this worker waits for the Openness prompt.
        drop(verified.gate);
        let input = child.stdin.take().unwrap();
        let output = child.stdout.take().unwrap();
        let (writer, requests) = mpsc::sync_channel(2);
        let (responses, reader) = mpsc::sync_channel(2);
        let mut client = Self {
            control: control.clone(),
            child,
            input: Some(writer),
            output: reader,
            sequence: 0,
            _verified_files: verified.files,
        };
        // Isolate both blocking pipes. A worker stalled before reading stdin is still bounded by the deadline.
        thread::Builder::new().spawn(move || write_requests(input, requests))?;
        thread::Builder::new().spawn(move || read_responses(BufReader::new(output), responses))?;
        let info = client.request("ping", Value::Null, REQUEST)?;
        ensure!(
            info["protocolVersion"] == "0.2"
                && info["is64Bit"] == true
                && info["workerVersion"] == verified.version
                && info["framework"].is_string(),
            "Worker identity or protocol mismatch."
        );
        Ok((client, info))
    }

    fn portals(&mut self) -> Result<Value> {
        let result = self.request("listPortals", Value::Null, REQUEST)?;
        ensure!(
            result["portals"].is_array(),
            "Invalid listPortals response."
        );
        Ok(result)
    }

    fn request(&mut self, method: &str, params: Value, timeout: Duration) -> Result<Value> {
        let control = (method != "session.detach").then_some(&self.control);
        ensure!(
            !control.is_some_and(ReadControl::cancelled),
            "Read cancelled."
        );
        self.sequence += 1;
        let id = self.sequence.to_string();
        let input = self.input.as_ref().context("Worker stopped.")?;
        input
            .try_send(json!({"id":id,"method":method,"params":params}))
            .map_err(|_| anyhow::anyhow!("Cannot write a request to the worker."))?;
        let timeout = if self.control.cancelled() {
            CANCEL_GRACE
        } else {
            timeout
        };
        if let Some(result) = wait_response(&self.output, &id, timeout, control)? {
            return Ok(result);
        }
        let _ = input.try_send(json!({"method":"cancel","params":{"id":id}}));
        let _ = receive(&self.output, &id, CANCEL_GRACE);
        ensure!(!self.control.cancelled(), "Read cancelled.");
        bail!("The worker did not answer {method} in time.");
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        self.input.take(); // EOF allows the worker to dispose any attachment.
        let started = Instant::now();
        while started.elapsed() < Duration::from_secs(2) {
            match self.child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) => thread::sleep(Duration::from_millis(20)),
                Err(_) => break,
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn write_requests(mut writer: impl Write, requests: Receiver<Value>) {
    for request in requests {
        if writeln!(writer, "{request}")
            .and_then(|_| writer.flush())
            .is_err()
        {
            break;
        }
    }
}

fn read_responses(mut reader: impl BufRead, output: SyncSender<Result<Value>>) {
    let mut buffer = vec![];
    loop {
        buffer.clear();
        let result = (|| -> Result<Value> {
            let size = reader
                .by_ref()
                .take(LINE_LIMIT + 1)
                .read_until(b'\n', &mut buffer)?;
            ensure!(
                size > 0 && size as u64 <= LINE_LIMIT && buffer.last() == Some(&b'\n'),
                "Missing, oversized or incomplete worker response."
            );
            Ok(serde_json::from_slice(&buffer)?)
        })();
        let done = result.is_err();
        if output.send(result).is_err() || done {
            break;
        }
    }
}

fn receive(output: &Receiver<Result<Value>>, id: &str, timeout: Duration) -> Result<Option<Value>> {
    wait_response(output, id, timeout, None)
}

fn wait_response(
    output: &Receiver<Result<Value>>,
    id: &str,
    timeout: Duration,
    control: Option<&ReadControl>,
) -> Result<Option<Value>> {
    let start = Instant::now();
    loop {
        if control.is_some_and(ReadControl::cancelled) {
            return Ok(None);
        }
        let Some(remaining) = timeout.checked_sub(start.elapsed()) else {
            return Ok(None);
        };
        let interval = if control.is_some() {
            remaining.min(Duration::from_millis(100))
        } else {
            remaining
        };
        let mut response = match output.recv_timeout(interval) {
            Ok(line) => line?,
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => bail!("Worker exited without a response."),
        };
        ensure!(response["id"] == id, "Unexpected worker response ID.");
        if let Some(progress) = response.get("progress") {
            ensure!(
                progress.is_object() && progress["done"].is_i64() && response.get("ok").is_none(),
                "Malformed worker progress."
            );
            if let Some(control) = control {
                control.report(progress);
            }
            continue;
        }
        match response["ok"].as_bool() {
            Some(true) if response["result"].is_object() => {
                return Ok(Some(response["result"].take()));
            }
            Some(false) => {
                let code = response["error"]["code"]
                    .as_str()
                    .context("Missing worker error code.")?;
                let message = response["error"]["message"]
                    .as_str()
                    .context("Missing worker error message.")?;
                bail!("({code}) {message}");
            }
            _ => bail!("Malformed worker response."),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn reply(input: &str) -> Result<Option<Value>> {
        let (tx, rx) = mpsc::sync_channel(8);
        read_responses(input.as_bytes(), tx);
        receive(&rx, "1", REQUEST)
    }

    #[test]
    fn cancellation_and_progress_are_scoped_to_the_current_read() {
        let (sender, output) = mpsc::sync_channel(2);
        let control = ReadControl::default();
        sender
            .send(Ok(json!({"id":"1","progress":{"done":3,"total":10}})))
            .unwrap();
        sender
            .send(Ok(json!({"id":"1","ok":true,"result":{}})))
            .unwrap();
        assert!(
            wait_response(&output, "1", REQUEST, Some(&control))
                .unwrap()
                .is_some()
        );
        assert_eq!(control.progress(), (3, 10));
        let other = ReadControl::default();
        control.clone().cancel();
        assert!(
            wait_response(&output, "2", REQUEST, Some(&control))
                .unwrap()
                .is_none()
        );
        assert!(!other.cancelled());
        assert_eq!(other.progress(), (0, 0));
        assert!(control.list_portals().is_err());
    }

    #[test]
    fn reads_progress_and_correlates_only_matching_complete_responses() {
        let result = reply(concat!(
            "{\"id\":\"1\",\"progress\":{\"done\":1}}\n",
            "{\"id\":\"1\",\"ok\":true,\"result\":{\"name\":\"Démo\"}}\r\n"
        ))
        .unwrap()
        .unwrap();
        assert_eq!(result["name"], "Démo");
        for input in [
            "{\"id\":\"2\",\"ok\":true,\"result\":{}}\n",
            "{\"id\":\"1\",\"ok\":true,\"result\":{}}",
            "{\"id\":\"1\",\"ok\":true,\"result\":false}\n",
            "{\"id\":\"1\",\"progress\":null}\n",
            "malformed\n",
        ] {
            assert!(reply(input).is_err());
        }
        let error = reply("{\"id\":\"1\",\"ok\":false,\"error\":{\"code\":\"session_lost\",\"message\":\"Lost\"}}\n").unwrap_err();
        assert_eq!(error.to_string(), "(session_lost) Lost");
        let (_tx, rx) = mpsc::sync_channel(1);
        assert!(
            receive(&rx, "1", Duration::from_millis(1))
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn never_guesses_a_project_or_falls_back_to_another_portal() {
        let portals = json!({"portals":[{"processId":10,"projectPath":"Demo.ap21_1"},{"processId":11,"projectPath":null}]});
        assert_eq!(project_for(&portals, 10).unwrap(), "Demo.ap21_1");
        assert!(project_for(&portals, 11).is_err());
        assert!(project_for(&portals, 12).is_err());
        if !cfg!(all(windows, target_arch = "x86_64")) {
            assert!(!available());
            assert!(ping().is_err());
        }
    }
}
