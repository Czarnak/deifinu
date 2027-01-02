use super::*;
use std::path::PathBuf;
use std::process::Command;
use tempfile::tempdir;
use uuid::Uuid;

const OLD: &str = "2024-12-31T23:59:59.9999999+00:00";

fn session(data: &Path, time: &str) -> PathBuf {
    let name = format!("session-{}", Uuid::new_v4().simple());
    let path = data.join("workspaces").join(&name);
    fs::create_dir_all(path.join("payload/nested")).unwrap();
    fs::write(path.join("payload/nested/file"), "fixture").unwrap();
    File::create(path.join("active.lock")).unwrap();
    fs::write(
        path.join("owner.txt"),
        format!("deifinu-workspace-v1\r\n{name}\r\n{time}\r\n"),
    )
    .unwrap();
    path
}

fn collect(root: &Path) {
    sweep_before(root, "2025-01-01T00:00:00Z".parse().unwrap());
}

#[test]
fn respects_exact_cutoff_protocol_and_exclusive_desktop_lease() {
    let data = tempdir().unwrap();
    let data = data.path();
    let old = session(data, OLD);
    let at = session(data, "2025-01-01T00:00:00.0000000+00:00");
    let active = session(data, OLD);
    let lease = File::options()
        .read(true)
        .write(true)
        .share_mode(0)
        .open(active.join("active.lock"))
        .unwrap();
    collect(data);
    assert!(!old.exists());
    assert!(at.exists() && active.exists());
    drop(lease);
    collect(data);
    assert!(at.exists() && !active.exists());
}

#[test]
fn only_complete_unambiguous_ownership_allows_removal() {
    let root = tempdir().unwrap();
    let root = root.path();
    let wrong = session(root, OLD);
    let unknown = session(root, OLD);
    let unlocked = session(root, OLD);
    let empty = session(root, OLD);
    let offset = session(root, "2024-12-31T08:00:00.0000000+02:00");
    let extra = session(root, "2024-12-31T08:00:00.0000000+00:00\nother");
    let malformed = session(root, "2024-12-31T08:00:00+00:00");
    fs::copy(unknown.join("owner.txt"), wrong.join("owner.txt")).unwrap();
    fs::write(unknown.join("keep.txt"), "keep").unwrap();
    fs::remove_file(unlocked.join("active.lock")).unwrap();
    fs::remove_dir_all(empty.join("payload")).unwrap();
    collect(root);
    for preserved in [wrong, unknown, unlocked, offset, extra, malformed] {
        assert!(preserved.join("payload/nested/file").exists());
    }
    assert!(!empty.exists());
}

#[test]
fn inaccessible_payload_keeps_markers_for_retry_without_blocking_others() {
    let root = tempdir().unwrap();
    let root = root.path();
    let blocked = session(root, OLD);
    let free = session(root, OLD);
    let held = File::options()
        .read(true)
        .share_mode(0)
        .open(blocked.join("payload/nested/file"))
        .unwrap();
    collect(root);
    assert!(blocked.join("owner.txt").is_file() && blocked.join("active.lock").is_file());
    assert!(!free.exists());
    drop(held);
    collect(root);
    assert!(!blocked.exists());
}

fn junction(link: &Path, target: &Path) {
    let result = Command::new("pwsh")
        .args(["-NoProfile", "-NonInteractive", "-Command"])
        .arg("New-Item -ItemType Junction -Path $env:LINK -Target $env:DEST -ErrorAction Stop | Out-Null")
        .env("LINK", link)
        .env("DEST", target)
        .output()
        .unwrap();
    assert!(result.status.success(), "{:?}", result.stderr);
}

#[test]
fn never_follows_junctions_even_inside_a_payload_or_above_the_workspace_root() {
    let root = tempdir().unwrap();
    let external = tempdir().unwrap();
    let outside = session(external.path(), OLD);
    let local = session(root.path(), OLD);
    let alias = root.path().join("alias");
    junction(&alias, external.path());
    junction(&local.join("payload/nested/link"), &outside);
    collect(root.path());
    collect(&alias);
    assert!(outside.join("payload/nested/file").exists());
    assert!(local.join("payload/nested/file").exists());
}
