use super::*;
use std::cell::Cell;
use std::io::Write;

fn project(root: &Path) -> Result<PathBuf> {
    let dir = root.join("Plant");
    fs::create_dir(&dir)?;
    let project = dir.join("Plant.ap21_1");
    fs::write(&project, b"project")?;
    Ok(project)
}

fn files() -> BTreeMap<String, Vec<u8>> {
    BTreeMap::from([
        (
            "Station/Panel/Screens/Main.screen.hmi.yml".into(),
            b"\xef\xbb\xbfraw\r\n".to_vec(),
        ),
        (
            "Station/Panel/Screens/Main.screen.hmi.js".into(),
            vec![0, 255, 0],
        ),
        ("Station/Panel/HMI tags/Test.hmi.yml".into(), Vec::new()),
    ])
}

fn no_stages(parent: &Path) -> Result<()> {
    for entry in fs::read_dir(parent)? {
        assert!(
            !entry?
                .file_name()
                .to_string_lossy()
                .starts_with(".deifinu-live-")
        );
    }
    Ok(())
}

#[test]
fn publishes_exact_bytes_into_new_or_empty_destinations() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let project = project(root)?;
    for existing in [false, true] {
        let path = root.join("Plant-reports").join(format!("{existing}/keep"));
        if existing {
            fs::create_dir_all(&path)?;
        }
        let parent = path.parent().unwrap();
        let destination = Destination::pin(&path.join(""), &project, root, true)?;
        assert!(fs::rename(parent, root.join("moved")).is_err());
        assert_eq!(destination.publish(&files())?, path);
        for (name, bytes) in files() {
            assert_eq!(fs::read(path.join(name))?, bytes);
        }
        no_stages(parent)?;
    }
    Ok(())
}

#[test]
fn rejects_reserved_and_project_descendants_before_creating_parents() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let project = project(root)?;
    let path = root.join("Plant/unused/../output/keep");
    let error = Destination::pin(&path, &project, root, true).err().unwrap();
    assert_eq!(
        error.to_string(),
        "Choose a live export folder outside the attached project."
    );
    assert!(!root.join("Plant/output").exists());
    assert!(!root.join("Plant/unused").exists());

    let scratch = root.join("workspaces/test/payload/workspace");
    assert!(Destination::pin(&scratch, &project, root, true).is_err());
    assert!(!root.join("workspaces").exists());
    Destination::pin(&scratch, &project, root, false)?.publish(&files())?;
    assert!(scratch.join("Station").is_dir());
    Ok(())
}

#[test]
fn refuses_files_nonempty_folders_and_competing_entries() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let project = project(root)?;
    let file = root.join("export");
    fs::hard_link(&project, &file)?;
    let error = Destination::pin(&file, &project, root, true).err().unwrap();
    assert!(error.to_string().ends_with("is already a file."));
    assert_eq!(fs::read(&project)?, b"project");
    for existing in [false, true] {
        let path = root.join(format!("keep-{existing}"));
        if existing {
            fs::create_dir(&path)?;
        }
        let destination = Destination::pin(&path, &project, root, true)?;
        if !existing {
            fs::create_dir(&path)?;
        }
        fs::write(path.join("user.txt"), b"user")?;
        assert!(destination.publish(&files()).is_err());
        assert_eq!(fs::read(path.join("user.txt"))?, b"user");
        assert!(!path.join("Station").exists());
        let error = Destination::pin(&path, &project, root, true).err().unwrap();
        assert!(
            error
                .to_string()
                .ends_with("must be an ordinary, empty folder.")
        );
        no_stages(root)?;
    }
    Ok(())
}

#[test]
fn cancellation_and_invalid_names_leave_original_empty_and_remove_staged_files() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let project = project(root)?;
    let path = root.join("keep");
    fs::create_dir(&path)?;
    let destination = Destination::pin(&path, &project, root, true)?;
    let calls = Cell::new(0);
    let error = destination
        .publish_with(&files(), || {
            calls.set(calls.get() + 1);
            calls.get() == 4
        })
        .unwrap_err();
    assert_eq!(
        error.downcast_ref::<io::Error>().unwrap().kind(),
        io::ErrorKind::Interrupted
    );
    assert!(fs::read_dir(&path)?.next().is_none());
    no_stages(root)?;

    for name in ["z/../../escape", "z/file:stream", "z/NUL", "z/unsafe."] {
        let mut malformed = files();
        malformed.insert(name.into(), b"bad".to_vec());
        assert!(
            Destination::pin(&path, &project, root, true)?
                .publish(&malformed)
                .is_err()
        );
        assert!(fs::read_dir(&path)?.next().is_none());
        no_stages(root)?;
    }
    assert!(!root.join("escape").exists());
    Ok(())
}

