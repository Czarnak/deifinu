use super::*;

#[test]
fn move_new_preserves_both_files_on_collision() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?;
    let source = root.join("next.stage");
    let target = root.join("existing.yml");
    fs::write(&source, b"staged")?;
    fs::write(&target, b"external")?;
    assert!(move_new(&source, &target).is_err());
    assert_eq!(fs::read(&source)?, b"staged");
    assert_eq!(fs::read(&target)?, b"external");
    Ok(())
}

#[test]
fn replacement_preserves_verified_bytes_at_long_unicode_paths() -> Result<()> {
    let temp = tempfile::tempdir()?;
    #[cfg(windows)]
    let mut root = temp.path().to_path_buf();
    #[cfg(not(windows))]
    let mut root = temp.path().canonicalize()?;
    for _ in 0..4 {
        root.push("Łódź🚦".repeat(15));
    }
    let transaction = root.join(".editor").join("transaction");
    fs::create_dir_all(&transaction)?;
    let target = root.join("甲.yml");
    let staged = transaction.join("0.stage");
    let backup = transaction.join("0.before");
    fs::write(&staged, b"initial")?;
    move_new(&staged, &target)?;
    assert!(!staged.try_exists()?);
    let mut pin = open_version(&target, &hash(b"initial").to_lowercase(), "甲.yml", true)?;
    fs::write(&staged, b"new")?;
    replace_with_backup(&staged, &target, &backup)?;
    let mut held = Vec::new();
    pin.read_to_end(&mut held)?;
    assert_eq!(held, b"initial");
    assert_eq!(fs::read(&backup)?, b"initial");
    assert_eq!(fs::read(&target)?, b"new");
    assert!(!staged.try_exists()?);
    Ok(())
}

#[test]
fn replacement_never_discards_existing_backup_or_moves_without_stage() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?;
    let (staged, target, backup) = (root.join("stage"), root.join("file"), root.join("before"));
    fs::write(&target, b"original")?;
    assert!(replace_with_backup(&staged, &target, &backup).is_err());
    assert_eq!(fs::read(&target)?, b"original");
    assert!(!backup.try_exists()?);
    fs::write(&staged, b"staged")?;
    fs::write(&backup, b"external")?;
    assert!(replace_with_backup(&staged, &target, &backup).is_err());
    assert_eq!(fs::read(&staged)?, b"staged");
    assert_eq!(fs::read(&target)?, b"original");
    assert_eq!(fs::read(&backup)?, b"external");
    Ok(())
}

#[test]
fn version_pin_reports_the_project_path_on_content_mismatch() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let path = temp.path().canonicalize()?.join("0.before");
    let relative = "screens/Panel.yml";
    for existing in [false, true] {
        if existing {
            fs::write(&path, b"external")?;
        }
        let error = open_version(&path, &hash(b"expected"), relative, true).unwrap_err();
        assert_eq!(error_code(&error), "file_error");
        assert_eq!(error.to_string(), changed_externally(relative).to_string());
    }
    fs::write(&path, b"unlocked")?;
    Ok(())
}

#[test]
fn version_pin_hashes_history_above_the_screen_limit_but_stays_bounded() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let path = temp.path().canonicalize()?.join("history.json");
    File::create_new(&path)?.set_len(MAX_FILE as u64 + 1)?;
    let expected = version(&path)?.unwrap().version;
    assert!(open_version(&path, &expected, "screen.yml", false).is_err());
    open_version(&path, &expected, HISTORY, false)?;
    File::options()
        .write(true)
        .open(&path)?
        .set_len(MAX_HISTORY as u64 + 1)?;
    let error = open_version(&path, &expected, HISTORY, false).unwrap_err();
    assert_eq!(error_code(&error), "file_error");
    assert_eq!(error.to_string(), changed_externally(HISTORY).to_string());
    Ok(())
}

#[cfg(windows)]
#[test]
fn win32_paths_preserve_unicode_and_existing_verbatim_prefixes() -> Result<()> {
    for (path, expected) in [
        (r"C:\Łódź\画面", r"\\?\C:\Łódź\画面"),
        (r"\\host\share\🚦", r"\\?\UNC\host\share\🚦"),
    ] {
        let terminated: Vec<_> = expected.encode_utf16().chain([0]).collect();
        assert_eq!(wide(Path::new(path))?, terminated);
        assert_eq!(wide(Path::new(expected))?, terminated);
    }
    assert!(wide(Path::new("C:\\file\0ignored")).is_err());
    Ok(())
}

#[cfg(windows)]
#[test]
fn version_pin_blocks_writes_and_allows_only_requested_deletes() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let path = temp.path().join("screen");
    let moved = temp.path().join("previous");
    fs::write(&path, b"original")?;
    let expected = hash(b"original");
    let fixed = open_version(&path, &expected, "screen", false)?;
    assert_eq!(fs::read(&path)?, b"original");
    assert!(File::options().write(true).open(&path).is_err());
    assert!(move_new(&path, &moved).is_err());
    assert!(!moved.try_exists()?);
    let staged = temp.path().join("stage");
    fs::write(&staged, b"staged")?;
    assert!(replace_with_backup(&staged, &path, &moved).is_err());
    assert_eq!(fs::read(&staged)?, b"staged");
    assert_eq!(fs::read(&path)?, b"original");
    assert!(!moved.try_exists()?);
    drop(fixed);
    let _movable = open_version(&path, &expected, "screen", true)?;
    assert!(File::options().write(true).open(&path).is_err());
    move_new(&path, &moved)?;
    assert_eq!(fs::read(&moved)?, b"original");
    Ok(())
}

#[cfg(unix)]
#[test]
fn transaction_does_not_follow_links_inside_a_project() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?;
    let link = root.join("link");
    let real = root.join("real");
    fs::create_dir(&real)?;
    std::os::unix::fs::symlink(&real, &link)?;
    let target = link.join("target");
    let staged = root.join("staged");
    fs::write(&target, b"outside")?;
    fs::write(&staged, b"staged")?;
    assert!(open_version(&target, &hash(b"outside"), "link/target", true).is_err());
    assert!(replace_with_backup(&staged, &target, &root.join("previous")).is_err());
    assert_eq!(fs::read(&staged)?, b"staged");
    assert_eq!(fs::read(&target)?, b"outside");
    Ok(())
}
