use super::*;
use crate::vci::Workspace;
use std::cell::Cell;

const SCRIPT: &str = "zz/module.js";

fn workspace(root: &Path) -> Result<Workspace> {
    let input = root.join("workspace");
    fs::create_dir_all(input.join("Panel/Screens"))?;
    fs::copy(
        "../tests/fixtures/producer-rdf/plain-screen.hmi.yml",
        input.join("Panel/Screens/Overview.screen.hmi.yml"),
    )?;
    Workspace::read(&input)
}

fn staged(root: &Path) -> Option<PathBuf> {
    fs::read_dir(root)
        .ok()?
        .flatten()
        .find(|item| item.file_name().to_string_lossy().starts_with(".deifinu-"))
        .map(|entry| entry.path())
}

#[test]
fn cancellation_after_writing_discards_private_stages() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let bundle = workspace(root)?.build(&[], &[])?;
    let output = root.join("bundle.deifinu");
    for zip in [false, true] {
        let target = BundleDestination::pin(&output, zip)?;
        let error = bundle
            .publish_checked(&target, || {
                if let Some(path) = staged(root)
                    && (path.join("bundle.json").exists() || (zip && path.metadata()?.len() > 0))
                {
                    anyhow::bail!("operation cancelled");
                }
                Ok(())
            })
            .unwrap_err();
        assert_eq!(error.to_string(), "operation cancelled");
        assert!(!output.exists());
        assert!(staged(root).is_none());
    }
    Ok(())
}

#[test]
fn folder_publication_refuses_unknown_entries_and_linked_or_missing_files() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let mut bundle = workspace(root)?.build(&[], &[])?;
    bundle.files.insert(SCRIPT.into(), b"trusted".to_vec());
    let outside = root.join("external");
    fs::write(&outside, b"trusted")?;
    for change in [
        "extra",
        "empty directory",
        "hard link",
        "missing",
        "different",
    ] {
        let parent = root.join(change);
        let output = parent.join("bundle");
        let target = BundleDestination::pin(&output, false)?;
        let altered = Cell::new(false);
        let result = bundle.publish_checked(&target, || {
            let Some(stage) = staged(&parent) else {
                return Ok(());
            };
            let file = stage.join(SCRIPT);
            if file.is_file() && !altered.replace(true) {
                match change {
                    "extra" => fs::write(stage.join("zz/other.js"), "foreign")?,
                    "empty directory" => fs::create_dir(stage.join("other"))?,
                    "hard link" => {
                        fs::remove_file(&file)?;
                        fs::hard_link(&outside, &file)?;
                    }
                    "missing" => fs::remove_file(file)?,
                    "different" => fs::write(file, "changed")?,
                    _ => unreachable!(),
                }
            }
            Ok(())
        });
        assert!(altered.get() && result.is_err(), "{change}");
        assert!(!output.exists());
        assert_eq!(fs::read(&outside)?, b"trusted");
        match change {
            "extra" => assert_eq!(
                fs::read(staged(&parent).unwrap().join("zz/other.js"))?,
                b"foreign"
            ),
            "empty directory" => assert!(staged(&parent).unwrap().join("other").is_dir()),
            "hard link" => assert!(staged(&parent).unwrap().join(SCRIPT).exists()),
            "different" => assert_eq!(fs::read(staged(&parent).unwrap().join(SCRIPT))?, b"changed"),
            _ => (),
        }
    }
    Ok(())
}

#[cfg(windows)]
#[test]
fn change_between_final_folder_scan_and_rename_cannot_be_published() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let mut bundle = workspace(root)?.build(&[], &[])?;
    bundle.files.insert(SCRIPT.into(), b"trusted".to_vec());
    let output = root.join("bundle");
    let target = BundleDestination::pin(&output, false)?;
    let calls = Cell::new(0);
    let result = bundle.publish_checked(&target, || {
        if let Some(stage) = staged(root).filter(|s| s.join(SCRIPT).exists()) {
            calls.set(calls.get() + 1);
            if calls.get() == 2 {
                fs::write(stage.join(SCRIPT), "changed")?;
            }
        }
        Ok(())
    });
    assert_eq!(calls.get(), 2);
    assert!(result.is_err() && !output.exists());
    assert_eq!(fs::read(staged(root).unwrap().join(SCRIPT))?, b"changed");
    Ok(())
}

#[cfg(windows)]
#[test]
fn archive_cannot_be_replaced_during_the_final_checks() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    let bundle = workspace(root)?.build(&[], &[])?;
    let output = root.join("bundle.deifinu");
    let checked = Cell::new(false);
    bundle.publish_checked(&BundleDestination::pin(&output, true)?, || {
        if let Some(stage) = staged(root) {
            assert!(fs::write(&stage, "changed").is_err());
            assert!(fs::rename(stage, root.join("displaced")).is_err());
            checked.set(true);
        }
        Ok(())
    })?;
    assert!(checked.get());
    let mut zip = zip::ZipArchive::new(File::open(output)?)?;
    let mut manifest = vec![];
    zip.by_name("bundle.json")?.read_to_end(&mut manifest)?;
    assert_eq!(manifest, bundle.files["bundle.json"]);
    Ok(())
}

#[cfg(windows)]
#[test]
fn retry_revalidates_saved_and_staged_scripts_before_moving_the_folder() -> Result<()> {
    use std::cell::RefCell;
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_SHARE_READ, FILE_SHARE_WRITE,
    };

    for change in ["script", "saved"] {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        let saved = root.join("I/42/Saved");
        for path in [
            "general/ChromIdentification.rdf",
            "graphics/imageLibrary_127.rdf",
            "DownloadTask.xml",
        ] {
            let source = Path::new("../tests/fixtures/producer-rdf/project/IM/HMI/I/1/Saved");
            let dest = saved.join(path);
            fs::create_dir_all(dest.parent().unwrap())?;
            fs::copy(source.join(path), dest)?;
        }
        let ws = workspace(&root)?;
        let (mut bundle, _) =
            crate::rdf::Saved::open(&saved)?.pair(&ws, ws.build(&[], &[])?, true)?;
        bundle.files.insert(SCRIPT.into(), b"trusted".to_vec());
        let output = root.join("bundle");
        let target = BundleDestination::pin(&output, false)?;
        let blocker = RefCell::new(None);
        let calls = Cell::new(0);
        let result = bundle.publish_checked(&target, || {
            let Some(stage) = staged(&root).filter(|s| s.join(SCRIPT).exists()) else {
                return Ok(());
            };
            // Each attempt checks cancellation before verification and before rename.
            calls.set(calls.get() + 1);
            match calls.get() {
                1 => {
                    *blocker.borrow_mut() = Some(
                        fs::File::options()
                            .read(true)
                            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
                            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
                            .open(&stage)?,
                    );
                }
                3 => {
                    drop(blocker.take());
                    let file = if change == "script" {
                        stage.join(SCRIPT)
                    } else {
                        saved.join("graphics/imageLibrary_127.rdf")
                    };
                    fs::write(file, "changed")?;
                }
                _ => (),
            }
            Ok(())
        });
        assert_eq!(calls.get(), 3);
        assert!(result.is_err() && !output.exists(), "{change}");
        if change == "script" {
            assert_eq!(fs::read(staged(&root).unwrap().join(SCRIPT))?, b"changed");
        }
    }
    Ok(())
}
