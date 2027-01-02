use super::*;
use serde_json::Value;
use tempfile::tempdir;

// Production stops waiting after 200 ms. Tests that inspect the bytes need
// the writer to finish before they read or replace files in the fixture.
fn write_session(data: &Path, code: u8) {
    let log = Log::start(data);
    log.events
        .send((Timestamp::now(), Event::Finish(code)))
        .unwrap();
    log.flushed.recv_timeout(Duration::from_secs(30)).unwrap();
}

#[test]
fn worker_session_is_correlated_without_payloads_or_error_text() {
    let data = tempdir().unwrap();
    let log = Log::start(data.path());
    let worker = log.worker();
    worker.record(WorkerEvent::StandardError);
    worker.record(WorkerEvent::Exited(Some(-1)));
    log.events
        .send((Timestamp::now(), Event::Finish(0)))
        .unwrap();
    log.flushed.recv_timeout(Duration::from_secs(30)).unwrap();
    let file = fs::read_dir(data.path().join("logs"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    let records: Vec<Value> = fs::read_to_string(file)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(records.len(), 3);
    for row in &records[1..] {
        assert_eq!(row["workerSession"], worker.session.to_string());
    }
    assert_eq!(records[1]["event"], "workerStandardError");
    assert_eq!(records[1].as_object().unwrap().len(), 5);
    assert_eq!(records[2]["event"], "workerExited");
    assert_eq!(records[2]["exitCode"], -1);
}

fn seed(data: &Path, stamp: &str, bytes: &[u8]) -> PathBuf {
    let path = data
        .join("logs")
        .join(format!("deifinu-{stamp}-{}.jsonl", Uuid::new_v4().simple()));
    fs::create_dir_all(data.join("logs")).unwrap();
    fs::write(&path, bytes).unwrap();
    path
}

#[test]
fn repairs_partial_lines_and_logs_only_bounded_cli_fields() {
    let data = tempdir().unwrap();
    let path = seed(
        data.path(),
        &stamp(Timestamp::now()),
        b"{\"event\":\"old\"}\n{\"event\":\"interrupted",
    );
    write_session(data.path(), 2);
    let text = fs::read_to_string(path).unwrap();
    assert!(text.ends_with('\n'));
    let records: Vec<Value> = text
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(records.len(), 3);
    assert_eq!(records[0]["event"], "old");
    for record in &records[1..] {
        assert_eq!(record["host"], "cli");
        assert!(
            record["timestampUtc"]
                .as_str()
                .unwrap()
                .parse::<Timestamp>()
                .is_ok()
        );
    }
    assert_eq!(records[1]["level"], "information");
    assert_eq!(records[1]["event"], "cliStarted");
    assert_eq!(records[1].as_object().unwrap().len(), 4);
    assert_eq!(records[2]["level"], "error");
    assert_eq!(records[2]["event"], "cliFailed");
    assert_eq!(records[2]["exitCode"], 2);
    assert_eq!(records[2].as_object().unwrap().len(), 5);
}

#[test]
fn rotates_only_recognized_files_and_preserves_every_complete_record() {
    let data = tempdir().unwrap();
    let data = data.path();
    let unrelated = seed(data, "20250230T000000000Z", b"user data");
    let expired = seed(data, "20250101T000000000Z", b"{}\n");
    let oldest = seed(data, "20250114T010000000Z", b"{}\n");
    for hour in 2..=4 {
        seed(data, &format!("20250114T0{hour}0000000Z"), b"{}\n");
    }
    let full = seed(data, "20250114T050000000Z", &vec![b'\n'; 5_000_000]);
    append(data, "2025-01-15T00:00:00Z".parse().unwrap(), b"{}\n").unwrap();
    assert_eq!(fs::read(unrelated).unwrap(), b"user data");
    assert!(!expired.exists() && !oldest.exists());
    assert_eq!(fs::metadata(full).unwrap().len(), 5_000_000);
    assert_eq!(fs::read_dir(data.join("logs")).unwrap().count(), 6);
}

#[test]
fn unavailable_log_directory_is_nonfatal_and_success_has_one_event() {
    let data = tempdir().unwrap();
    let logs = data.path().join("logs");
    fs::write(&logs, "keep").unwrap();
    write_session(data.path(), 2);
    assert_eq!(fs::read_to_string(&logs).unwrap(), "keep");
    fs::remove_file(&logs).unwrap();
    write_session(data.path(), 0);
    let path = fs::read_dir(logs).unwrap().next().unwrap().unwrap().path();
    let record: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
    assert_eq!(record["event"], "cliStarted");
}
