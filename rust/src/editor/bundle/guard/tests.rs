use super::*;
use crate::editor::{METADATA, error_code};
use serde_json::json;

const SCREEN: &str = "source/Panel/Screens/Bench.screen.hmi.yml";
const COMPANION: &str = "source/Panel/Screens/Bench.screen.hmi.js";
const VIEW: &str = "screens/Bench.json";

fn write(root: &Path, path: &str, data: impl AsRef<[u8]>) -> Result<()> {
    let path = root.join(path);
    fs::create_dir_all(path.parent().unwrap())?;
    fs::write(path, data)?;
    Ok(())
}

fn export(root: &Path, bundle: bool) -> Result<()> {
    for (name, data) in [(SCREEN, "Bench:\n"), (COMPANION, "// event")] {
        write(root, if bundle { name } else { &name[7..] }, data)?;
    }
    if bundle {
        write(
            root,
            VIEW,
            json!({
                "name":"Bench", "sourcePath":&SCREEN[7..], "root":{}, "diagnostics":[]
            })
            .to_string(),
        )?;
        write(root, MANIFEST, json!({
            "name":"Test", "schemaVersion":"0.2", "source":{"tiaVersion":"V21.1"},
            "contents":{"screens":[VIEW],"sources":[SCREEN,COMPANION],"scenarios":[],"faceplates":[]}
        }).to_string())?;
    }
    Ok(())
}

fn project(root: &Path) -> Result<Project> {
    export(root, true)?;
    let mut baseline = Vec::new();
    for path in [SCREEN, COMPANION] {
        let bytes = fs::read(root.join(path))?;
        write(root, &format!("{BASELINE}{path}"), &bytes)?;
        baseline.push(json!({"path":path,"hash":paths::hash(&bytes).to_lowercase()}));
    }
    write(
        root,
        METADATA,
        json!({"version":1,"baseline":baseline}).to_string(),
    )?;
    Project::capture(root)
}

fn drift<T>(result: Result<T>) {
    let error = result.err().expect("expected intake to reject drift");
    assert_eq!(error_code(&error), "project_changed");
    assert_eq!(
        error.to_string(),
        "The project changed during intake. Start creation again."
    );
}

#[test]
#[cfg(windows)]
fn a_blocked_publish_must_check_the_stage_again_before_retrying() -> Result<()> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_SHARE_READ, FILE_SHARE_WRITE,
    };

    let temp = tempfile::tempdir()?;
    let root = temp.path().join("stage");
    let target = temp.path().join("project");
    let source = project(&root)?;
    let guard = Guard::capture(&source, None)?;
    let mut blocker = Some(
        fs::File::options()
            .read(true)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .open(&root)?,
    );
    let mut attempts = 0;
    let result = crate::vci::move_directory_checked(&root, &target, || {
        attempts += 1;
        if attempts == 2 {
            drop(blocker.take());
            write(&root, HISTORY, "external change")?;
        }
        guard.verify(&Changes::new())
    });
    drift(result);
    assert_eq!(attempts, 2);
    assert!(!target.exists());
    assert_eq!(fs::read_to_string(root.join(HISTORY))?, "external change");
    Ok(())
}

#[test]
fn check_stage_rejects_changes_to_every_file_and_injected_strays() -> Result<()> {
    for path in [
        SCREEN,
        COMPANION,
        VIEW,
        MANIFEST,
        METADATA,
        ".editor/history.json",
        ".editor/transaction/plan.json",
        "extra.txt",
        ".editor/write.lock",
        &format!("{BASELINE}{SCREEN}"),
    ] {
        let root = tempfile::tempdir()?;
        let original = project(root.path())?;
        let guard = Guard::capture(&original, None)?;
        guard.verify(&Changes::new())?;
        write(root.path(), path, "replaced")?;
        drift(guard.verify(&Changes::new()));
        drift(Guard::capture(&original, None));
    }
    Ok(())
}

#[test]
fn empty_transaction_folders_and_linked_directories_are_not_allowed_in_staging() -> Result<()> {
    let root = tempfile::tempdir()?;
    let original = project(root.path())?;
    let guard = Guard::capture(&original, None)?;
    for path in [".editor/transaction", ".editor/write.lock"] {
        fs::create_dir(root.path().join(path))?;
        drift(guard.verify(&Changes::new()));
        fs::remove_dir(root.path().join(path))?;
    }
    let outside = tempfile::tempdir()?;
    let link = root.path().join("linked");
    #[cfg(unix)]
    std::os::unix::fs::symlink(outside.path(), &link)?;
    #[cfg(windows)]
    assert!(std::process::Command::new("pwsh")
        .args(["-NoProfile", "-NonInteractive", "-Command"])
        .arg("New-Item -ItemType Junction -Path $env:LINK -Target $env:DEST -ErrorAction Stop | Out-Null")
        .env("LINK", &link)
        .env("DEST", outside.path())
        .output()?.status.success());
    drift(guard.verify(&Changes::new()));
    Ok(())
}

