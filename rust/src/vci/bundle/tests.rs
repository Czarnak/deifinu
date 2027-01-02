use super::*;
use std::fs;
use std::path::Path;

const SCREEN: &str = "Station/Runtime/Screens/Overview.screen.hmi.yml";
const YAML: &[u8] =
    b"#Version: 2.0\nScreens:\n  Overview: { ObjectType: HmiScreen, Width: 320, Height: 240 }\n";

fn captured(root: &Path) -> Result<Workspace> {
    let export = root.join("export");
    let project = root.join("project");
    fs::create_dir_all(&export)?;
    fs::create_dir_all(&project)?;
    let mut workspace = Workspace::from_capture(
        export.canonicalize()?,
        BTreeMap::from([(SCREEN.into(), YAML.to_owned())]),
    )?;
    workspace.live_project = Some(project.canonicalize()?);
    workspace.live_device_type = Some("System:Device.PC".into());
    Ok(workspace)
}

#[test]
fn only_known_live_identifiers_enable_the_pc_runtime_profile() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut workspace = captured(dir.path())?;
    for (identifier, pc) in [
        (Some("System:Device.PC"), true),
        (Some("system:device.pc"), false),
        (Some("OrderNumber:6AV2 155-xxxxx-xxxx"), true),
        (Some("OrderNumber:6AV2 155-xxxxx-xxxx/21.0"), true),
        (Some("OrderNumber:6AV2 155-xxxxx-xxxx/21.0.1.0"), true),
        (Some("OrderNumber:6AV2 155-xxxxx-xxxx/21"), false),
        (Some("OrderNumber:6AV2 155-xxxxx-xxxx/21.0.1.0.1"), false),
        (Some("OrderNumber:6AV2 155-xxxxx-xxxx/21.-1"), false),
        (Some("OrderNumber:6AV2 155-xxxxx-xxxx/2147483648.0"), false),
        (Some("OrderNumber:6AV2 155-xxxxx-xxxx/unknown"), false),
        (Some("OrderNumber:6AV2 155-1EW02-5AA0/21.0.1.0"), false),
        (Some("OrderNumber:6AV2 128-3GB06-0AXx/21.0.1.0"), false),
        (None, false),
    ] {
        workspace.live_device_type = identifier.map(str::to_owned);
        let bundle = workspace.build(&[], &[])?;
        let manifest: Value = serde_json::from_slice(&bundle.files["bundle.json"])?;
        assert_eq!(
            manifest["source"],
            json!({"tiaVersion":"V21.1","project":null,"hmiDevice":"Runtime","deviceType":pc.then_some("PcRuntime")}),
            "{identifier:?}"
        );
    }
    Ok(())
}

#[test]
fn live_warning_precedes_source_diagnostics_and_does_not_leak_into_offline_bundles() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut workspace = captured(dir.path())?;
    workspace.diagnostics.push(Diagnostic::new(
        "source-issue",
        SCREEN,
        "Synthetic diagnostic.",
    ));
    for (compiled, code, message) in [
        (
            false,
            "live-compiled-device-unconfirmed",
            "The live bundle has no compiled graphics or lists. Choose the Saved folder for the selected HMI device to include them.",
        ),
        (
            true,
            "compiled-freshness-unverified",
            "The selected Saved compile may differ from the live export. A live read cannot verify its freshness from export file timestamps.",
        ),
    ] {
        workspace.live_compiled = compiled;
        let bundle = workspace.build(&[], &[])?;
        let report: Value = serde_json::from_slice(&bundle.files[INVENTORY])?;
        assert_eq!(
            report["diagnostics"][0],
            json!({"code":code,"path":INVENTORY,"message":message})
        );
        assert_eq!(report["diagnostics"][1]["code"], "source-issue");
        assert_eq!(bundle.check_workspace(&workspace).is_ok(), compiled);
        let screen: Value = serde_json::from_slice(&bundle.files["screens/0001.json"])?;
        assert!(!screen["diagnostics"].to_string().contains(message));
    }
    let folder = dir.path().join("export");
    fs::create_dir_all(folder.join("Station/Runtime/Screens"))?;
    fs::write(folder.join(SCREEN), YAML)?;
    let offline = Workspace::read(&folder)?.build(&[], &[])?;
    let report: Value = serde_json::from_slice(&offline.files[INVENTORY])?;
    assert_eq!(report["diagnostics"], json!([]));
    assert!(offline.check_workspace(&workspace).is_err());
    Ok(())
}

#[test]
fn project_guard_survives_build_and_blocks_nested_folder_and_zip_without_saved() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let workspace = captured(dir.path())?;
    let bundle = workspace.build(&[], &[])?;
    let inside = dir.path().join("project/new-exports");
    for zip in [false, true] {
        let destination = BundleDestination::pin(&inside.join("bundle.deifinu"), zip)?;
        let error = workspace
            .build_for_output(&[], &[], None, &destination, None)
            .err()
            .unwrap();
        assert_eq!(
            error.to_string(),
            "Choose a bundle destination outside the live TIA Portal project."
        );
        assert_eq!(
            bundle.publish_to(&destination).unwrap_err().to_string(),
            error.to_string()
        );
        assert!(!inside.try_exists()?);
    }
    let neighboring = dir.path().join("project-review/bundle.deifinu");
    bundle.publish(&neighboring, true)?;
    assert!(neighboring.is_file());
    Ok(())
}

#[cfg(any(windows, unix))]
#[test]
fn project_guard_follows_a_destination_parent_alias() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let workspace = captured(dir.path())?;
    let alias = dir.path().join("alias");
    let project = dir.path().join("project");
    #[cfg(unix)]
    std::os::unix::fs::symlink(&project, &alias)?;
    #[cfg(windows)]
    {
        let result = std::process::Command::new("pwsh")
            .args(["-NoProfile", "-NonInteractive", "-Command"])
            .arg("New-Item -ItemType Junction -Path $env:LINK -Target $env:DEST -ErrorAction Stop | Out-Null")
            .env("LINK", &alias)
            .env("DEST", &project)
            .output()?;
        assert!(result.status.success(), "{:?}", result.stderr);
    }
    let bundle = workspace.build(&[], &[])?;
    let error = bundle
        .publish(&alias.join("new/out.deifinu"), true)
        .unwrap_err();
    assert_eq!(
        error.to_string(),
        "Choose a bundle destination outside the live TIA Portal project."
    );
    assert!(!project.join("new").try_exists()?);
    Ok(())
}
