use super::*;

const TABLE: &str = "source/Station/Panel/HMI tags/Test.hmi.yml";
const METADATA: &str = "source/Station/Panel/Scripts/Probe.hmi.yml";
const MODULE: &str = "source/Station/Panel/Scripts/Probe.hmi.js";
const EVENT: &str = "source/Station/Panel/Screens/Home.screen.VirtualEventModule.hmi.js";
const YAML: &[u8] = b"#Version: 2.0\nScriptModules:\n  Probe:\n    ObjectType: HmiScriptModule\n    ScriptFile: Probe.hmi.js\n";

fn write(root: &Path, path: &str, data: &[u8]) -> Result<()> {
    let target = root.join(path);
    fs::create_dir_all(target.parent().unwrap())?;
    fs::write(target, data)?;
    Ok(())
}

fn fixture(root: &Path, resources: &[&str], baseline: &[(&str, &[u8])]) -> Result<Project> {
    let manifest = json!({
        "schemaVersion":"0.2", "name":"Test", "source":{"tiaVersion":"V21.1"},
        "contents":{"sources":[], "resources":resources, "screens":[], "faceplates":[], "scenarios":[]}
    });
    write(root, "bundle.json", &serde_json::to_vec(&manifest)?)?;
    let mut entries = Vec::new();
    for (path, data) in baseline {
        write(root, &format!(".editor/baseline/{path}"), data)?;
        entries.push(json!({"path":path,"hash":crate::hash::sha256_hex(data)}));
    }
    let state = json!({"version":1,"baseline":entries});
    write(root, ".editor/project.json", &serde_json::to_vec(&state)?)?;
    Project::open(root)
}

fn create_module() -> Value {
    json!({"op":"createGlobalScript","directory":"source/Station/Panel/Scripts","name":"Probe",
        "source":"export function sample() { return 1; }"})
}

#[test]
fn script_changes_precede_tags_and_only_selected_inputs_are_decoded() -> Result<()> {
    let dir = tempfile::tempdir()?;
    write(
        dir.path(),
        "source/Station/Panel/Scripts/Unlisted.hmi.js",
        &[255],
    )?;
    write(dir.path(), "source/Station/Panel/Excluded.xml", &[255])?;
    let project = fixture(dir.path(), &["source/Station/Panel/Excluded.xml"], &[])?;
    let mut manifest = project.manifest().clone();
    let mut plan = Plan::default();
    let create = json!({"op":"createTagTable","path":TABLE});
    edit_content(
        &project,
        &[&create, &create_module()],
        &mut manifest,
        &mut plan,
        None,
    )?;
    assert!(plan.success(), "{:?}", plan.diagnostics);
    assert_eq!(plan.paths(), [METADATA, MODULE, TABLE]);
    assert_eq!(plan.guards, [".editor/project.json", "bundle.json"]);
    assert_eq!(
        manifest["contents"]["resources"],
        json!(["source/Station/Panel/Excluded.xml", METADATA, MODULE, TABLE])
    );
    Ok(())
}

#[test]
fn tag_edit_ignores_scripts_and_script_edit_ignores_unrelated_tag_baselines() -> Result<()> {
    let dir = tempfile::tempdir()?;
    write(dir.path(), MODULE, &[255])?;
    let project = fixture(dir.path(), &[MODULE], &[])?;
    let tags = json!({"op":"createTagTable","path":TABLE});
    let mut plan = Plan::default();
    edit_content(
        &project,
        &[&tags],
        &mut project.manifest().clone(),
        &mut plan,
        None,
    )?;
    assert_eq!(plan.paths(), [TABLE]);
    let other = tempfile::tempdir()?;
    write(other.path(), TABLE, &[255])?;
    let project = fixture(other.path(), &[TABLE], &[(TABLE, &[255])])?;
    let mut plan = Plan::default();
    edit_content(
        &project,
        &[&create_module()],
        &mut project.manifest().clone(),
        &mut plan,
        None,
    )?;
    assert_eq!(plan.paths(), [METADATA, MODULE]);
    Ok(())
}

#[test]
fn unlisted_destinations_cannot_be_overwritten_or_imported_as_owned_sources() -> Result<()> {
    let dir = tempfile::tempdir()?;
    write(dir.path(), MODULE, b"unrelated")?;
    let project = fixture(dir.path(), &[], &[])?;
    let result = edit_content(
        &project,
        &[&create_module()],
        &mut project.manifest().clone(),
        &mut Plan::default(),
        None,
    );
    assert_eq!(
        result.unwrap_err().to_string(),
        format!("The project content destination '{MODULE}' is unavailable.")
    );
    assert_eq!(fs::read(dir.path().join(MODULE))?, b"unrelated");
    Ok(())
}

#[test]
fn retained_modules_preserve_the_bom_and_captured_packages_are_protected() -> Result<()> {
    let dir = tempfile::tempdir()?;
    write(dir.path(), METADATA, YAML)?;
    write(
        dir.path(),
        MODULE,
        b"\xef\xbb\xbfexport function sample() {}",
    )?;
    let project = fixture(dir.path(), &[METADATA, MODULE], &[(METADATA, YAML)])?;
    let mut plan = Plan::default();
    let update =
        json!({"op":"setGlobalScript","path":METADATA,"source":"export function changed() {}"});
    edit_content(
        &project,
        &[&update],
        &mut project.manifest().clone(),
        &mut plan,
        None,
    )?;
    assert!(plan.changes[MODULE].as_ref().unwrap().starts_with(BOM));
    assert_eq!(
        plan.guards,
        [METADATA, ".editor/project.json", "bundle.json"]
    );
    let mut plan = Plan::default();
    let remove = json!({"op":"deleteGlobalScript","path":METADATA});
    edit_content(
        &project,
        &[&remove],
        &mut project.manifest().clone(),
        &mut plan,
        None,
    )?;
    assert_eq!(plan.diagnostics[0]["code"], "protected_global_script");
    assert!(plan.changes.is_empty());
    Ok(())
}

#[test]
fn module_rename_rewrites_a_newly_staged_event_in_place() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let project = fixture(dir.path(), &[], &[])?;
    let mut plan = Plan::default();
    plan.stage(
        &project,
        EVENT,
        Some(b"\xef\xbb\xbfimport * as p from 'Probe';".to_vec()),
    )?;
    let rename = json!({"op":"renameGlobalScript","path":METADATA,"name":"Renamed"});
    let mut manifest = project.manifest().clone();
    let imports = edit_content(
        &project,
        &[&create_module(), &rename],
        &mut manifest,
        &mut plan,
        Some(EVENT.into()),
    )?;
    assert_eq!(imports, json!({"p":"Renamed"}));
    assert_eq!(
        plan.paths(),
        [
            EVENT,
            "source/Station/Panel/Scripts/Renamed.hmi.yml",
            "source/Station/Panel/Scripts/Renamed.hmi.js"
        ]
    );
    assert_eq!(
        plan.changes[EVENT].as_deref().unwrap(),
        b"\xef\xbb\xbfimport * as p from \"Renamed\";"
    );
    Ok(())
}
