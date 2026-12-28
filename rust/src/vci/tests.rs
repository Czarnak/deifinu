use super::*;
use std::fs;
use std::io::Read;
use tempfile::tempdir;

const ENTRY: &str = "Device/Screens/Main.screen.hmi.yml";
const DETAIL: &str = "Device/Screens/Area/Detail.screen.hmi.yml";
const TAGS: &str = "Device/HMI tags/Tags.hmi.yml";

fn write(root: &Path, path: &str, data: &str) {
    let path = root.join(path);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, data).unwrap();
}

fn screen(name: &str, target: &str) -> String {
    format!(
        "\u{feff}#Version: 2.0\r\n#DirectExport\r\nScreens:
  {name}:
    ObjectType: HmiScreen
    Layers:
      Layer_0:
        Items:
          Window: {{ ObjectType: HmiScreenWindow, Screen: {target} }}
          Motor: {{ ObjectType: HmiFaceplateContainer, ContainedType: Motor_V_1_0 }}
          Field: {{ ObjectType: HmiIOField, Tag: 'Speed[0]' }}
"
    )
}

#[test]
fn reports_invalid_inputs_without_quoting_the_source() {
    let temp = tempdir().unwrap();
    let dir = temp.path();
    write(
        dir,
        ".vci/workspace.vci.config",
        "<WorkspaceLanguage>de-DE</WorkspaceLanguage>",
    );
    write(dir, ENTRY, "#Version: 2.0\nScreens: [confidential");
    write(dir, DETAIL, "#Version: 1.0\nScreens: {}");
    write(dir, "Device/Scripts/Orphan.hmi.js", "");
    let ws = Workspace::read(dir).unwrap();
    let inventory = ws.inventory();
    assert_eq!(inventory["language"], "de-DE");
    assert_eq!(inventory["inventory"]["screens"], 2);
    assert_eq!(inventory["diagnostics"].as_array().unwrap().len(), 3);
    for code in [
        "invalid-yaml",
        "unsupported-format-version",
        "orphan-companion",
    ] {
        assert!(inventory.to_string().contains(code));
    }
    assert!(!inventory.to_string().contains("confidential"));
    assert_eq!(ws.catalog()["screens"], json!([]));
    assert!(ws.build(&[], &[]).is_err());
    assert!(ws.plan(&[ENTRY.into()], &[]).is_err());
}

#[test]
fn pairs_each_companion_only_with_its_own_screen() {
    let temp = tempdir().unwrap();
    let dir = temp.path();
    let main = "#Version: 2.0\nScreens: { Demo: { DisplayName: TextLibrary.Text_1 } }";
    write(dir, ENTRY, main);
    write(dir, "Device/Screens/Area/Main.screen.hmi.yml", main);
    write(
        dir,
        "Device/Screens/Area/Main.screen.TextLibrary.hmi.yml",
        "#Version: 2.0\nTextLibraries: { TextLibrary: { Entries: {}, Languages: [en-US, invalid] } }",
    );
    let ws = Workspace::read(dir).unwrap();
    let inventory = ws.inventory();
    assert_eq!(inventory["inventory"]["textLibraries"], 1);
    assert_eq!(
        inventory["diagnostics"][0]["code"],
        "missing-companion-entry"
    );
    assert_eq!(inventory["diagnostics"][1]["code"], "missing-companion");
    assert!(ws.plan(&["Demo".into()], &[]).is_err());
    let bundle = ws.build(&[], &[]).unwrap();
    let manifest: Value = serde_json::from_slice(&bundle.files["bundle.json"]).unwrap();
    assert_eq!(manifest["languages"], json!(["en-US"]));
}

