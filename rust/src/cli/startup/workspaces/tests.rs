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
fn lease_matches_desktop_protocol_and_releases_its_own_workspace() -> io::Result<()> {
    let temp = tempdir()?;
    let data = temp.path().join("Łódź");
    let lease = Workspace::create(&data)?;
    let payload = lease.payload();
    let session = payload.parent().unwrap().to_path_buf();
    assert_eq!(session.parent(), Some(data.join("workspaces").as_path()));
    assert_eq!(payload, session.join("payload"));
    assert!(fs::read_dir(payload)?.next().is_none());
    let name = session.file_name().unwrap().to_str().unwrap();
    let id = Uuid::parse_str(name.strip_prefix("session-").unwrap()).unwrap();
    assert_eq!(name, format!("session-{}", id.simple()));
    let marker = fs::read_to_string(session.join("owner.txt"))?;
    let prefix = format!("deifinu-workspace-v1\r\n{name}\r\n");
    let time = marker
        .strip_prefix(&prefix)
        .unwrap()
        .strip_suffix("\r\n")
        .unwrap();
    let created = time.parse::<Timestamp>().unwrap();
    assert_eq!(
        time,
        format!("{:.7}", created.display_with_offset(Offset::UTC))
    );
    assert!(File::open(session.join("active.lock")).is_err());
    assert!(fs::rename(payload, session.join("moved")).is_err());
    fs::write(payload.join("image.png"), b"fixture")?;
    let other = Workspace::create(&data)?;
    sweep_before(&data, Timestamp::now() + SignedDuration::from_hours(24));
    assert_eq!(fs::read(payload.join("image.png"))?, b"fixture");
    drop(lease);
    assert!(!session.try_exists()?);
    assert!(other.payload().is_dir());
    drop(other);
    assert!(fs::read_dir(data.join("workspaces"))?.next().is_none());
    Ok(())
}

#[test]
fn release_requires_valid_ownership_and_preserves_a_blocked_session_for_retry() -> io::Result<()> {
    let data = tempdir()?;
    let tampered = Workspace::create(data.path())?;
    let session = tampered.payload().parent().unwrap().to_owned();
    fs::write(session.join("owner.txt"), "not owned")?;
    drop(tampered);
    assert!(session.join("payload").is_dir());
    let blocked = Workspace::create(data.path())?;
    let retry = blocked.payload().parent().unwrap().to_owned();
    let file = blocked.payload().join("busy");
    fs::write(&file, b"still in use")?;
    let held = File::options().read(true).share_mode(0).open(file)?;
    drop(blocked);
    assert!(retry.join("owner.txt").is_file() && retry.join("active.lock").is_file());
    drop(held);
    sweep_before(
        data.path(),
        Timestamp::now() + SignedDuration::from_hours(24),
    );
    assert!(!retry.try_exists()?);
    assert!(session.join("payload").is_dir());
    Ok(())
}

#[test]
fn unavailable_root_is_reported_without_replacing_the_existing_file() -> io::Result<()> {
    let temp = tempdir()?;
    let root = temp.path().join("workspaces");
    fs::write(&root, b"external")?;
    let error = Workspace::create(temp.path()).err().unwrap();
    assert_eq!(
        error.to_string(),
        "The temporary workspace root contains a linked or non-directory path."
    );
    assert_eq!(fs::read(&root)?, b"external");
    Ok(())
}

#[test]
fn failed_initialization_removes_only_the_files_it_created() -> io::Result<()> {
    let root = tempdir()?;
    let name = format!("session-{}", Uuid::new_v4().simple());
    let session = root.path().join(&name);
    let payload = session.join("payload");
    fs::create_dir_all(&payload)?;
    fs::write(payload.join("external"), b"keep")?;
    assert!(initialize(&session, &name).is_err());
    assert!(!session.join("owner.txt").try_exists()?);
    assert!(!session.join("active.lock").try_exists()?);
    assert_eq!(fs::read(payload.join("external"))?, b"keep");
    fs::write(session.join("owner.txt"), b"foreign marker")?;
    assert!(initialize(&session, &name).is_err());
    assert_eq!(fs::read(session.join("owner.txt"))?, b"foreign marker");
    assert!(!session.join("active.lock").try_exists()?);
    fs::write(session.join("active.lock"), b"foreign lock")?;
    assert!(initialize(&session, &name).is_err());
    assert_eq!(fs::read(session.join("active.lock"))?, b"foreign lock");
    Ok(())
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
    assert!(Workspace::create(&alias).is_err());
    let fresh = Workspace::create(root.path()).unwrap();
    let fresh_payload = fresh.payload().to_owned();
    junction(&fresh_payload.join("link"), &outside);
    drop(fresh);
    assert!(fresh_payload.is_dir());
    junction(&local.join("payload/nested/link"), &outside);
    collect(root.path());
    collect(&alias);
    assert!(outside.join("payload/nested/file").exists());
    assert!(local.join("payload/nested/file").exists());
}