#[test]
fn cancellation_after_rename_rolls_back_the_new_or_empty_folder() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let project = project(root)?;
    for existing in [false, true] {
        let path = root.join(format!("keep-{existing}"));
        if existing {
            fs::create_dir(&path)?;
        }
        let destination = Destination::pin(&path, &project, root, true)?;
        let error = destination
            .publish_with(&files(), || path.join("Station").exists())
            .unwrap_err();
        assert_eq!(
            error.downcast_ref::<io::Error>().unwrap().kind(),
            io::ErrorKind::Interrupted
        );
        assert_eq!(path.exists(), existing);
        if existing {
            assert!(fs::read_dir(path)?.next().is_none());
        }
        no_stages(root)?;
    }
    Ok(())
}

#[test]
fn rollback_preserves_in_place_edits_with_the_complete_export_and_reports_where() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let project = project(root)?;
    let path = root.join("keep");
    fs::create_dir(&path)?;
    let destination = Destination::pin(&path, &project, root, true)?;
    let mut files = files();
    let mut stage = Stage::create(root)?;
    let staging = stage.path.clone();
    let script = "Station/Panel/Screens/Main.screen.hmi.js";
    stage.write(&files, &|| false)?;
    let edited = Cell::new(false);
    let error = destination
        .commit(&mut stage, &|| {
            if path.join(script).exists() && !edited.replace(true) {
                // Same file ID and length, different contents during the rename gap.
                File::options()
                    .write(true)
                    .open(path.join(script))
                    .unwrap()
                    .write_all(b"new")
                    .unwrap();
            }
            false
        })
        .unwrap_err();
    drop(stage);
    assert!(edited.get());
    assert!(fs::read_dir(path)?.next().is_none());
    assert!(error.to_string().contains(&staging.display().to_string()));
    files.insert(script.into(), b"new".to_vec());
    for (name, bytes) in files {
        assert_eq!(fs::read(staging.join(name))?, bytes);
    }
    Ok(())
}

#[test]
fn failed_rollback_leaves_the_entire_installed_tree_intact() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let project = project(root)?;
    let path = root.join("keep");
    fs::create_dir(&path)?;
    let destination = Destination::pin(&path, &project, root, true)?;
    let files = files();
    let mut stage = Stage::create(root)?;
    let staging = stage.path.clone();
    stage.write(&files, &|| false)?;
    let error = destination
        .commit(&mut stage, &|| {
            if path.join("Station").exists() {
                fs::create_dir(&staging).unwrap();
                fs::write(staging.join("user.txt"), b"user").unwrap();
                return true;
            }
            false
        })
        .unwrap_err();
    drop(stage);
    assert!(error.to_string().contains(&path.display().to_string()));
    assert!(
        error
            .to_string()
            .contains("original live export directory remains")
    );
    assert_eq!(fs::read(staging.join("user.txt"))?, b"user");
    for (name, bytes) in files {
        assert_eq!(fs::read(path.join(name))?, bytes);
    }
    Ok(())
}

#[test]
fn a_competing_directory_during_the_swap_preserves_both_directories() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let project = project(root)?;
    let path = root.join("keep");
    fs::create_dir(&path)?;
    let destination = Destination::pin(&path, &project, root, true)?;
    let error = destination
        .publish_with(&files(), || {
            if !path.exists() {
                fs::create_dir(&path).unwrap();
                fs::write(path.join("user.txt"), b"user").unwrap();
            }
            false
        })
        .unwrap_err();
    assert_eq!(fs::read(path.join("user.txt"))?, b"user");
    let parked = fs::read_dir(root)?
        .filter_map(|entry| {
            let path = entry.ok()?.path();
            path.file_name()?
                .to_str()?
                .starts_with(".deifinu-live-")
                .then_some(path)
        })
        .collect::<Vec<_>>();
    assert_eq!(parked.len(), 1);
    assert!(fs::read_dir(&parked[0])?.next().is_none());
    assert!(error.to_string().contains(&parked[0].display().to_string()));
    Ok(())
}

#[test]
fn unexpected_staged_entries_are_neither_published_nor_deleted() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let project = project(root)?;
    let path = root.join("keep");
    fs::create_dir(&path)?;
    let destination = Destination::pin(&path, &project, root, true)?;
    let files = files();
    let mut stage = Stage::create(root)?;
    let extra = stage.path.join("user.txt");
    fs::write(&extra, b"external")?;
    stage.write(&files, &|| false)?;
    assert!(destination.commit(&mut stage, &|| false).is_err());
    drop(stage);
    assert!(fs::read_dir(path)?.next().is_none());
    assert_eq!(fs::read(extra)?, b"external");
    Ok(())
}

#[test]
fn a_link_to_the_project_cannot_redirect_publication() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let project = project(root)?;
    let alias = root.join("other");
    match std::os::windows::fs::symlink_dir(project.parent().unwrap(), &alias) {
        Err(err) if err.raw_os_error() == Some(1314) => return Ok(()),
        result => result?,
    }
    let error = Destination::pin(&alias.join("output/keep"), &project, root, true)
        .err()
        .unwrap();
    assert_eq!(
        error.to_string(),
        "Choose a live export folder outside the attached project."
    );
    assert!(!root.join("Plant/output").exists());
    assert!(Destination::pin(&alias, &project, root, true).is_err());
    Ok(())
}