#[test]
fn selects_cyclic_windows_and_script_calls_by_device_and_preserves_sources() {
    let temp = tempdir().unwrap();
    let dir = temp.path();
    let main = screen("Main", "Detail");
    write(dir, ENTRY, &main);
    write(dir, DETAIL, &screen("Detail", "Main"));
    write(
        dir,
        "Peer/Screens/Detail.screen.hmi.yml",
        &screen("Detail", "Main"),
    );
    write(
        dir,
        TAGS,
        "#Version: 2.0\nTagTables: { Demo: { ArrayTags: { Speed: { .0: {} } } } }",
    );
    write(
        dir,
        "Peer/HMI tags/Secret.hmi.yml",
        "#Version: 2.0\nTagTables: { Demo: {} }",
    );
    write(
        dir,
        "Device/Screens/Main.screen.VirtualEventModule.hmi.js",
        "UI.SysFct.ChangeScreen('detail', ''); UI.SysFct.OpenScreenInPopup('A', computed);",
    );
    let ws = Workspace::read(dir).unwrap();
    assert_eq!(ws.inventory()["inventory"]["devices"], 2);
    assert_eq!(ws.inventory()["inventory"]["tagTables"], 2);
    assert_eq!(ws.inventory()["diagnostics"], json!([]));
    assert!(ws.plan(&["Detail".into()], &[]).is_err());
    assert_eq!(
        ws.plan(&["Main".into()], &[DETAIL.into()]).unwrap()["screens"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let plan = ws.plan(&["main".into(), ENTRY.into()], &[]).unwrap();
    assert_eq!(plan["screens"].as_array().unwrap().len(), 2);
    assert_eq!(plan["screens"][1]["path"], DETAIL);
    assert_eq!(plan["screens"][1]["explicit"], false);
    assert_eq!(plan["screens"][1]["reasons"].as_array().unwrap().len(), 2);
    let bundle = ws.build(&["Main".into()], &[]).unwrap();
    assert_eq!(bundle.files[&format!("source/{ENTRY}")], main.as_bytes());
    let manifest: Value = serde_json::from_slice(&bundle.files["bundle.json"]).unwrap();
    assert_eq!(
        manifest["contents"]["resources"],
        json!([format!("source/{TAGS}")])
    );
    assert_eq!(manifest["source"]["hmiDevice"], "Device");
    let report: Value = serde_json::from_slice(&bundle.files["reports/inventory.json"]).unwrap();
    assert_eq!(report["screens"], plan["screens"]);
    assert_eq!(report["resources"]["referenceIssues"], json!([]));
    assert_eq!(report["faceplates"]["missing"], 2);
    assert_eq!(report["diagnostics"].as_array().unwrap().len(), 1);
}

#[test]
fn enforces_source_bounds_and_safe_portable_paths() {
    for name in [
        "",
        "/tmp/file",
        "a/..",
        "../b",
        "./test",
        "a/b/",
        "a//b",
        "b\\c",
        "a:x",
        "a/NUL.txt",
        "a./b",
    ] {
        assert!(validate_path(name).is_err(), "{name}");
    }
    let dir = tempdir().unwrap();
    let file = fs::File::create(dir.path().join("Large.hmi.yml")).unwrap();
    file.set_len(32 * 1024 * 1024 + 1).unwrap();
    assert!(Workspace::read(dir.path()).is_err());
}

#[test]
fn publishes_new_folders_and_archives_only_outside_the_workspace() {
    let temp = tempdir().unwrap();
    let dir = temp.path().join("input");
    write(&dir, ENTRY, &screen("Main", "Main"));
    let bundle = Workspace::read(&dir).unwrap().build(&[], &[]).unwrap();
    for zip in [false, true] {
        assert!(
            bundle
                .publish(&dir.join("sub/bundle.deifinu"), zip)
                .is_err()
        );
        assert!(!dir.join("sub").exists());
    }
    #[cfg(unix)]
    {
        let link = temp.path().join("alias");
        std::os::unix::fs::symlink(&dir, &link).unwrap();
        assert!(
            bundle
                .publish(&link.join("sub/bundle.deifinu"), true)
                .is_err()
        );
        assert!(!dir.join("sub").exists());
    }
    let output = temp.path().join("output");
    bundle.publish(&output, false).unwrap();
    assert!(bundle.publish(&output, false).is_err());
    assert!(bundle.publish(&output.join("bad.zip"), true).is_err());
    let archive = temp.path().join("archive.deifinu");
    bundle.publish(&archive, true).unwrap();
    assert!(bundle.publish(&archive, true).is_err());
    let mut zip = zip::ZipArchive::new(fs::File::open(&archive).unwrap()).unwrap();
    assert_eq!(zip.len(), bundle.files.len());
    for (name, data) in &bundle.files {
        assert_eq!(&fs::read(output.join(name)).unwrap(), data);
        let mut bytes = vec![];
        zip.by_name(name).unwrap().read_to_end(&mut bytes).unwrap();
        assert_eq!(&bytes, data);
    }
}

#[test]
fn round_trips_examples_through_the_native_reader() -> Result<()> {
    for (name, root, dependency, count) in [
        ("render-demo", "Overview", "Detail", 2),
        ("script-demo", "Main", "Details", 5),
    ] {
        let path = PathBuf::from(format!("../examples/{name}.deifinu/source"));
        let ws = Workspace::read(&path)?;
        assert_eq!(ws.inventory()["diagnostics"], json!([]));
        let bundle = ws.build(&[root.to_owned()], &[])?;
        let temp = tempdir()?;
        for (zip, file) in [(false, "folder"), (true, "zip.deifinu")] {
            let path = bundle.publish(&temp.path().join(file), zip)?;
            let doc = crate::bundle::Document::open(&path)?;
            assert_eq!(doc.manifest["schemaVersion"], "0.5");
            assert_eq!(doc.manifest["producer"]["name"], "Deifinu");
            assert_eq!(doc.screens.len(), count);
            assert_eq!(doc.screen(root)?, 0);
            assert!(doc.screen(dependency)? > 0);
            if name == "render-demo" {
                assert_eq!(doc.start["DemoSpeed"], 36.5);
            }
            assert_eq!(doc.files, bundle.files);
        }
    }
    Ok(())
}

#[test]
fn identifies_unavailable_resource_lists_without_claiming_compiled_data() -> Result<()> {
    let path = Path::new("../tests/fixtures/producer-rdf/workspace");
    let ws = Workspace::read(path)?;
    let bundle = ws.build(&[], &[])?;
    let doc = crate::bundle::Document::from_files(bundle.files)?;
    assert!(doc.manifest["contents"].get("lists").is_none());
    let report: Value = serde_json::from_slice(&doc.files["reports/inventory.json"])?;
    let issues = &report["resources"]["referenceIssues"];
    assert_eq!(
        issues[0],
        json!({"kind":"HMI tag", "status":"unavailable", "reference":"State", "count":2})
    );
    for (index, reference) in ["Mode", "Signals"].iter().enumerate() {
        assert_eq!(
            issues[index + 1],
            json!({"kind":"Resource list", "status":"unavailable", "reference":reference, "count":1})
        );
        assert_eq!(
            report["diagnostics"][index]["code"],
            "resource-list-unavailable"
        );
        assert!(
            doc.warnings
                .iter()
                .any(|message| message.contains(reference))
        );
    }
    Ok(())
}

#[test]
fn embeds_only_referenced_faceplates_and_matching_device_companions() -> Result<()> {
    let temp = tempdir()?;
    let dir = temp.path().canonicalize()?;
    let workspace = dir.join("workspace");
    write(&workspace, ENTRY, &screen("Main", "Detail"));
    write(&workspace, DETAIL, &screen("Detail", "Main"));
    for (path, data) in [
        (
            "Device/HMI types/Demo.def.hmi.yml",
            "#Version: 2.0\nStructureTagTypes: { Demo: { Members: {} } }",
        ),
        (
            "Device/HMI types/Demo.LIBINT",
            "DocumentHash: [{ FileName: Demo.def.hmi.yml }]",
        ),
        ("Device/HMI types/Demo.LIBINFO", "LibraryType: {}"),
        (
            "Device/HMI types/Unused.LIBINT",
            "DocumentHash: [{ FileName: Other.def.hmi.yml }]",
        ),
        (
            "Device/Scripts/Shared.hmi.yml",
            "#Version: 2.0\nScriptModules: { Shared: {} }",
        ),
        (
            "Device/Scripts/Shared.hmi.js",
            "export function read() { return 7; }",
        ),
        (
            "Device/Peer/Scripts/Unused.hmi.yml",
            "#Version: 2.0\nScriptModules: { Unused: {} }",
        ),
    ] {
        write(&workspace, path, data);
    }
    let captures = dir.join("captures");
    let definition =
        r#"{"type":"Motor","version":"1.0","compiledName":"Motor_V_1_0","screenItems":[]}"#;
    write(&captures, "Motor/v1.0/Motor.json", definition);
    write(
        &captures,
        "Sensor/v1.0/Sensor.json",
        &definition.replace("Motor", "Sensor"),
    );
    let mut registry = crate::registry::Registry::open(&dir.join("registry"))?;
    assert_eq!(registry.add(&captures)?["added"], 2);
    let ws = Workspace::read(&workspace)?;
    let bundle = ws.build_with_registry(&[], &[], Some(&registry))?;
    let doc = crate::bundle::Document::from_files(bundle.files)?;
    assert_eq!(doc.manifest["registry"], "registry");
    assert_eq!(doc.definitions.len(), 1);
    let link = &doc.screens[0]["root"]["children"][0]["children"][1]["faceplate"];
    assert_eq!(link["status"], "resolved");
    assert_eq!(
        doc.files[link["path"].as_str().unwrap()],
        definition.as_bytes()
    );
    assert_eq!(
        doc.manifest["contents"]["resources"]
            .as_array()
            .unwrap()
            .len(),
        5
    );
    assert!(!doc.files.keys().any(|path| path.contains("Unused")));
    let report: Value = serde_json::from_slice(&doc.files["reports/inventory.json"])?;
    assert_eq!(report["faceplates"]["resolved"], 2);
    assert_eq!(report["faceplates"]["types"], 1);
    assert_eq!(report["resources"]["categories"][1]["status"], "included");
    assert_eq!(report["resources"]["categories"][6]["status"], "included");
    Ok(())
}

#[test]
fn snapshot_does_not_follow_links_or_reread_changed_sources() -> Result<()> {
    let temp = tempdir()?;
    let workspace = temp.path().join("input");
    let original = screen("Main", "Main");
    write(&workspace, ENTRY, &original);
    #[cfg(unix)]
    {
        let external = temp.path().join("external");
        write(&external, DETAIL, &screen("Detail", "Main"));
        std::os::unix::fs::symlink(
            external.join(DETAIL),
            workspace.join("Shortcut.screen.hmi.yml"),
        )?;
        std::os::unix::fs::symlink(&external, workspace.join("Linked"))?;
    }
    let ws = Workspace::read(&workspace)?;
    assert_eq!(ws.inventory()["inventory"]["screens"], 1);
    write(&workspace, ENTRY, &screen("Replacement", "Replacement"));
    let mut bundle = ws.build(&["Main".into()], &[])?;
    assert_eq!(
        bundle.files[&format!("source/{ENTRY}")],
        original.as_bytes()
    );
    for name in [
        "BUNDLE.JSON",
        "BUNDLE.JSON/child",
        "../outside",
        "a\\escape",
    ] {
        bundle.files.insert(name.into(), vec![]);
        let output = temp.path().join("unsafe.deifinu");
        assert!(bundle.publish(&output, true).is_err());
        assert!(!output.exists());
        bundle.files.remove(name);
    }
    Ok(())
}
