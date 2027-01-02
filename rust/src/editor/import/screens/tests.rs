use super::*;
use crate::editor::{Project, create};
use serde_json::json;
use std::fs;
use std::path::Path;

const DEVICE: &str = "Plant/Panel";
const MAIN: &str = "Plant/Panel/Screens/Main.screen.hmi.yml";
const SOURCE: &str = "#Version: 2.0\nScreens:\n  Main:\n    ObjectType: HmiScreen\n    Width: 320\n    Height: 240\n";

fn put(root: &Path, path: &str, text: &str) -> Result<()> {
    let file = root.join(path);
    fs::create_dir_all(file.parent().unwrap())?;
    fs::write(file, text)?;
    Ok(())
}

#[test]
fn explicit_selection_keeps_unchanged_packages_and_checks_device_and_baseline() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?;
    let export = root.join("export");
    put(&export, MAIN, SOURCE)?;
    put(
        &export,
        "Other/Screens/Away.screen.hmi.yml",
        &SOURCE.replace("Main", "Away"),
    )?;
    let target = Workspace::read(&export)?;
    let path = root.join("Lab.deifinu");
    create(&path, Some(&export))?;
    let project = Project::open(&path)?;
    let originals = BTreeMap::from([(
        format!("source/{MAIN}"),
        sha256_hex(SOURCE.as_bytes()).to_uppercase(),
    )]);
    let inputs = Inputs {
        project: &project,
        current: &target,
        target: &target,
        baseline: Some(&target),
        device: DEVICE,
        originals: &originals,
    };
    let (selected, targets) = candidates(&inputs, &[])?;
    assert!(selected.is_empty());
    assert_eq!(targets.len(), 1);
    let (selected, _) = candidates(&inputs, &["Main".into()])?;
    assert_eq!(selected[0].edited, targets[0]);
    assert_eq!(selected[0].baseline.as_ref(), Some(&targets[0]));
    let error = candidates(&inputs, &["Away".into()]).unwrap_err();
    assert!(error.to_string().contains("different device"));
    let error = candidates(&inputs, &["Main".into(), MAIN.into()]).unwrap_err();
    assert!(error.to_string().contains("two packages"));
    let bad = BTreeMap::from([(format!("source/{MAIN}"), "0".repeat(64))]);
    let error = candidates(
        &Inputs {
            originals: &bad,
            ..inputs
        },
        &[],
    )
    .unwrap_err();
    assert!(error.to_string().contains("was modified"));
    put(
        &path.join("source"),
        &package_paths(MAIN)[4],
        "// untracked\n",
    )?;
    let error = candidates(&inputs, &[]).unwrap_err();
    assert!(error.to_string().contains("project manifest"));
    Ok(())
}

#[test]
fn root_draft_is_remapped_only_after_checking_its_original_package() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?;
    let export = root.join("export");
    put(&export, MAIN, SOURCE)?;
    let target = Workspace::read(&export)?;
    let path = root.join("Draft.deifinu");
    create(&path, None)?;
    let project = Project::open(&path)?;
    let plan = crate::batch::apply(
        &project,
        &json!({"operations":[
            {"op":"createScreen","name":"Panel","width":320,"height":240}
        ]}),
    )?;
    assert!(plan.success(), "{:?}", plan.diagnostics);
    let project = project.save(plan.changes)?;
    let current = Workspace::read(&path.join("source"))?;
    let inputs = Inputs {
        project: &project,
        current: &current,
        target: &target,
        baseline: None,
        device: DEVICE,
        originals: &BTreeMap::new(),
    };
    let (rows, _) = candidates(&inputs, &[])?;
    assert_eq!(rows.len(), 1);
    assert_eq!(
        rows[0].edited.source_path,
        "Plant/Panel/Screens/Panel.screen.hmi.yml"
    );
    assert!(rows[0].baseline.is_none());
    let wrong = Inputs {
        device: "Plant/panel",
        ..inputs
    };
    assert!(
        candidates(&wrong, &[])
            .unwrap_err()
            .to_string()
            .contains("exact requested")
    );
    put(
        &export,
        "Plant/Panel/Screens/More/Screens/Other.screen.hmi.yml",
        &SOURCE.replace("Main", "Other"),
    )?;
    let ambiguous = Workspace::read(&export)?;
    let error = candidates(
        &Inputs {
            target: &ambiguous,
            ..inputs
        },
        &[],
    )
    .unwrap_err();
    assert!(error.to_string().contains("ambiguous screen paths"));
    Ok(())
}

#[test]
fn stamp_hashes_exact_companion_bytes_and_rejects_mismatched_script_files() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?;
    let source = format!(
        "{SOURCE}    ScriptModules:\n      VirtualEventModule:\n        ScriptFile: Main.screen.VirtualEventModule.hmi.js\n"
    );
    put(&root, MAIN, &source)?;
    let script = "\u{feff}export function read() {}\r\n";
    put(&root, &package_paths(MAIN)[3], script)?;
    let workspace = Workspace::read(&root)?;
    let (_, _, companions) = workspace.import_packages().next().unwrap();
    let stamp = screen_stamp(&workspace, MAIN, companions)?;
    assert_eq!(stamp.files.screen, sha256_hex(source.as_bytes()));
    assert_eq!(
        stamp.files.event_module,
        Some(sha256_hex(script.as_bytes()))
    );
    assert!(stamp.files.trigger_module.is_none());
    put(
        &root,
        MAIN,
        &source.replace("Main.screen.", "Renamed.screen."),
    )?;
    let invalid = Workspace::read(&root)?;
    assert!(
        screen_stamp(&invalid, MAIN, companions)
            .unwrap_err()
            .to_string()
            .contains("declares a script file")
    );
    Ok(())
}

#[test]
fn target_diagnostics_are_scoped_to_the_selected_packages() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?;
    put(&root, MAIN, SOURCE)?;
    put(
        &root,
        "Other/Screens/Broken.screen.hmi.yml",
        "NoHeader: true\n",
    )?;
    let workspace = Workspace::read(&root)?;
    assert_eq!(target_packages(&workspace, DEVICE)?.len(), 1);
    put(&root, &package_paths(MAIN)[1], "NoHeader: true\n")?;
    let broken = Workspace::read(&root)?;
    let error = target_packages(&broken, DEVICE).unwrap_err();
    assert_eq!(
        error.to_string(),
        format!("Fix the SIMATIC SD diagnostics for '{MAIN}' before planning an import.")
    );
    Ok(())
}

#[test]
fn nested_groups_are_layer_items_but_grid_detection_visits_all_sequences_and_maps() {
    let group = json!({"ObjectType":"HmiGroup","Items":{"Child":{"ObjectType":"HmiGroup"}}});
    let screen = json!({"Other":[group, {"Other":[{"ObjectType":"HmiGridContainer"}]}]});
    assert!(responsive(&screen));
    assert!(!nested_groups(&screen));
    let screen = json!({"Layers":{"Layer_0":{"Items":{"Root":group}}}});
    assert!(nested_groups(&screen));
    assert!(!responsive(&screen));
}
