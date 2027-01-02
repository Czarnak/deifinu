use super::*;
use serde_json::{Value, json};

const BUSY: &str = "A Deifinu update is in progress. Try again after it completes.";
const UNAVAILABLE: &str = "Deifinu could not coordinate access to this installation.";

fn activity(root: &Path) -> PathBuf {
    root.join("installation-activity")
}

fn marker(root: &Path) -> PathBuf {
    let dir = activity(root);
    fs::create_dir_all(&dir).unwrap();
    dir.join("handoff.json")
}

fn identity(seconds_ago: i64) -> Value {
    let pid = std::process::id();
    let process = open_process(pid).unwrap();
    let start = creation_ticks(&process).unwrap() - seconds_ago * 10_000_000;
    json!({ "ProcessId":pid, "StartTimeUtcTicks":start })
}

fn state(phase: i32) -> Value {
    json!({
        "Version":1, "Nonce":"218b2460-117a-4182-b54d-2654fcdf5fa0",
        "Owner":identity(2), "Phase":phase,
        "Helper":(phase >= 3).then(|| identity(1)),
        "Updater":(phase == 5).then(|| identity(3))
    })
}

#[test]
fn desktop_sees_unique_exclusive_cli_leases_even_without_installation_markers() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let first = enter(root, root).unwrap();
    let second = enter(root, root).unwrap();
    assert_ne!(first.path, second.path);
    let path = first.path.clone();
    assert_eq!(path.parent(), Some(activity(root).as_path()));
    let id = path
        .file_name()
        .unwrap()
        .to_str()
        .unwrap()
        .strip_prefix("cli-")
        .unwrap()
        .strip_suffix(".lease")
        .unwrap();
    assert_eq!(id.len(), 32);
    assert!(Uuid::parse_str(id).is_ok());
    assert_eq!(File::open(&path).unwrap_err().raw_os_error(), Some(32));
    drop(first);
    assert!(!path.exists());
    assert!(second.path.is_file());
}

#[test]
fn admission_times_out_without_creating_a_lease() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    fs::create_dir(activity(root)).unwrap();
    let _locked = File::options()
        .write(true)
        .create_new(true)
        .share_mode(0)
        .open(activity(root).join("admission.lock"))
        .unwrap();
    let start = Instant::now();
    assert_eq!(enter(root, root).unwrap_err(), UNAVAILABLE);
    assert!(start.elapsed() >= Duration::from_secs(2));
    assert_eq!(fs::read_dir(activity(root)).unwrap().count(), 1);
}

#[test]
fn rejects_unexpected_path_types_and_inaccessible_state() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    fs::write(activity(root), b"").unwrap();
    assert_eq!(enter(root, root).unwrap_err(), UNAVAILABLE);
    fs::remove_file(activity(root)).unwrap();
    let file = marker(root);
    fs::create_dir(&file).unwrap();
    assert_eq!(enter(root, root).unwrap_err(), UNAVAILABLE);
    fs::remove_dir(&file).unwrap();
    fs::write(&file, state(1).to_string()).unwrap();
    let _locked = File::options().read(true).share_mode(0).open(file).unwrap();
    assert_eq!(enter(root, root).unwrap_err(), UNAVAILABLE);
}

#[test]
fn duplicate_version_cannot_hide_a_malformed_handoff() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let file = marker(root);
    let mut conflicting = state(1).to_string();
    conflicting.insert_str(1, r#""Version":"invalid","#);
    fs::write(&file, &conflicting).unwrap();
    assert_eq!(enter(root, root).unwrap_err(), UNAVAILABLE);
    assert_eq!(fs::read_to_string(&file).unwrap(), conflicting);
    assert!(fs::read_dir(activity(root)).unwrap().all(|entry| {
        !entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .ends_with(".lease")
    }));
}

