use super::*;
use crate::vci::{Workspace, live::Capture};

const STATION: &str = "Demo";
const SOFTWARE: &str = "Panel";
const FOLDER: &str = "Demo/Panel/Screens";
const SCREEN: &str = "Demo/Panel/Screens/Overview.screen.hmi.yml";

fn candidate(root: &Path, id: u32) -> Result<PathBuf> {
    let fixture = Path::new("../tests/fixtures/producer-rdf/project/IM/HMI/I/1/Saved");
    let saved = root.join(format!("IM/HMI/I/{id}/Saved"));
    fs::create_dir_all(saved.join("general"))?;
    for path in [IDENTIFICATION, MANIFEST] {
        fs::copy(fixture.join(path), saved.join(path))?;
    }
    Ok(saved)
}

fn project(root: &Path) -> Result<(PathBuf, PathBuf)> {
    let project = root.join("project/Fixture.ap21_1");
    let saved = candidate(project.parent().unwrap(), 1)?;
    fs::write(&project, b"synthetic project")?;
    Ok((project, saved))
}

fn export(root: &Path, project: &Path, name: &str, compiled: bool) -> Result<Workspace> {
    fs::create_dir_all(root.join(FOLDER))?;
    let path = format!("{FOLDER}/{name}.screen.hmi.yml");
    let bytes = format!(
        "#Version: 2.0\nScreens:\n  {name}:\n    ObjectType: HmiScreen\n    Width: 480\n    Height: 120\n"
    ).into_bytes();
    fs::write(root.join(&path), &bytes)?;
    let mut capture = Capture::default();
    capture.accept(
        BTreeMap::from([(path.clone(), bytes)]),
        "Demo/Panel",
        &[name.into()],
        &[(name.into(), path)],
    )?;
    capture.finish(root, project, None, compiled)
}

#[test]
fn pinning_fingerprints_before_decoding_and_refuses_changed_saved_or_project() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (project, saved) = project(temp.path())?;
    let workspace = export(&temp.path().join("export"), &project, "Overview", true)?;
    let pin = PinnedInput::capture(&saved)?;
    fs::write(&project, b"edited project")?;
    assert!(pin.verify().is_err());
    assert!(pin.bind(&project, STATION, SOFTWARE, &workspace).is_err());
    let pin = PinnedInput::capture(&saved)?;
    fs::write(saved.join(IDENTIFICATION), b"malformed catalogue")?;
    assert!(pin.verify().is_err());
    let malformed = PinnedInput::capture(&saved)?;
    malformed.verify()?;
    assert!(
        malformed
            .bind(&project, STATION, SOFTWARE, &workspace)
            .is_err()
    );
    Ok(())
}

#[test]
fn only_the_explicit_saved_folder_can_match_the_live_device() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (project, saved) = project(temp.path())?;
    let workspace = export(&temp.path().join("export"), &project, "Overview", true)?;
    let other = candidate(&temp.path().join("other"), 1)?;
    for path in [
        project.as_path(),
        project.parent().unwrap(),
        other.as_path(),
    ] {
        let pin = PinnedInput::capture(path)?;
        assert!(pin.live_path(&project).is_err());
        assert!(pin.bind(&project, STATION, SOFTWARE, &workspace).is_err());
    }
    let pin = PinnedInput::capture(&saved)?;
    assert_eq!(pin.live_path(&project)?, saved);
    assert!(pin.bind(&project, "Other", SOFTWARE, &workspace).is_err());
    assert!(pin.bind(&project, STATION, "Other", &workspace).is_err());
    let unrelated = export(
        &temp.path().join("different"),
        &project,
        "NotInCatalog",
        true,
    )?;
    assert!(pin.bind(&project, STATION, SOFTWARE, &unrelated).is_err());
    let screen_only = export(&temp.path().join("vci-only"), &project, "Overview", false)?;
    assert!(pin.bind(&project, STATION, SOFTWARE, &screen_only).is_err());
    Ok(())
}

#[test]
fn duplicate_or_unidentified_sibling_invalidates_a_live_pair() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (project, saved) = project(temp.path())?;
    let workspace = export(&temp.path().join("export"), &project, "Overview", true)?;
    let pin = PinnedInput::capture(&saved)?;
    let bound = pin.bind(&project, STATION, SOFTWARE, &workspace)?;
    let sibling = candidate(project.parent().unwrap(), 2)?;
    assert!(
        bound
            .pair_live(&workspace, workspace.build(&[], &[])?)
            .is_err()
    );
    assert!(pin.bind(&project, STATION, SOFTWARE, &workspace).is_err());
    fs::remove_file(sibling.join(MANIFEST))?;
    assert!(pin.bind(&project, STATION, SOFTWARE, &workspace).is_err());
    fs::write(
        sibling.join(MANIFEST),
        r#"<DownloadTask><ProjectInfo ESDeviceName="Other"/></DownloadTask>"#,
    )?;
    pin.bind(&project, STATION, SOFTWARE, &workspace)?;
    Ok(())
}

#[test]
fn live_pair_preserves_verified_identity_and_rechecks_retained_sources_at_publish() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let (project, saved) = project(temp.path())?;
    let retained = temp.path().join("export");
    let workspace = export(&retained, &project, "Overview", true)?;
    let bound = PinnedInput::capture(&saved)?.bind(&project, STATION, SOFTWARE, &workspace)?;
    let other = export(&temp.path().join("other"), &project, "Overview", true)?;
    assert!(bound.pair_live(&other, other.build(&[], &[])?).is_err());
    let offline = Saved::open_compiled(&saved)?;
    assert!(
        offline
            .pair_live(&workspace, workspace.build(&[], &[])?)
            .is_err()
    );
    let (bundle, graphics) = bound.pair_live(&workspace, workspace.build(&[], &[])?)?;
    assert_eq!(graphics["identity"], "verified");
    assert_eq!(graphics["freshness"], "unverified");
    fs::write(retained.join(SCREEN), b"edited after export")?;
    let destination = temp.path().join("output");
    assert!(bundle.publish(&destination, false).is_err());
    assert!(!destination.try_exists()?);
    Ok(())
}
