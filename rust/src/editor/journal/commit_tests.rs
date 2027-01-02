use super::*;
use std::cell::Cell;
use std::panic::{catch_unwind, resume_unwind};

type Point = (&'static str, usize);
type Fault = (Point, fn(&Path) -> Result<()>);

// Each test can interrupt just its own writer. Taking the hook before running
// it keeps an injected failure out of recovery and any subsequent retry.
thread_local! {
    static FAULT: Cell<Option<Fault>> = const { Cell::new(None) };
}

pub(super) fn checkpoint(root: &Path, marker: &'static str, completed: usize) -> Result<()> {
    if let Some((point, action)) = FAULT.take() {
        if point == (marker, completed) {
            return action(root);
        }
        FAULT.set(Some((point, action)));
    }
    Ok(())
}

fn project() -> Result<(tempfile::TempDir, PathBuf)> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?.join("Demo.deifinu");
    create(&root, None)?;
    Ok((temp, root))
}

#[test]
fn writer_contention_reports_the_shared_project_lock() -> Result<()> {
    let (_temp, root) = project()?;
    let writer = lock(&root)?;
    for error in [lock(&root).unwrap_err(), review_lock(&root).unwrap_err()] {
        assert_eq!(
            format!("{error:#}"),
            "The project is in use by another Deifinu command. Try again when it finishes."
        );
    }
    drop(writer);
    drop(lock(&root)?);
    Ok(())
}

fn unchanged_manifest(root: &Path) -> Result<Change> {
    let bytes = fs::read(root.join(MANIFEST))?;
    Ok(Change {
        path: MANIFEST.into(),
        before: Some(bytes.clone()),
        after: Some(bytes),
    })
}

#[test]
fn preflight_rejects_stale_guards_before_publishing_a_journal() -> Result<()> {
    let (_temp, root) = project()?;
    let _writer = lock(&root)?;
    let project = Project::capture(&root)?;
    let guard = history::Guard {
        path: METADATA.into(),
        expected: None,
    };
    let error = commit(
        &root,
        &[unchanged_manifest(&root)?],
        &[guard],
        project.files(),
    )
    .unwrap_err();
    assert_eq!(
        error.to_string(),
        "The project file changed while preparing the save: .editor/project.json. Read it again before editing."
    );
    assert!(!root.join(DIR).exists());
    Ok(())
}

#[test]
fn malformed_entries_are_rejected_before_publication() -> Result<()> {
    let (_temp, root) = project()?;
    let _writer = lock(&root)?;
    let project = Project::capture(&root)?;
    for (changes, message) in [
        (
            vec![Change {
                path: "source/missing.hmi.js".into(),
                before: None,
                after: None,
            }],
            "A save entry must change at least one file version.",
        ),
        (
            vec![unchanged_manifest(&root)?, unchanged_manifest(&root)?],
            "The project save contains a duplicate path: bundle.json.",
        ),
    ] {
        let error = commit(&root, &changes, &[], project.files()).unwrap_err();
        assert_eq!(error.to_string(), message);
        assert!(!root.join(DIR).exists());
    }
    Ok(())
}

const OLD: &str = "source/old.hmi.yml";
const NEW: &str = "source/new.hmi.yml";
const MISSING: &str = "source/missing.hmi.js";

fn mixed_project() -> Result<(tempfile::TempDir, PathBuf)> {
    let (temp, root) = project()?;
    fs::create_dir(root.join("source"))?;
    fs::write(root.join(OLD), b"old")?;
    Ok((temp, root))
}

