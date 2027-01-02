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
fn ordinal_source_keys_keep_kelvin_and_ascii_screen_packages_distinct() -> Result<()> {
    // Use the in-memory reader so host filesystem normalization cannot hide
    // a path. .NET OrdinalIgnoreCase equates K and k, but not the Kelvin sign.
    let ascii = "Panel/Screens/K.screen.hmi.yml";
    let duplicate = "Panel/Screens/k.screen.hmi.yml";
    let kelvin = "Panel/Screens/K.screen.hmi.yml";
    let text = "PANEL/screens/k.screen.TextLibrary.HMI.YML";
    let event = "Panel/Screens/K.SCREEN.VirtualEventModule.HMI.JS";
    let files = BTreeMap::from([
        (
            ascii,
            "#Version: 2.0\nScreens: { K: { ObjectType: HmiScreen } }",
        ),
        (duplicate, "not read"),
        (
            kelvin,
            "#Version: 2.0\nScreens: { K: { ObjectType: HmiScreen } }",
        ),
        (text, "#Version: 2.0\nTextLibraries: {}"),
        (event, "export function read() {}"),
    ]);
    let ws = Workspace::project_inventory(files.keys().copied(), |path| {
        Ok(files[path].as_bytes().to_vec())
    })?;
    assert_eq!(ws.inventory.screens, 2);
    assert_eq!(ws.diagnostics.len(), 1);
    assert_eq!(ws.diagnostics[0].code, "duplicate-path");
    assert_eq!(ws.diagnostics[0].path, duplicate);
    assert_eq!(
        ws.packages[ascii].companions,
        [Some(text.into()), None, None, None]
    );
    assert_eq!(
        ws.packages[kelvin].companions,
        [None, None, Some(event.into()), None]
    );
    assert_eq!(ws.plan(&["k".into()], &[])?["screens"][0]["path"], ascii);
    assert_eq!(
        ws.plan(&["PANEL\\SCREENS\\K.SCREEN.HMI.YML".into()], &[])?["screens"][0]["path"],
        kelvin
    );
    Ok(())
}

#[test]
fn ordinal_source_keys_round_trip_through_an_archive() -> Result<()> {
    let temp = tempdir()?;
    let export = temp.path().join("export");
    for name in ["K", "K"] {
        write(
            &export,
            &format!("Panel/Screens/{name}.screen.hmi.yml"),
            &format!(
                "#Version: 2.0\nScreens: {{ {name}: {{ ObjectType: HmiScreen, Width: 320, Height: 240 }} }}"
            ),
        );
    }
    let archive = temp.path().join("export.deifinu");
    let bundle = Workspace::read(&export)?.build(&[], &[])?;
    bundle.publish(&archive, true)?;
    let document = crate::bundle::Document::open(&archive)?;
    for name in ["K", "K"] {
        assert!(
            document
                .files
                .contains_key(&format!("source/Panel/Screens/{name}.screen.hmi.yml"))
        );
    }
    Ok(())
}