#[test]
fn adjusted_bundle_checks_unlisted_companions_before_projecting() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let source = dir.path().join("export");
    let screen = "Station/Panel/Screens/Bench.screen.hmi.yml";
    write(
        &source,
        screen,
        "#Version: 2.0
Screens:
  Bench:
    ObjectType: HmiScreen
    Width: 900
    Height: 600
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Button:
            ObjectType: HmiButton
            Left: 2000
            Top: 10
            Width: 300
            Height: 480
",
    )?;
    let retained = dir.path().join("retained.deifinu");
    crate::vci::Workspace::read(&source)?
        .build(&[], &[])?
        .publish(&retained, false)?;
    let extra = retained
        .join("source")
        .join(screen.replace(".screen.hmi.yml", ".screen.VirtualTriggerModule.hmi.js"));
    fs::File::create_new(&extra)?.set_len(MAX_FILE as u64 + 1)?;
    let destination = dir.path().join("adjusted.deifinu");
    let error = super::super::create_report(&destination, Some(&retained)).unwrap_err();
    assert_eq!(
        error.to_string(),
        "SIMATIC SD source exceeds the 32 MiB file or 64 MiB workspace limit."
    );
    assert!(!destination.exists());
    assert_eq!(fs::metadata(extra)?.len(), MAX_FILE as u64 + 1);
    Ok(())
}

#[test]
fn workspace_budget_charges_adjusted_source_bytes_in_place_of_the_original() -> Result<()> {
    let stage = tempfile::tempdir()?;
    project(stage.path())?;
    // Both files are under the individual limit. Only the replacement pushes
    // the total above 64 MiB. Keep padding in JavaScript to avoid YAML parsing.
    for (name, bytes) in [("A.hmi.js", MAX_FILE), ("B.hmi.js", MAX_FILE - 128)] {
        fs::File::create_new(stage.path().join("source").join(name))?.set_len(bytes as u64)?;
    }
    let original = Project::capture(stage.path())?;
    let changes = Changes::from([(SCREEN.into(), Some(vec![b' '; 256]))]);
    let error = validate_workspace(&original, &changes).unwrap_err();
    assert_eq!(
        error.to_string(),
        "SIMATIC SD source exceeds the 32 MiB file or 64 MiB workspace limit."
    );
    Ok(())
}

#[test]
fn editable_bundle_cannot_be_used_as_an_intake_source() -> Result<()> {
    let root = tempfile::tempdir()?;
    project(root.path())?;
    assert_eq!(
        Input::capture(root.path()).err().unwrap().to_string(),
        "Open the existing editable project with project inspect."
    );
    Ok(())
}

#[test]
fn a_fresh_snapshot_cannot_legitimize_a_modified_source_or_baseline() -> Result<()> {
    for path in [SCREEN, &format!("{BASELINE}{SCREEN}")] {
        let root = tempfile::tempdir()?;
        project(root.path())?;
        write(root.path(), path, "replaced")?;
        drift(Guard::capture(&Project::capture(root.path())?, None));
    }
    Ok(())
}

#[test]
fn accepts_only_expected_adjustment_bytes_and_a_write_lock() -> Result<()> {
    let root = tempfile::tempdir()?;
    let original = project(root.path())?;
    let guard = Guard::capture(&original, None)?;
    let mut changes = Changes::new();
    for path in [SCREEN, VIEW] {
        let mut bytes = fs::read(root.path().join(path))?;
        bytes.push(b'\n');
        write(root.path(), path, &bytes)?;
        changes.insert(path.to_owned(), Some(bytes));
    }
    drift(guard.verify(&changes));
    write(root.path(), ".editor/write.lock", [])?;
    guard.verify(&changes)?;
    write(root.path(), SCREEN, "external")?;
    drift(guard.verify(&changes));
    Ok(())
}

#[test]
fn compares_input_paths_and_bytes_with_the_original_snapshot() -> Result<()> {
    for (bundle, path) in [
        (false, "Panel/Screens/Desk.screen.hmi.yml"),
        (
            false,
            "Panel/Screens/Bench.screen.VirtualTriggerModule.hmi.js",
        ),
        (false, &COMPANION[7..]),
        (false, MANIFEST),
        (true, "scenarios/extra.json"),
        (true, ".editor/project.json"),
        (true, VIEW),
        (true, SCREEN),
    ] {
        let source = tempfile::tempdir()?;
        let stage = tempfile::tempdir()?;
        export(source.path(), bundle)?;
        let input = Input::capture(source.path())?;
        let original = project(stage.path())?;
        let guard = Guard::capture(&original, Some(input))?;
        write(source.path(), "notes.txt", "not a source")?;
        guard.verify(&Changes::new())?;
        write(source.path(), path, "independent edit")?;
        drift(guard.verify(&Changes::new()));
        assert_eq!(fs::read(source.path().join(path))?, b"independent edit");
    }
    Ok(())
}

#[test]
fn only_bounded_utf8_screen_replacements_with_the_same_preamble_are_accepted() -> Result<()> {
    validate_replacement(SCREEN, b"before", b"after")?;
    validate_replacement(SCREEN, b"\xef\xbb\xbfbefore", b"\xef\xbb\xbfafter")?;
    for (original, replacement) in [
        (&b"\xef\xbb\xbfbefore"[..], &b"after"[..]),
        (b"before", b"\xef\xbb\xbfafter"),
        (b"before", b"\xff\xfea\0"),
        (b"\x80before", b"after"),
    ] {
        assert!(validate_replacement(SCREEN, original, replacement).is_err());
    }
    let error = validate_replacement(SCREEN, b"", &vec![0; MAX_FILE + 1]).unwrap_err();
    assert_eq!(error_code(&error), "editor_file_too_large");
    Ok(())
}
