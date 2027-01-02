use super::workspaces::paths;
use jiff::{SignedDuration, Timestamp, civil::DateTime, tz::Offset};
use serde_json::json;
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::thread;
use std::time::Duration;
use uuid::Uuid;
use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;

const FILE_LIMIT: usize = 5;
const BYTE_LIMIT: u64 = 5_000_000;
const STAMP_FORMAT: &str = "%Y%m%dT%H%M%S%3fZ";

// The channel accepts only typed events. Command arguments, paths, request
// payloads, worker stderr and error messages never enter the log.
enum Event {
    Worker(Uuid, WorkerEvent),
    Finish(u8),
}

pub(crate) enum WorkerEvent {
    Started,
    StartFailed,
    StandardError,
    Exited(Option<i32>),
}

pub(crate) struct WorkerLog {
    events: SyncSender<(Timestamp, Event)>,
    session: Uuid,
}

impl WorkerLog {
    pub(crate) fn record(&self, event: WorkerEvent) {
        if matches!(event, WorkerEvent::Started)
            && !std::env::var("DEIFINU_LOG_LEVEL")
                .is_ok_and(|level| level.eq_ignore_ascii_case("verbose"))
        {
            return;
        }
        let _ = self
            .events
            .try_send((Timestamp::now(), Event::Worker(self.session, event)));
    }
}

pub(super) struct Log {
    events: SyncSender<(Timestamp, Event)>,
    flushed: Receiver<()>,
}

impl Log {
    pub(super) fn start(data_root: &Path) -> Self {
        let root = data_root.to_owned();
        let start = Timestamp::now();
        let (events, status) = mpsc::sync_channel(32);
        let (done, flushed) = mpsc::sync_channel(1);
        let _ = thread::Builder::new().spawn(move || {
            write_record(&root, start, None);
            while let Ok((time, event)) = status.recv() {
                match event {
                    Event::Worker(id, event) => write_worker(&root, time, id, event),
                    Event::Finish(code) => {
                        if code != 0 {
                            write_record(&root, time, Some(code));
                        }
                        break;
                    }
                }
            }
            let _ = done.send(());
        });
        Self { events, flushed }
    }

    pub(super) fn worker(&self) -> WorkerLog {
        WorkerLog {
            events: self.events.clone(),
            session: Uuid::new_v4(),
        }
    }

    pub(super) fn finish(&self, exit_code: u8) {
        let _ = self
            .events
            .try_send((Timestamp::now(), Event::Finish(exit_code)));
        let _ = self.flushed.recv_timeout(Duration::from_millis(200));
    }
}

fn write_worker(root: &Path, time: Timestamp, id: Uuid, event: WorkerEvent) {
    let (name, level, code) = match event {
        WorkerEvent::Started => ("workerStarted", "verbose", None),
        WorkerEvent::StartFailed => ("workerStartFailed", "error", None),
        WorkerEvent::StandardError => ("workerStandardError", "information", None),
        WorkerEvent::Exited(code) => ("workerExited", "information", code),
    };
    let mut record = json!({
        "timestampUtc": format!("{:.7}", time.display_with_offset(Offset::UTC)),
        "level":level, "host":"cli", "event":name, "workerSession":id.to_string()
    });
    if let Some(code) = code {
        record["exitCode"] = json!(code);
    }
    let _ = append(root, Timestamp::now(), format!("{record}\n").as_bytes());
}

fn write_record(root: &Path, time: Timestamp, failure: Option<u8>) {
    let mut record = json!({
        "timestampUtc": format!("{:.7}", time.display_with_offset(Offset::UTC)),
        "level": if failure.is_some() { "error" } else { "information" },
        "host": "cli",
        "event": if failure.is_some() { "cliFailed" } else { "cliStarted" },
    });
    if let Some(code) = failure {
        record["exitCode"] = json!(code);
    }
    let _ = append(root, Timestamp::now(), format!("{record}\n").as_bytes());
}

fn append(root: &Path, now: Timestamp, line: &[u8]) -> io::Result<()> {
    let directory = root.join("logs");
    let _pins = paths::pin_directory(&directory, true)?;
    let open_gate = || {
        paths::open_file(
            &root.join("logs.lock"),
            File::options()
                .read(true)
                .write(true)
                .create(true)
                .share_mode(0),
        )
    };
    let _gate = open_gate().or_else(|_| {
        thread::sleep(Duration::from_millis(10));
        open_gate()
    })?;

    let mut files = Vec::new();
    for entry in fs::read_dir(&directory)? {
        let entry = entry?;
        let name = entry.file_name();
        let Some(created) = name.to_str().and_then(read_stamp) else {
            continue;
        };
        let metadata = entry.metadata()?;
        if !metadata.is_file() || !paths::plain(&metadata) {
            continue;
        }
        if now.duration_since(created) >= SignedDuration::from_hours(14 * 24) {
            fs::remove_file(entry.path())?;
        } else {
            files.push(entry.path());
        }
    }
    files.sort_unstable();
    trim_oldest(&mut files, FILE_LIMIT)?;
    if let Some(current) = files.last()
        && append_if_fits(current, line)?
    {
        return Ok(());
    }

    trim_oldest(&mut files, FILE_LIMIT - 1)?;
    let name = format!("deifinu-{}-{}.jsonl", stamp(now), Uuid::new_v4().simple());
    File::options()
        .write(true)
        .create_new(true)
        .share_mode(FILE_SHARE_READ)
        .open(directory.join(name))?
        .write_all(line)
}

fn stamp(time: Timestamp) -> String {
    time.strftime(STAMP_FORMAT).to_string()
}

fn read_stamp(name: &str) -> Option<Timestamp> {
    let body = name.strip_prefix("deifinu-")?.strip_suffix(".jsonl")?;
    let (value, id) = body.split_once('-')?;
    if id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit()) || value.starts_with("0000") {
        return None;
    }
    let parsed = DateTime::strptime(STAMP_FORMAT, value).ok()?;
    let created = Offset::UTC.to_timestamp(parsed).ok()?;
    (stamp(created) == value).then_some(created)
}

fn trim_oldest(files: &mut Vec<PathBuf>, limit: usize) -> io::Result<()> {
    for old in files.drain(..files.len().saturating_sub(limit)) {
        fs::remove_file(old)?;
    }
    Ok(())
}

fn append_if_fits(path: &Path, line: &[u8]) -> io::Result<bool> {
    let mut file = paths::open_file(
        path,
        File::options()
            .read(true)
            .write(true)
            .share_mode(FILE_SHARE_READ),
    )?;
    // Repair a partial last line without reading a large log into memory.
    let mut end = file.metadata()?.len();
    let mut buf = [0; 4096];
    while end > 0 {
        let n = end.min(buf.len() as u64) as usize;
        end -= n as u64;
        file.seek(SeekFrom::Start(end))?;
        file.read_exact(&mut buf[..n])?;
        if let Some(index) = buf[..n].iter().rposition(|b| *b == b'\n') {
            end += index as u64 + 1;
            break;
        }
    }
    file.set_len(end)?;
    if end + line.len() as u64 > BYTE_LIMIT {
        return Ok(false);
    }
    file.seek(SeekFrom::Start(end))?;
    file.write_all(line)?;
    Ok(true)
}

#[cfg(test)]
mod tests;
