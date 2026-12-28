use super::*;

const FILE: &str = "Plant/Display/Screens/Main.screen.hmi.yml";
const DEVICE: &str = "Plant/Display";
const SCREEN: &str = "#Version: 2.0\nScreens:\n  Main:\n    ObjectType: HmiScreen\n    Width: 640\n    Height: 360\n";

fn put(root: &Path, file: &str, text: &str) -> Result<()> {
    let path = root.join(file);
    fs::create_dir_all(path.parent().unwrap())?;
    fs::write(path, text)?;
    Ok(())
}

fn setup() -> Result<(tempfile::TempDir, Project, Workspace)> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().canonicalize()?;
    let target = root.join("export");
    put(&target, FILE, SCREEN)?;
    let project = root.join("Lab.deifinu");
    create(&project, Some(&target))?;
    let workspace = Workspace::read(&target)?;
    let original = Project::open(&project)?;
    assert!(Handoff::review(&original, &workspace, DEVICE).is_err());
    let saved = original.save(Changes::from([(
        format!("source/{FILE}"),
        Some(SCREEN.replace("640", "800").into_bytes()),
    )]))?;
    Ok((dir, saved, workspace))
}

#[test]
fn export_requires_target_confirmation_and_keeps_both_inputs_untouched() -> Result<()> {
    let (dir, project, ws) = setup()?;
    let output = dir.path().canonicalize()?.join("manual");
    let mut review = Handoff::review(&project, &ws, DEVICE)?;
    let yes = BTreeSet::from([0]);
    assert_eq!(review.plan()["items"][0]["action"], "replace");
    assert_eq!(review.review_text(0, FILE, true).as_deref(), Some(SCREEN));
    assert!(review.publish(&project, &output, false, &yes).is_err());
    assert!(
        review
            .publish(&project, &output, true, &BTreeSet::new())
            .is_err()
    );
    assert!(
        review
            .publish(&project, &output, true, &BTreeSet::from([1]))
            .is_err()
    );
    assert!(
        review
            .publish(&project, &project.root().join("inside"), true, &yes)
            .is_err()
    );
    assert!(
        review
            .publish(&project, &ws.readiness_root().join("inside"), true, &yes)
            .is_err()
    );
    assert!(!output.exists());
    review.publish(&project, &output, true, &yes)?;
    assert_eq!(
        fs::read_to_string(output.join("backup").join(FILE))?,
        SCREEN
    );
    let edited = SCREEN.replace("640", "800");
    assert_eq!(
        fs::read_to_string(output.join("approved").join(FILE))?,
        edited
    );
    assert_eq!(hash(&fs::read(output.join("plan.json"))?), review.digest());
    assert!(output.join("instructions.txt").is_file());
    assert!(fs::read_dir(output.join("workspace"))?.next().is_none());
    assert!(
        review
            .publish(
                &project,
                &dir.path().canonicalize()?.join("again"),
                true,
                &yes
            )
            .is_err()
    );
    assert_eq!(
        Project::open(project.root())?.revision(),
        project.revision()
    );
    assert_eq!(fs::read_to_string(ws.readiness_root().join(FILE))?, SCREEN);
    assert!(review.compare_export(ws.readiness_root()).is_err());
    let fresh = dir.path().canonicalize()?.join("readback");
    put(&fresh, FILE, SCREEN)?;
    assert!(!review.compare_export(&fresh)?.is_empty());
    put(&fresh, FILE, &edited)?;
    assert!(review.compare_export(&fresh)?.is_empty());
    put(&output.join("approved"), FILE, "changed")?;
    assert!(review.compare_export(&fresh).is_err());
    Ok(())
}

#[test]
fn stale_and_ambiguous_decisions_never_publish() -> Result<()> {
    let (dir, project, ws) = setup()?;
    let output = dir.path().canonicalize()?.join("manual");
    let mut review = Handoff::review(&project, &ws, DEVICE)?;
    let yes = BTreeSet::from([0]);
    fs::create_dir(&output)?;
    assert!(review.publish(&project, &output, true, &yes).is_err());
    assert!(fs::read_dir(&output)?.next().is_none());
    let new = dir.path().canonicalize()?.join("new");
    put(ws.readiness_root(), FILE, &SCREEN.replace("640", "900"))?;
    assert!(review.publish(&project, &new, true, &yes).is_err());
    assert!(Handoff::review(&project, &Workspace::read(ws.readiness_root())?, DEVICE).is_err());
    put(ws.readiness_root(), FILE, SCREEN)?;
    put(project.root(), &format!("source/{FILE}"), "changed")?;
    assert!(review.publish(&project, &new, true, &yes).is_err());
    assert!(!new.exists());
    Ok(())
}

#[test]
fn a_worker_capture_cannot_be_used_as_a_handoff_directory() -> Result<()> {
    let (_dir, project, ws) = setup()?;
    let memory = Workspace::from_capture(
        ws.readiness_root().to_owned(),
        BTreeMap::from([(FILE.into(), SCREEN.as_bytes().to_vec())]),
    )?;
    assert!(!memory.from_folder());
    assert!(Handoff::review(&project, &memory, DEVICE).is_err());
    Ok(())
}

#[test]
fn a_new_screen_is_scoped_to_the_chosen_device() -> Result<()> {
    let (dir, _project, ws) = setup()?;
    let root = dir.path().canonicalize()?.join("New.deifinu");
    create(&root, None)?;
    let empty = Project::open(&root)?;
    let plan = crate::batch::apply(
        &empty,
        &json!({"operations":[{"op":"createScreen","name":"Settings","width":800,"height":480}]}),
    )?;
    let project = empty.save(plan.changes)?;
    let mut review = Handoff::review(&project, &ws, DEVICE)?;
    let output = dir.path().canonicalize()?.join("new");
    review.publish(&project, &output, true, &BTreeSet::new())?;
    assert!(
        output
            .join("approved/Plant/Display/Screens/Settings.screen.hmi.yml")
            .is_file()
    );
    assert!(!output.join("backup").exists());
    Ok(())
}

#[test]
fn readback_rejects_an_extra_companion_and_a_changed_backup() -> Result<()> {
    let (dir, project, ws) = setup()?;
    let out = dir.path().canonicalize()?.join("approved-export");
    let mut review = Handoff::review(&project, &ws, DEVICE)?;
    review.publish(&project, &out, true, &BTreeSet::from([0]))?;
    let fresh = dir.path().canonicalize()?.join("readback");
    put(&fresh, FILE, &SCREEN.replace("640", "800"))?;
    put(&out.join("backup"), FILE, "changed")?;
    assert!(review.compare_export(&fresh).is_err());
    put(&out.join("backup"), FILE, SCREEN)?;
    put(
        &out.join("approved"),
        "Plant/Display/Screens/Main.screen.VirtualEventModule.hmi.js",
        "",
    )?;
    assert!(review.compare_export(&fresh).is_err());
    Ok(())
}