#[test]
fn ordinal_device_scope_pairs_only_the_selected_devices_resources() -> Result<()> {
    let mut files = BTreeMap::new();
    for device in ["K", "K"] {
        for (path, text) in [
            (
                "Screens/Main.screen.hmi.yml",
                "#Version: 2.0\nScreens: { Main: { ObjectType: HmiScreen } }",
            ),
            ("Scripts/Code.hmi.yml", "#Version: 2.0\nScriptModules: {}"),
            ("Scripts/Code.HMI.JS", "export function read() {}"),
            (
                "Types/Pump.hmi.yml",
                "#Version: 2.0\nStructureTagTypes: { Pump: {} }",
            ),
            (
                "Types/Panel.libint",
                "DocumentHash: [{FileName: Pump.hmi.yml}]",
            ),
            ("Types/Panel.LIBINFO", "{}"),
        ] {
            files.insert(format!("{device}/{path}"), text);
        }
    }
    let ws = Workspace::project_inventory(files.keys().map(String::as_str), |path| {
        Ok(files[path].as_bytes().to_vec())
    })?;
    assert_eq!(ws.inventory.devices, 2);
    assert!(ws.diagnostics.is_empty());
    let selected = ws.select(&["K/Screens/Main.screen.hmi.yml".into()], &[])?;
    let resources = resources::Resources::collect(&ws, &selected);
    assert_eq!(
        resources.paths,
        HashSet::from([
            "K/Scripts/Code.hmi.yml",
            "K/Scripts/Code.HMI.JS",
            "K/Types/Pump.hmi.yml",
            "K/Types/Panel.libint",
            "K/Types/Panel.LIBINFO",
        ])
    );
    Ok(())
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
fn unicode_workspace_sources_preserve_the_original_bytes() -> Result<()> {
    let dir = tempdir()?;
    let config: Vec<_> = "\u{feff}<WorkspaceLanguage>pl-PL</WorkspaceLanguage>"
        .encode_utf16()
        .flat_map(u16::to_be_bytes)
        .collect();
    let yaml: Vec<_> = screen("Żółć", "Żółć")
        .encode_utf16()
        .flat_map(u16::to_le_bytes)
        .collect();
    write(dir.path(), ENTRY, "");
    write(dir.path(), LANGUAGE, "");
    fs::write(dir.path().join(ENTRY), &yaml)?;
    fs::write(dir.path().join(LANGUAGE), config)?;
    let ws = Workspace::read(dir.path())?;
    assert_eq!(ws.inventory()["language"], "pl-PL");
    let bundle = ws.build(&["Żółć".into()], &[])?;
    assert_eq!(bundle.files[&format!("source/{ENTRY}")], yaml);
    assert!(decode_text(&[0xfe, 0xff, 0x41]).is_none());
    assert!(decode_text(&[0xff, 0xfe, 0, 0, 0xff]).is_none());
    Ok(())
}

#[test]
fn selected_names_win_over_exclusions_and_are_validated_first() -> Result<()> {
    let temp = tempdir()?;
    let dir = temp.path();
    write(dir, ENTRY, &screen("Main", "Detail"));
    write(dir, DETAIL, &screen("Detail", "Main"));
    write(
        dir,
        "Device/Screens/Broken.screen.hmi.yml",
        "#Version: 2.0\nScreens: {}",
    );
    let workspace = Workspace::read(dir)?;
    let named = [
        String::from("detail"),
        ENTRY.replace('/', "\\"),
        ENTRY.into(),
    ];
    let plan = workspace.plan(&named, &["Detail".into(), "Main".into()])?;
    assert_eq!(
        plan["screens"],
        json!([
            {"path":DETAIL, "name":"Detail", "explicit":true, "reasons":[]},
            {"path":ENTRY, "name":"Main", "explicit":true, "reasons":[]}
        ])
    );
    let bad = workspace.plan(
        &[r"device\screens\broken.screen.hmi.yml".into()],
        &["absent".into()],
    );
    assert_eq!(
        bad.unwrap_err().to_string(),
        "The selected screen 'device/screens/broken.screen.hmi.yml' is invalid. See the workspace diagnostics."
    );
    assert!(workspace.plan(&named, &["absent".into()]).is_err());
    Ok(())
}

#[test]
fn default_selection_and_dependencies_follow_utf16_ordinal_path_order() -> Result<()> {
    let dir = tempdir()?;
    let earlier = "Device/Screens/🟢.screen.hmi.yml";
    let later = "Device/Screens/\u{e000}.screen.hmi.yml";
    write(dir.path(), ENTRY, &screen("Main", "First"));
    write(dir.path(), earlier, &screen("First", "Main"));
    write(dir.path(), later, &screen("Second", "Main"));
    write(
        dir.path(),
        "Device/Screens/Main.screen.VirtualTriggerModule.hmi.js",
        "UI.SysFct.ChangeScreenAsync('Second', ''); UI.SysFct.ChangeScreen('Second', '');",
    );
    let ws = Workspace::read(dir.path())?;
    let plan = ws.plan(&["Main".into()], &[])?;
    assert_eq!(plan["screens"][1]["path"], earlier);
    assert_eq!(plan["screens"][2]["path"], later);
    assert_eq!(
        plan["screens"][2]["reasons"],
        json!([{"sourcePath": ENTRY, "reason": "Screen change"}])
    );
    let all = ws.build(&[], &["Second".into()])?;
    let inventory: Value = serde_json::from_slice(&all.files["reports/inventory.json"])?;
    assert_eq!(inventory["screens"][1]["path"], earlier);
    assert_eq!(inventory["screens"][2]["path"], later);
    Ok(())
}

#[test]
fn resource_paths_and_missing_references_use_utf16_ordinal_order() -> Result<()> {
    let dir = tempdir()?;
    let earlier = "Device/HMI tags/😀.hmi.yml";
    let later = "Device/HMI tags/\u{e000}.hmi.yml";
    for path in [later, earlier] {
        write(dir.path(), path, "#Version: 2.0\nTagTables: { Table: {} }");
    }
    let source =
        screen("Main", "Main").replace("Tag: 'Speed[0]'", "Tag: '\u{e000}', More: { Tag: '😀' }");
    write(dir.path(), ENTRY, &source);
    let bundle = Workspace::read(dir.path())?.build(&[], &[])?;
    let manifest: Value = serde_json::from_slice(&bundle.files["bundle.json"])?;
    assert_eq!(
        manifest["contents"]["resources"],
        json!([format!("source/{earlier}"), format!("source/{later}")])
    );
    let report: Value = serde_json::from_slice(&bundle.files["reports/inventory.json"])?;
    let issues = &report["resources"]["referenceIssues"];
    assert_eq!(issues[0]["reference"], "😀");
    assert_eq!(issues[1]["reference"], "\u{e000}");
    Ok(())
}

#[test]
fn diagnostics_remain_in_the_device_scope_and_keep_computed_targets() -> Result<()> {
    let dir = tempdir()?;
    let entry = "Site/Screens/A/Screens/Entry.screen.hmi.yml";
    write(dir.path(), entry, &screen("Entry", "Remote"));
    write(
        dir.path(),
        "Site/Screens/B/Screens/Remote.screen.hmi.yml",
        &screen("Remote", "Remote"),
    );
    write(
        dir.path(),
        "Site/Screens/A/Screens/Entry.screen.VirtualEventModule.hmi.js",
        "UI.SysFct.OpenScreenInPopup('panel', computed);",
    );
    let ws = Workspace::read(dir.path())?;
    let bundle = ws.build(&["Entry".into()], &[])?;
    assert_eq!(
        bundle
            .files
            .keys()
            .filter(|name| name.starts_with("screens/"))
            .count(),
        1
    );
    let screen: Value = serde_json::from_slice(&bundle.files["screens/0001.json"])?;
    let messages = screen["diagnostics"].as_array().unwrap();
    assert!(messages.contains(&json!(
        "Pop-up target is computed or unsupported. Select the target screen manually."
    )));
    assert!(messages.contains(&json!(
        "Screen window target “Remote” was not found in the source device or folder."
    )));
    Ok(())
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
    drop(file);
    assert_eq!(
        Workspace::read(dir.path()).err().unwrap().to_string(),
        "SIMATIC SD source exceeds the 32 MiB file or 64 MiB workspace limit."
    );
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
fn zip_validates_output_before_selection_and_directories_after_selection() -> Result<()> {
    let dir = tempdir()?;
    let input = dir.path().join("input");
    write(&input, ENTRY, &screen("Main", "Absent"));
    let ws = Workspace::read(&input)?;
    let saved = crate::rdf::Saved::open(
        &Path::new("../tests/fixtures/producer-rdf/project/IM/HMI/I/1/Saved").canonicalize()?,
    )?;
    let invalid = ["Missing".into()];
    let wrong = BundleDestination::pin(&dir.path().join("wrong.zip"), true)?;
    let error = ws
        .build_for_output(&invalid, &[], None, &wrong, None)
        .err()
        .unwrap();
    assert!(error.to_string().contains("Choose a .deifinu file"));
    let directory = BundleDestination::pin(&input.join("folder"), false)?;
    let error = ws
        .build_for_output(&invalid, &[], None, &directory, None)
        .err()
        .unwrap();
    assert!(error.to_string().contains("selected screen was not found"));
    for zip in [false, true] {
        let target = BundleDestination::pin(&input.join("nested/out.deifinu"), zip)?;
        let error = ws
            .build_for_output(&[], &[], None, &target, Some(&saved))
            .err()
            .unwrap();
        assert_eq!(
            error.to_string(),
            "Choose a bundle destination outside the VCI workspace."
        );
        let target = BundleDestination::pin(&saved.path().join("out.deifinu"), zip)?;
        let error = ws
            .build_for_output(&[], &[], None, &target, Some(&saved))
            .err()
            .unwrap();
        assert_eq!(
            error.to_string(),
            "Choose a bundle destination outside the compiled project."
        );
    }
    assert!(!input.join("nested").exists());
    Ok(())
}

#[cfg(any(windows, unix))]
#[test]
fn retargeted_destination_cannot_redirect_a_bundle_into_temporary_storage() -> Result<()> {
    let dir = tempdir()?;
    let root = dir.path();
    let input = root.join("input");
    let alias = root.join("alias");
    let reserved = root.join("data/workspaces");
    write(&input, ENTRY, &screen("Main", "Main"));
    fs::create_dir_all(&reserved)?;
    fs::create_dir(&alias)?;
    let target = BundleDestination::pin(&alias.join("nested/out.deifinu"), true)?;
    let ws = Workspace::read(&input)?;
    let bundle = ws.build_for_output(&[], &[], None, &target, None)?;

    fs::rename(&alias, root.join("original"))?;
    #[cfg(unix)]
    std::os::unix::fs::symlink(&reserved, &alias)?;
    #[cfg(windows)]
    {
        let result = std::process::Command::new("pwsh")
            .args(["-NoProfile", "-NonInteractive", "-Command"])
            .arg("New-Item -ItemType Junction -Path $env:LINK -Target $env:DEST -ErrorAction Stop | Out-Null")
            .env("LINK", &alias)
            .env("DEST", &reserved)
            .output()?;
        assert!(result.status.success(), "{:?}", result.stderr);
    }
    assert!(ws.build_for_output(&[], &[], None, &target, None).is_err());
    assert!(bundle.publish_to(&target).is_err());
    assert_eq!(fs::read_dir(reserved)?.count(), 0);
    Ok(())
}

#[test]
fn zip_only_limits_and_publication_errors_leave_no_destination_or_stage() -> Result<()> {
    let dir = tempdir()?;
    let root = dir.path();
    let source = root.join("input");
    write(&source, ENTRY, &screen("Main", "Main"));
    let mut bundle = Workspace::read(&source)?.build(&[], &[])?;
    assert_eq!(
        bundle.publish(&source, false).unwrap_err().to_string(),
        "Choose a bundle destination outside the VCI workspace."
    );
    assert_eq!(
        bundle
            .publish(&root.join("bad.zip"), true)
            .unwrap_err()
            .to_string(),
        "Choose a .deifinu file for the ZIP destination. (Parameter 'outputArchive')"
    );
    let kept = root.join("existing.deifinu");
    fs::write(&kept, b"preserve")?;
    for zip in [false, true] {
        assert_eq!(
            bundle.publish(&kept, zip).unwrap_err().to_string(),
            "The bundle destination already exists. Choose a new folder."
        );
        assert_eq!(fs::read(&kept)?, b"preserve");
    }

    let archive = root.join("new.deifinu");
    while bundle.files.len() < MAX_FILES {
        bundle
            .files
            .insert(format!("auxiliary/{}", bundle.files.len()), vec![]);
    }
    bundle.files.insert("extra".into(), vec![]);
    bundle.check_entries()?;
    assert_eq!(
        bundle.publish(&archive, true).unwrap_err().to_string(),
        "The .deifinu archive cannot contain more than 8,192 entries."
    );
    assert_eq!(fs::read_dir(root)?.count(), 2);
    Ok(())
}

#[test]
fn errors_during_directory_staging_clean_up_new_files() -> Result<()> {
    let dir = tempdir()?;
    let root = dir.path();
    let source = root.join("input");
    write(&source, ENTRY, &screen("Main", "Main"));
    let mut bundle = Workspace::read(&source)?.build(&[], &[])?;
    // The oversized filename fails only after earlier payload files were staged.
    bundle
        .files
        .insert(format!("z/{}", "a".repeat(300)), vec![1]);
    let output = root.join("result");
    assert!(bundle.publish(&output, false).is_err());
    assert!(!output.exists());
    assert_eq!(fs::read_dir(root)?.count(), 1);
    Ok(())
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