// One transaction contains a replace, delete, addition, and history publication.
fn save_mixed(root: &Path) -> Result<()> {
    let _writer = lock(root)?;
    let original = Project::capture(root)?;
    let mut manifest = original.manifest().clone();
    manifest["name"] = json!("Next");
    let changes = [
        Change {
            path: MANIFEST.into(),
            before: Some(original.read(MANIFEST)?),
            after: Some(serde_json::to_vec(&manifest)?),
        },
        Change {
            path: OLD.into(),
            before: Some(original.read(OLD)?),
            after: None,
        },
        Change {
            path: NEW.into(),
            before: None,
            after: Some(b"new".to_vec()),
        },
        Change {
            path: HISTORY.into(),
            before: None,
            after: Some(br#"{"steps":[]}"#.to_vec()),
        },
    ];
    let mut expected = original.files().clone();
    for change in &changes[..3] {
        if let Some(bytes) = &change.after {
            expected.insert(
                change.path.clone(),
                Version {
                    version: hash(bytes),
                    size: bytes.len() as u64,
                },
            );
        } else {
            expected.remove(&change.path);
        }
    }
    let metadata = &original.files()[METADATA];
    let guards = [
        history::Guard {
            path: MISSING.into(),
            expected: None,
        },
        history::Guard {
            path: METADATA.into(),
            expected: Some(history::Stamp {
                hash: metadata.version.clone(),
                length: metadata.size,
            }),
        },
    ];
    commit(root, &changes, &guards, &expected)
}

fn verify_mixed(root: &Path, committed: bool) -> Result<()> {
    let reopened = Project::open(root)?;
    assert!(!root.join(DIR).exists());
    if committed {
        assert_eq!(reopened.name(), "Next");
        assert_eq!(reopened.read(NEW)?, b"new");
        assert_eq!(fs::read(root.join(HISTORY))?, br#"{"steps":[]}"#);
        assert!(!root.join(OLD).exists());
    } else {
        assert_eq!(reopened.name(), "Demo");
        assert_eq!(reopened.read(OLD)?, b"old");
        assert!(!root.join(NEW).exists());
        assert!(!root.join(HISTORY).exists());
    }
    Ok(())
}

const BEFORE_COMMIT: &[Point] = &[
    ("directory", 0),
    ("stage", 0),
    ("stage", 2),
    ("stage", 3),
    ("preparing.json", 0),
    ("pending.json", 0),
    ("pending.json", 1),
    ("pending.json", 2),
    ("pending.json", 3),
    ("pending.json", 4),
    ("checked", 4),
];

#[test]
fn reopen_after_interruption_selects_the_whole_old_or_new_save() -> Result<()> {
    let committed = ("committed.json", 4);
    for point in BEFORE_COMMIT.iter().copied().chain([committed]) {
        let (_temp, root) = mixed_project()?;
        // Simulate process loss without running commit's error handler.
        FAULT.set(Some((point, |_| resume_unwind(Box::new("interrupted")))));
        let interrupted = catch_unwind(|| save_mixed(&root)).expect_err("missing checkpoint");
        assert_eq!(interrupted.downcast_ref::<&str>(), Some(&"interrupted"));
        assert!(root.join(DIR).is_dir(), "{point:?}");
        verify_mixed(&root, point == committed)?;
    }
    Ok(())
}

#[test]
fn failed_writes_roll_back_immediately_and_can_be_retried() -> Result<()> {
    for &point in BEFORE_COMMIT {
        let (_temp, root) = mixed_project()?;
        FAULT.set(Some((point, |_| bail!("simulated write error"))));
        assert_eq!(
            save_mixed(&root).unwrap_err().to_string(),
            "simulated write error",
            "{point:?}"
        );
        assert!(!root.join(DIR).exists(), "{point:?}");
        verify_mixed(&root, false)?;
        save_mixed(&root)?;
        verify_mixed(&root, true)?;
    }
    Ok(())
}

#[test]
fn absent_guard_is_rechecked_after_outputs_are_opened() -> Result<()> {
    let (_temp, root) = mixed_project()?;
    FAULT.set(Some((("checked", 4), |root| {
        fs::write(root.join(MISSING), b"external")?;
        Ok(())
    })));
    assert!(save_mixed(&root).unwrap_err().to_string().contains(MISSING));
    verify_mixed(&root, false)?;
    assert_eq!(fs::read(root.join(MISSING))?, b"external");
    Ok(())
}

#[test]
fn applying_the_next_change_rechecks_its_preimage() -> Result<()> {
    let (_temp, root) = mixed_project()?;
    FAULT.set(Some((("pending.json", 1), |root| {
        fs::write(root.join(OLD), b"external")?;
        Ok(())
    })));
    assert_eq!(
        save_mixed(&root).unwrap_err().to_string(),
        changed_externally(OLD).to_string()
    );
    assert_eq!(Project::open(&root)?.name(), "Demo");
    assert_eq!(fs::read(root.join(OLD))?, b"external");
    assert!(!root.join(DIR).exists());
    Ok(())
}

#[test]
fn guard_drift_before_the_commit_point_rolls_back_the_whole_save() -> Result<()> {
    let (_temp, root) = mixed_project()?;
    FAULT.set(Some((("pending.json", 4), |root| {
        fs::write(root.join(MISSING), b"external")?;
        Ok(())
    })));
    assert_eq!(
        save_mixed(&root).unwrap_err().to_string(),
        changed_externally(MISSING).to_string()
    );
    verify_mixed(&root, false)?;
    assert_eq!(fs::read(root.join(MISSING))?, b"external");
    Ok(())
}

#[test]
fn unrelated_addition_invalidates_the_full_snapshot() -> Result<()> {
    let (_temp, root) = mixed_project()?;
    FAULT.set(Some((("pending.json", 3), |root| {
        fs::write(root.join("source/extra.hmi.yml"), b"external")?;
        Ok(())
    })));
    assert_eq!(
        error_code(&save_mixed(&root).unwrap_err()),
        "project_changed"
    );
    verify_mixed(&root, false)?;
    assert_eq!(fs::read(root.join("source/extra.hmi.yml"))?, b"external");
    Ok(())
}

#[test]
fn failed_restoration_names_the_conflict_and_keeps_recovery_reachable() -> Result<()> {
    let (_temp, root) = mixed_project()?;
    FAULT.set(Some((("pending.json", 3), |root| {
        fs::write(root.join(NEW), b"external")?;
        Ok(())
    })));
    let error = save_mixed(&root).unwrap_err();
    assert_eq!(error_code(&error), "file_error");
    assert_eq!(
        format!("{error:#}"),
        format!(
            "The save was interrupted and recovery is incomplete. Could not safely recover these files: {NEW}. The recovery journal is still present."
        )
    );
    assert!(root.join(DIR).join("pending.json").is_file());
    assert_eq!(fs::read(root.join(NEW))?, b"external");
    fs::rename(root.join(NEW), root.join("preserved.yml"))?;
    verify_mixed(&root, false)?;
    Ok(())
}

#[test]
fn a_custom_screen_can_recover_with_or_without_a_manifest_change() -> Result<()> {
    const VIEW: &str = "views/Bench.json";
    const SOURCE: &str = "source/Bench.screen.hmi.yml";
    for (point, change_manifest) in [
        (("manifest.before", 0), false),
        (("manifest.after", 0), true),
        (("pending.json", 1), false),
        (("pending.json", 2), true),
    ] {
        let (_temp, root) = project()?;
        fs::create_dir(root.join("source"))?;
        fs::write(root.join(SOURCE), b"Bench:")?;
        fs::create_dir(root.join("views"))?;
        let mut view = json!({"name":"Bench","sourcePath":&SOURCE[7..],"root":{},"diagnostics":[]});
        fs::write(root.join(VIEW), serde_json::to_vec(&view)?)?;
        let mut manifest = Project::capture(&root)?.manifest().clone();
        manifest["contents"]["sources"] = json!([SOURCE]);
        manifest["contents"]["screens"] = json!([VIEW]);
        fs::write(root.join(MANIFEST), serde_json::to_vec(&manifest)?)?;
        let original = Project::open(&root)?;
        view["width"] = json!(200);
        let mut changes = Changes::from([(VIEW.into(), Some(serde_json::to_vec(&view)?))]);
        if change_manifest {
            manifest["name"] = json!("Next");
            changes.insert(MANIFEST.into(), Some(serde_json::to_vec(&manifest)?));
        }
        FAULT.set(Some((point, |_| resume_unwind(Box::new("interrupted")))));
        let interrupted = catch_unwind(|| original.save(changes)).expect_err("missing checkpoint");
        assert_eq!(interrupted.downcast_ref::<&str>(), Some(&"interrupted"));
        assert_eq!(Project::open(&root)?.files(), original.files());
        assert!(!root.join(DIR).exists());
    }
    Ok(())
}

#[cfg(windows)]
#[test]
fn final_handles_deny_writers_and_deletion_through_the_commit_point() -> Result<()> {
    let (_temp, root) = mixed_project()?;
    FAULT.set(Some((("checked", 4), |root| {
        for path in [MANIFEST, METADATA, NEW, HISTORY] {
            let path = root.join(path);
            assert!(OpenOptions::new().write(true).open(&path).is_err());
            assert!(fs::remove_file(&path).is_err());
        }
        Ok(())
    })));
    save_mixed(&root)?;
    assert!(FAULT.take().is_none());
    verify_mixed(&root, true)?;
    Ok(())
}
