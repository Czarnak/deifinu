use super::*;
use std::time::{Duration, UNIX_EPOCH};

fn stage(root: &Path, id: &str, content: &[u8]) -> Result<(PathBuf, PathBuf)> {
    let path = root.join(format!(".stage-{id}"));
    fs::create_dir(&path)?;
    fs::write(path.join(EXE), b"temporary")?;
    let marker = path.with_extension("owned");
    fs::write(&marker, content)?;
    Ok((path, marker))
}

fn version(root: &Path, id: u32, day: Option<u64>) -> Result<PathBuf> {
    let name = format!("{id:064x}");
    let dir = root.join(&name);
    fs::create_dir_all(dir.join("nested"))?;
    fs::write(dir.join(EXE), b"synthetic")?;
    fs::write(dir.join("nested/library.dll"), b"synthetic")?;
    mark_owned(root, &dir)?;
    if let Some(day) = day {
        let marker = File::create_new(root.join(format!(".used-{name}")))?;
        marker.set_modified(UNIX_EPOCH + Duration::from_secs(day * 86_400))?;
    }
    Ok(dir)
}

#[test]
fn process_probe_matches_the_running_test_binary_by_full_path() -> Result<()> {
    let image = std::env::current_exe()?;
    assert!(startup::running_image(&image)?);
    let temp = tempfile::tempdir()?;
    let unrelated = temp.path().join(image.file_name().unwrap());
    assert!(!startup::running_image(&unrelated)?);
    Ok(())
}

#[test]
fn interrupted_stages_require_exact_markers_and_skip_active_or_unrelated_paths() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let (abandoned, marker) = stage(root, &"a".repeat(32), STAGE_MARKER)?;
    let (active, busy) = stage(root, &"b".repeat(32), STAGE_MARKER)?;
    let (wrong_case, _) = stage(root, &"C".repeat(32), STAGE_MARKER)?;
    let (short, _) = stage(root, "bad", STAGE_MARKER)?;
    let (forged, _) = stage(root, &"d".repeat(32), b"deifinu-worker-stage-v1\n")?;
    let unmarked = root.join(format!(".stage-{}", "e".repeat(32)));
    fs::create_dir(&unmarked)?;
    let orphan = root.join(format!(".stage-{}.owned", "f".repeat(32)));
    fs::write(&orphan, STAGE_MARKER)?;

    sweep(root, |_| false, || true)?;
    assert!(abandoned.exists() && marker.exists());
    sweep(root, |dir| dir == active, || false)?;
    assert!(!abandoned.exists() && !marker.exists() && !orphan.exists());
    for retained in [active, busy, wrong_case, short, forged, unmarked] {
        assert!(retained.exists(), "{}", retained.display());
    }
    Ok(())
}

#[test]
fn successful_launch_keeps_three_uses_and_retries_an_older_active_copy() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let oldest = version(root, 1, Some(1))?;
    let second = version(root, 2, Some(2))?;
    let third = version(root, 3, Some(3))?;
    let fourth = version(root, 4, None)?;
    let failed = version(root, 5, None)?;
    let unrelated = root.join("6".repeat(64));
    fs::create_dir(&unrelated)?;
    fs::write(root.join(format!(".used-{}", "6".repeat(64))), b"")?;

    record(root, &fourth, |dir| dir == oldest, || false)?;
    assert!(oldest.exists());
    assert!(!failed.exists());
    assert!(!root.join(format!(".owned-{:064x}", 5)).exists());
    assert!(root.join(format!(".used-{:064x}", 4)).is_file());
    record(root, &fourth, |_| false, || false)?;
    assert!(!oldest.exists());
    assert!(!root.join(format!(".used-{:064x}", 1)).exists());
    assert!(!root.join(format!(".owned-{:064x}", 1)).exists());
    for retained in [second, third, fourth, unrelated] {
        assert!(retained.is_dir());
    }
    Ok(())
}

#[test]
fn cancelled_pruning_and_locked_entries_preserve_recoverable_versions() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let recent = version(root, 1, Some(3))?;
    let failed = version(root, 4, None)?;
    record(root, &recent, |_| false, || true)?;
    assert!(failed.exists());
    let locked = File::options()
        .read(true)
        .share_mode(0)
        .open(failed.join("nested/library.dll"))?;
    record(root, &recent, |_| false, || false)?;
    assert!(failed.join(EXE).is_file());
    assert!(root.join(format!(".owned-{:064x}", 4)).is_file());
    drop(locked);
    record(root, &recent, |_| false, || false)?;
    assert!(!failed.exists());
    Ok(())
}

#[test]
fn hard_links_cannot_grant_ownership_advance_mtime_or_trigger_partial_tree_deletion() -> Result<()>
{
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let external = root.join("external");
    fs::write(&external, b"preserve")?;
    let old = UNIX_EPOCH + Duration::from_secs(86_400);
    File::options()
        .write(true)
        .open(&external)?
        .set_modified(old)?;
    let cache = version(root, 1, None)?;
    let foreign = root.join("b".repeat(64));
    fs::create_dir(&foreign)?;
    fs::hard_link(&external, root.join(format!(".owned-{}", "b".repeat(64))))?;
    assert!(mark_owned(root, &foreign).is_err());
    record(root, &cache, |_| false, || false)?;
    assert!(foreign.is_dir());
    let used = root.join(format!(".used-{:064x}", 1));
    fs::remove_file(&used)?;
    fs::hard_link(&external, &used)?;
    assert!(record(root, &cache, |_| false, || false).is_err());
    assert_eq!(fs::metadata(&external)?.modified()?, old);
    let digest = root.join("2".repeat(64));
    fs::hard_link(&external, &digest)?;
    assert!(delete_regular_file(&digest).is_err());
    assert!(digest.exists());
    let linked = cache.join("nested/hardlink");
    fs::hard_link(&external, &linked)?;
    assert!(delete_regular_tree(&cache).is_err());
    assert_eq!(fs::read(&external)?, b"preserve");
    assert!(cache.join(EXE).exists() && cache.join("nested/library.dll").exists());
    Ok(())
}

#[test]
fn directory_links_in_an_owned_stage_preserve_the_marker_and_all_files() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let (dir, marker) = stage(root, &"c".repeat(32), STAGE_MARKER)?;
    let outside = root.join("outside");
    fs::create_dir(&outside)?;
    fs::write(outside.join("keep"), b"keep")?;
    match std::os::windows::fs::symlink_dir(&outside, dir.join("link")) {
        Err(error) if error.raw_os_error() == Some(1314) => return Ok(()),
        result => result?,
    }
    assert!(clean_stage(&marker, |_| false).is_err());
    assert!(marker.exists() && dir.join(EXE).exists());
    assert_eq!(fs::read(outside.join("keep"))?, b"keep");
    Ok(())
}

#[test]
fn repair_removes_only_the_single_regular_file_at_a_cache_key() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let file = temp.path().join("a".repeat(64));
    fs::write(&file, b"damaged")?;
    delete_regular_file(&file)?;
    assert!(!file.exists());
    Ok(())
}

#[test]
fn malformed_ownership_targets_never_create_markers() -> Result<()> {
    let temp = tempfile::tempdir()?;
    for name in [
        "bad".to_owned(),
        "A".repeat(64),
        format!("nested/{}", "a".repeat(64)),
    ] {
        assert!(mark_owned(temp.path(), &temp.path().join(name)).is_err());
    }
    assert_eq!(fs::read_dir(temp.path())?.count(), 0);
    Ok(())
}