#[test]
fn refuses_malformed_or_ambiguous_handoffs_without_removing_them() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let file = marker(root);
    let large = format!("{}{}", state(1), " ".repeat(4096));
    let positional = json!([1, state(1)["Nonce"], identity(2), 1, null, null]).to_string();
    for data in ["", "{", "{}", &large, &positional] {
        fs::write(&file, data).unwrap();
        assert_eq!(enter(root, root).unwrap_err(), UNAVAILABLE);
        assert_eq!(fs::read_to_string(&file).unwrap(), data);
    }
    for (phase, field, invalid) in [
        (1, "Version", json!(2)),
        (1, "Nonce", json!("00000000-0000-0000-0000-000000000000")),
        (1, "Nonce", json!("not a GUID")),
        (1, "Owner", json!({"ProcessId":0,"StartTimeUtcTicks":1})),
        (1, "Owner", json!([std::process::id(), 1])),
        (
            1,
            "Owner",
            json!({"ProcessId":1,"StartTimeUtcTicks":3155378976000000000_i64}),
        ),
        (1, "Phase", json!(0)),
        (1, "Helper", identity(1)),
        (2, "Updater", identity(3)),
        (3, "Helper", identity(2)),
        (4, "Helper", Value::Null),
        (5, "Updater", identity(1)),
        (5, "Updater", identity(2)),
        (5, "Updater", Value::Null),
    ] {
        let mut invalid_state = state(phase);
        invalid_state[field] = invalid;
        fs::write(&file, invalid_state.to_string()).unwrap();
        assert_eq!(
            enter(root, root).unwrap_err(),
            UNAVAILABLE,
            "{invalid_state}"
        );
        assert!(file.exists());
    }
}

#[test]
fn active_processes_remain_fenced_and_pid_reuse_allows_proven_recovery() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let file = marker(root);
    for (phase, role) in [
        (1, "Owner"),
        (2, "Owner"),
        (3, "Helper"),
        (4, "Helper"),
        (5, "Helper"),
        (5, "Updater"),
    ] {
        let mut active = state(phase);
        active[role] = identity(0);
        fs::write(&file, active.to_string()).unwrap();
        assert_eq!(enter(root, root).unwrap_err(), BUSY);
        assert!(file.exists());
    }
    for phase in 1..=3 {
        fs::write(&file, state(phase).to_string()).unwrap();
        let _lease = enter(root, root).unwrap();
        assert!(!file.exists());
    }
    fs::write(&file, state(4).to_string()).unwrap();
    assert_eq!(
        enter(root, root).unwrap_err(),
        "The last Deifinu update's launch status is unknown."
    );
    assert!(file.exists());
}

#[test]
fn tracked_cleanup_waits_for_the_installation_updater_even_after_both_pids_exit() {
    let temp = tempfile::tempdir().unwrap();
    let install = temp.path();
    let root = install.join("data");
    let file = marker(&root);
    fs::write(&file, state(5).to_string()).unwrap();
    let denied = enter_with(&root, install, |path| {
        assert_eq!(path, install.join("Update.exe"));
        true
    });
    assert_eq!(denied.unwrap_err(), BUSY);
    assert!(file.exists());
    let _lease = enter_with(&root, install, |_| false).unwrap();
    assert!(!file.exists());
}

#[test]
fn updater_image_comparison_uses_the_entire_path_ignoring_case() {
    let process = open_process(std::process::id()).unwrap();
    let exe = std::env::current_exe().unwrap();
    assert!(same_image(&process, &exe).unwrap());
    assert_eq!(
        image_units(Path::new(r"\\?\D:\Portable\Update.exe")),
        image_units(Path::new(r"D:\Portable\Update.exe"))
    );
    assert_eq!(
        image_units(Path::new(r"\\?\UNC\server\folder\Update.exe")),
        image_units(Path::new(r"\\server\folder\Update.exe"))
    );
    assert!(!same_image(&process, &exe.with_file_name("Update.exe")).unwrap());
    let alternate_case = exe.file_name().unwrap().to_ascii_uppercase();
    assert!(same_image(&process, &exe.with_file_name(alternate_case)).unwrap());
}
