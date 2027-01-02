//! Exercise the real CLI and native Rust editor using only synthetic inputs.
mod support;
use serde_json::{Value, json};
use std::fs;
use std::path::Path;
use std::process::Command;

fn run(root: &Path, arguments: &[&str], success: bool) -> Value {
    let cli = support::portable_cli();
    let output = Command::new(cli.path().join("deifinu-cli.exe"))
        .current_dir(root)
        .args(arguments)
        .output()
        .unwrap();
    let result: Value = serde_json::from_slice(&output.stdout)
        .unwrap_or_else(|e| panic!("{arguments:?}: {e}; {output:?}"));
    assert_eq!(
        output.status.code(),
        Some(if success { 0 } else { 1 }),
        "{arguments:?}: {result}"
    );
    assert_eq!(result["contract"], "1.0");
    assert_eq!(result["ok"], success);
    assert!(result["diagnostics"].is_array());
    result
}

#[test]
fn incomplete_graphics_never_allow_a_successful_preview_or_save() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    run(root, &["project", "create", "Lab.deifinu"], true);
    let project = root.join("Lab.deifinu");
    let manifest = project.join("bundle.json");
    let mut bundle: Value = serde_json::from_slice(&fs::read(&manifest).unwrap()).unwrap();
    bundle["contents"]["graphics"] = json!("graphics/index.json");
    let original = serde_json::to_vec(&bundle).unwrap();
    fs::write(&manifest, &original).unwrap();
    fs::create_dir_all(project.join("graphics")).unwrap();
    fs::write(
        project.join("graphics/index.json"),
        br#"{"graphics":[{"name":"Pump","file":"graphics/pump.svg"}]}"#,
    )
    .unwrap();
    fs::write(
        root.join("ops.json"),
        json!({"operations":[{"op":"createScreen","name":"Panel","width":640,"height":360}]})
            .to_string(),
    )
    .unwrap();
    let apply = ["edit", "apply", "Lab.deifinu", "--ops", "ops.json"];
    for args in [[&apply[..], &["--dry-run"]].concat(), apply.to_vec()] {
        let report = run(root, &args, false);
        assert_eq!(report["diagnostics"][0]["code"], "file_error");
        assert_eq!(fs::read(&manifest).unwrap(), original);
        assert!(!project.join("source/Screens/Panel.screen.hmi.yml").exists());
        assert!(!project.join(".editor/history.json").exists());
    }
}

#[test]
fn projects_support_dry_runs_stale_detection_diffs_and_undo() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let call = |args: &[&str]| run(root, args, true);
    let created = call(&["project", "create", "Lab.deifinu"]);
    assert_eq!(created["data"]["screens"], 0);
    let operation = |value: Value| fs::write(root.join("ops.json"), value.to_string()).unwrap();
    operation(
        json!({"operations":[{"op":"createScreen","name":"Overview","width":640,"height":360}]}),
    );
    let apply = ["edit", "apply", "Lab.deifinu", "--ops", "ops.json"];
    let inspect = ["project", "inspect", "Lab.deifinu", "--kind", "screens"];
    let preview = call(&[&apply[..], &["--dry-run"]].concat());
    assert_eq!(
        preview["data"],
        json!({"dryRun":true,"sourcePath":"Screens/Overview.screen.hmi.yml"})
    );
    assert_eq!(call(&inspect)["data"]["screens"], json!([]));
    let saved = call(&apply);
    assert_eq!(saved["changed"], preview["changed"]);
    let overview = &call(&inspect)["data"]["screens"][0];
    assert_eq!(overview["name"], "Overview");
    assert_eq!(overview["origin"], "draft");
    assert_eq!(overview["hash"], saved["hash"]);
    operation(
        json!({"screen":"Overview","expectHash":saved["hash"],"operations":[{"op":"addItem","type":"HmiRectangle","name":"Box"}]}),
    );
    let updated = call(&apply);
    assert_eq!(
        updated["data"],
        json!({"dryRun":false,"requiresScreenReplacement":false})
    );
    assert_ne!(saved["hash"], updated["hash"]);
    let stale = run(root, &apply, false);
    assert_eq!(stale["diagnostics"][0]["code"], "stale_hash");
    assert_eq!(stale["hash"], updated["hash"]);
    assert_eq!(stale.get("data"), Some(&Value::Null));
    for property in ["item", "property", "screen", "value", "suggestion"] {
        assert_eq!(stale["diagnostics"][0].get(property), Some(&Value::Null));
    }
    let objects = call(&["project", "inspect", "Lab.deifinu", "--kind", "objects"]);
    assert_eq!(objects["data"]["objects"][0]["name"], "Box");
    call(&["check", "Lab.deifinu"]);
    let diff = call(&["diff", "Lab.deifinu", "--screen", "Overview"]);
    assert_eq!(diff["data"]["files"][0]["status"], "added");
    call(&["edit", "undo", "Lab.deifinu"]);
    assert_eq!(call(&inspect)["data"]["screens"][0]["hash"], saved["hash"]);
    call(&["edit", "undo", "Lab.deifinu"]);
    assert_eq!(call(&inspect)["data"]["screens"], json!([]));
    assert_eq!(
        run(root, &["edit", "undo", "Lab.deifinu"], false)["diagnostics"][0]["code"],
        "nothing_to_undo"
    );
}

#[test]
fn standalone_copy_and_verification_leave_the_input_untouched() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let source = "Test.screen.hmi.yml";
    let content = "#Version: 2.0\nScreens:\n  Test:\n    ObjectType: HmiScreen\n    Width: 640\n    Height: 360\n    Layers:\n      Layer_0:\n        ObjectType: HmiLayerPart\n        Layer: 0\n        Items:\n          Box:\n            ObjectType: HmiRectangle\n            Left: 0\n            Top: 0\n            Width: 100\n            Height: 50\n";
    fs::write(root.join(source), content).unwrap();
    let operation =
        json!({"screen":"Test","operations":[{"op":"moveItem","item":"Box","left":48,"top":40}]});
    fs::write(root.join("ops.json"), operation.to_string()).unwrap();
    let copied = run(
        root,
        &[
            "edit",
            "screen-file",
            source,
            "--ops",
            "ops.json",
            "--out",
            "copy",
        ],
        true,
    );
    assert_eq!(copied["changed"], json!([source]));
    #[cfg(windows)]
    {
        let cli = support::portable_cli();
        let refused = cli.path().join("data/workspaces/refused");
        let attempt = |ops: &Value| {
            fs::write(root.join("guard.json"), ops.to_string()).unwrap();
            let result = Command::new(cli.path().join("deifinu-cli.exe"))
                .current_dir(root)
                .args([
                    "edit",
                    "screen-file",
                    source,
                    "--ops",
                    "guard.json",
                    "--out",
                ])
                .arg(&refused)
                .output()
                .unwrap();
            assert_eq!(result.status.code(), Some(1));
            assert!(!refused.exists());
            serde_json::from_slice::<Value>(&result.stdout).unwrap()
        };
        let mut stale = operation.clone();
        stale["expectHash"] = json!("0".repeat(64));
        let original = attempt(&stale);
        assert_eq!(original["diagnostics"][0]["code"], "stale_hash");
        assert_ne!(original["hash"], copied["hash"]);
        let failure = attempt(&operation);
        assert_eq!(failure["diagnostics"][0]["code"], "file_error");
        assert_eq!(failure["hash"], original["hash"]);
    }
    assert_eq!(fs::read_to_string(root.join(source)).unwrap(), content);
    run(
        root,
        &[
            "edit",
            "screen-file",
            source,
            "--ops",
            "ops.json",
            "--out",
            "copy",
        ],
        false,
    );
    run(root, &["tia", "verify", source, "--actual", source], true);
    let comparison = run(
        root,
        &[
            "tia",
            "verify",
            source,
            "--actual",
            "copy/Test.screen.hmi.yml",
        ],
        false,
    );
    assert_eq!(comparison["data"]["screens"][0]["equal"], false);
    assert_eq!(comparison["diagnostics"][0]["sourcePath"], source);
    let item = run(root, &["describe", "item-type", "HmiButton"], true);
    assert_eq!(item["data"]["type"], "HmiButton");
    let unknown = run(root, &["describe", "item-type", "Undefined"], false);
    assert_eq!(unknown["diagnostics"][0]["code"], "unknown_item_type");
}

#[test]
fn standalone_errors_keep_the_input_hash_after_reading_the_complete_package() -> anyhow::Result<()>
{
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let screen = "Test.screen.hmi.yml";
    let ops = root.join("ops.json");
    let edit = |path: &str, out: &str, ok| {
        let report = run(
            root,
            &[
                "edit",
                "screen-file",
                path,
                "--ops",
                "ops.json",
                "--out",
                out,
            ],
            ok,
        );
        assert!(report.get("data").is_none());
        assert_eq!(report["changed"], json!([]));
        report
    };
    let invalid = edit("bad.yml", "copy", false);
    assert_eq!(invalid["diagnostics"][0]["code"], "invalid_screen_file");
    assert_eq!(
        invalid["diagnostics"][0]["message"],
        "Choose a .screen.hmi.yml file exported by TIA Portal."
    );
    let missing = edit(screen, "copy", false);
    assert_eq!(
        missing["diagnostics"][0]["message"],
        "The screen package has no primary source."
    );
    assert_eq!(missing.get("hash"), Some(&Value::Null));
    fs::write(
        root.join(screen),
        "#Version: 2.0\nScreens:\n  Test:\n    ObjectType: HmiScreen\n    Width: 640\n    Height: 360\n",
    )?;
    let batch = br#"{"screen":"Test","operations":[]}"#;
    fs::write(&ops, batch)?;
    let original = edit(screen, "copy", true);
    assert!(original["hash"].is_string());
    for (bytes, out, code, message) in [
        (
            &b"{}"[..],
            "unused",
            "invalid_batch",
            "Supply a screen name, an operations array, and optionally a 64-digit hexadecimal expectHash.",
        ),
        (
            &b"{"[..],
            "unused",
            "invalid_json",
            "Could not read the edit batch or the editor response as JSON.",
        ),
        (
            &[0xff][..],
            "unused",
            "invalid_encoding",
            "Editor inputs must be valid UTF-8.",
        ),
        (
            batch,
            "copy",
            "file_error",
            "Choose a new directory for the edited screen copy.",
        ),
        (
            batch,
            "absent/copy",
            "file_error",
            "The parent of the output directory must exist.",
        ),
    ] {
        fs::write(&ops, bytes)?;
        let failure = edit(screen, out, false);
        assert_eq!(failure["hash"], original["hash"]);
        assert_eq!(
            failure["diagnostics"],
            json!([{
                "severity":"error", "code":code, "message":message, "screen":null, "item":null,
                "property":null, "value":null, "suggestion":null
            }])
        );
    }
    assert!(!root.join("unused").exists());
    assert!(!root.join("absent").exists());
    assert_eq!(
        fs::read(root.join("copy").join(screen))?,
        fs::read(root.join(screen))?
    );
    Ok(())
}

#[test]
fn retained_resources_are_validated_and_committed_together() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    run(root, &["project", "create", "Lab.deifinu"], true);
    let path = "source/Station/Panel/HMI tags/TestTags.hmi.yml";
    let batch = |value: &str| {
        json!({"operations":[
            {"op":"createTagTable","path":path},
            {"op":"upsertInternalTags","path":path,"rows":[{"name":"Count","dataType":"DInt","initialValue":value}]},
            {"op":"createGlobalScript","directory":"source/Station/Panel/Scripts","name":"Probe",
              "source":"export function readProbe() { return 42; }"}
        ]})
    };
    let apply = ["edit", "apply", "Lab.deifinu", "--ops", "ops.json"];
    let file = root.join("Lab.deifinu").join(path);
    let script = root.join("Lab.deifinu/source/Station/Panel/Scripts/Probe.hmi.js");
    fs::write(root.join("ops.json"), batch("not-an-integer").to_string()).unwrap();
    run(root, &apply, false);
    assert!(!file.exists() && !script.exists());
    fs::write(root.join("ops.json"), batch("301").to_string()).unwrap();
    let report = run(root, &apply, true);
    assert_eq!(report["data"], json!({"dryRun":false}));
    assert_eq!(
        report["changed"],
        json!([
            "source/Station/Panel/Scripts/Probe.hmi.yml",
            "source/Station/Panel/Scripts/Probe.hmi.js",
            path
        ])
    );
    let tags = run(
        root,
        &["project", "inspect", "Lab.deifinu", "--kind", "tags"],
        true,
    );
    assert_eq!(tags["data"]["tagTables"][0]["tags"][0]["startValue"], "301");
    let scripts = run(
        root,
        &["project", "inspect", "Lab.deifinu", "--kind", "scripts"],
        true,
    );
    assert_eq!(scripts["data"]["scripts"][0]["name"], "Probe");
    run(root, &["check", "Lab.deifinu"], true);
    run(root, &["edit", "undo", "Lab.deifinu"], true);
    assert!(!file.exists() && !script.exists());
}

#[test]
fn bindings_use_only_the_screens_device_and_include_new_tags_in_the_same_batch() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    run(root, &["project", "create", "Lab.deifinu"], true);
    let apply = ["edit", "apply", "Lab.deifinu", "--ops", "ops.json"];
    let ops = |value: Value| fs::write(root.join("ops.json"), value.to_string()).unwrap();
    ops(json!({"operations":[{"op":"createScreen","name":"Panel","width":640,"height":360}]}));
    let created = run(root, &apply, true);
    assert_eq!(
        created["data"]["sourcePath"],
        "Screens/Panel.screen.hmi.yml"
    );
    let file = root.join("Lab.deifinu/source/Screens/Panel.screen.hmi.yml");
    let original = fs::read(&file).unwrap();
    let mixed = |path: &str, kind: &str| {
        json!({"screen":"Panel","operations":[
            {"op":"createTagTable","path":path},
            {"op":"upsertInternalTags","path":path,"rows":[{"name":"Ready","dataType":kind}]},
            {"op":"addItem","type":"HmiRectangle","name":"Plant"},
            {"op":"setItemBinding","item":"Plant","property":"Visible","binding":{"kind":"tag","tag":"Ready"}}
        ]})
    };
    ops(mixed("source/Other/HMI tags/Signals.hmi.yml", "Bool"));
    let rejected = run(root, &apply, false);
    assert_eq!(
        rejected["diagnostics"][0]["code"], "tag_not_found",
        "{rejected}"
    );
    let target = "source/HMI tags/Signals.hmi.yml";
    ops(mixed(target, "Int"));
    let rejected = run(root, &apply, false);
    assert_eq!(
        rejected["diagnostics"][0]["code"], "tag_type_incompatible",
        "{rejected}"
    );
    assert_eq!(fs::read(&file).unwrap(), original);
    assert!(!root.join("Lab.deifinu").join(target).exists());
    ops(mixed(target, "Bool"));
    run(root, &apply, true);
    assert!(fs::read_to_string(&file).unwrap().contains("Ready"));
    run(root, &["edit", "undo", "Lab.deifinu"], true);
    assert_eq!(fs::read(file).unwrap(), original);
}

#[test]
fn faceplate_events_require_an_unchanged_pinned_definition() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    run(root, &["project", "create", "Lab.deifinu"], true);
    let path = root.join("Lab.deifinu");
    let file = path.join("faceplates/Motor/definition.json");
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    let definition = json!({"type":"Motor","version":"1.0","compiledName":"Motor_V_1_0",
        "interface":[{"$type":"VCS20FaceplateProperty","name":"Speed","dataType":"Int"}],
        "interfaceEvents":[{"name":"Pulse","params":[{"name":"Code","typeSpecifier":"Int, 0x3","isArray":false}]}]});
    fs::write(&file, definition.to_string()).unwrap();
    let mut manifest: Value =
        serde_json::from_slice(&fs::read(path.join("bundle.json")).unwrap()).unwrap();
    manifest["contents"]["faceplates"] = json!([{"type":"Motor","version":"1.0","containedType":"Motor_V_1_0",
        "path":"faceplates/Motor/definition.json","files":[],
        "contentHash":"a959911802265481c7ec5e83ae68684c4753b1f1cd099e05fa27dfbadc2b3a40"}]);
    fs::write(path.join("bundle.json"), manifest.to_string()).unwrap();
    let apply = ["edit", "apply", "Lab.deifinu", "--ops", "ops.json"];
    let ops = |value: Value| fs::write(root.join("ops.json"), value.to_string()).unwrap();
    ops(json!({"operations":[{"op":"createScreen","name":"Test","width":640,"height":360}]}));
    run(root, &apply, true);
    ops(json!({"screen":"Test","operations":[
        {"op":"addItem","type":"HmiFaceplateContainer","name":"Placed",
         "set":{"ContainedType":"Motor_V_1_0","Width":160,"Height":100}},
        {"op":"setEvent","item":"Placed","event":"Pulse",
         "action":{"kind":"script","script":"HMIRuntime.Trace(Code);"}}
    ]}));
    run(root, &apply, true);
    let source = path.join("source/Screens/Test.screen.VirtualEventModule.hmi.js");
    assert!(
        fs::read_to_string(&source)
            .unwrap()
            .contains("(item, Code)")
    );
    run(root, &["edit", "undo", "Lab.deifinu"], true);
    fs::write(
        &file,
        definition.to_string().replace("Int, 0x3", "String, 0xE"),
    )
    .unwrap();
    let rejected = run(root, &apply, false);
    assert_eq!(rejected["diagnostics"][0]["code"], "stale_faceplate");
    assert!(!source.exists());
}

#[test]
fn captured_screen_edits_keep_existing_warnings_and_preserve_the_original_identity() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path();
    let input = Path::new(env!("CARGO_MANIFEST_DIR")).join("../examples/render-demo.deifinu");
    run(
        root,
        &[
            "project",
            "create",
            "Lab.deifinu",
            "--from",
            input.to_str().unwrap(),
        ],
        true,
    );
    let path = root.join("Lab.deifinu/screens/Overview.json");
    let mut before: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    before["diagnostics"] = json!(["Existing warning", "Existing warning"]);
    fs::write(&path, before.to_string()).unwrap();
    let apply = ["edit", "apply", "Lab.deifinu", "--ops", "ops.json"];
    let ops = |value: Value| fs::write(root.join("ops.json"), value.to_string()).unwrap();
    ops(json!({"operations":[{"op":"renameScreen","screen":"Overview","name":"Replacement"}]}));
    let blocked = run(root, &apply, false);
    assert_eq!(blocked["diagnostics"][0]["code"], "protected_screen");

    ops(json!({"screen":"Overview","operations":[]}));
    let noop = run(root, &apply, true);
    assert_eq!(
        noop["data"],
        json!({"dryRun":false,"requiresScreenReplacement":false})
    );
    assert_eq!(noop["changed"], json!([]));
    ops(
        json!({"screen":"Overview","operations":[{"op":"createTagTable","path":"source/DemoStation/DemoPanel/HMI tags/Extra.hmi.yml"}]}),
    );
    let content = run(root, &[&apply[..], &["--dry-run"]].concat(), true);
    assert_eq!(content["data"], json!({"dryRun":true}));
    assert_eq!(content.get("hash"), Some(&Value::Null));

    ops(
        json!({"screen":"Overview","operations":[{"op":"moveItem","item":"Main surface","left":34,"top":10}]}),
    );
    let applied = run(root, &apply, true);
    assert_eq!(applied["data"]["requiresScreenReplacement"], true);
    let edited: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(
        edited["diagnostics"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|v| *v == "Existing warning")
            .count(),
        1
    );
    assert!(
        edited
            .to_string()
            .contains("faceplates/MixerStatus/1.0/definition.json")
    );
    run(root, &["edit", "undo", "Lab.deifinu"], true);
    assert_eq!(fs::read_to_string(path).unwrap(), before.to_string());
}

#[test]
fn check_recognizes_resource_contents_outside_standard_directories_in_editor_order()
-> anyhow::Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let project = root.join("Lab.deifinu");
    deifinu::editor::create(&project, None)?;
    let manifest = project.join("bundle.json");
    let mut bundle: Value = serde_json::from_slice(&fs::read(&manifest)?)?;
    let resources = [
        (
            "source/Misc/A.hmi.yml",
            "#Version: 2.0\nTagTables: { Table: { SimpleTags: [] } }\n",
        ),
        (
            "source/Misc/B.hmi.yml",
            "#Version: 2.0\nScriptModules: { B: { ScriptFile: Missing.hmi.js } }\n",
        ),
        ("source/Misc/B.hmi.js", "// synthetic companion"),
    ];
    fs::create_dir_all(project.join("source/Misc"))?;
    for (name, data) in resources {
        fs::write(project.join(name), data)?;
    }
    bundle["contents"]["resources"] = json!(resources.map(|(name, _)| name));
    fs::write(&manifest, serde_json::to_vec(&bundle)?)?;
    let checks = run(root, &["check", "Lab.deifinu"], false);
    let issues = checks["diagnostics"].as_array().unwrap();
    assert_eq!(issues.len(), 2, "{checks}");
    assert_eq!(issues[0]["code"], "missing_script_companion");
    assert_eq!(issues[1]["code"], "invalid_tag_table_source");
    assert_eq!(issues[1]["item"], "Table");
    Ok(())
}

#[test]
fn project_check_reports_missing_sources_for_the_selected_screen() -> anyhow::Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let project = root.join("Lab.deifinu");
    let source = "source/Screens/Test.screen.hmi.yml";
    fs::create_dir_all(root.join("vci/Screens"))?;
    for name in ["Test", "Other"] {
        fs::write(
            root.join(format!("vci/Screens/{name}.screen.hmi.yml")),
            format!(
                "#Version: 2.0\nScreens:\n  {name}:\n    ObjectType: HmiScreen\n    Width: 640\n    Height: 360\n"
            ),
        )?;
    }
    run(
        root,
        &["project", "create", "Lab.deifinu", "--from", "vci"],
        true,
    );
    fs::rename(project.join(source), root.join("removed.yml"))?;
    let check = ["check", "Lab.deifinu", "--screen", "Test"];
    let failed = run(root, &check, false);
    assert_eq!(
        failed["diagnostics"],
        json!([{
            "severity":"error","code":"missing_source","message":format!("The source file '{source}' is missing."),
            "screen":"Test","item":null,"property":null,"value":null,
            "suggestion":"Restore the source from a fresh export or the original snapshot."
        }])
    );
    assert_eq!(failed.get("data"), Some(&Value::Null));
    assert_eq!(failed.get("hash"), Some(&Value::Null));
    let all = run(root, &check[..2], false);
    assert_eq!(all["diagnostics"][0].get("screen"), Some(&Value::Null));
    run(root, &["check", "Lab.deifinu", "--screen", "Other"], true);
    assert!(!project.join(source).exists());
    Ok(())
}

#[test]
fn standalone_guard_covers_all_companions_and_retains_original_names() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let source = "Test.screen.hmi.yml";
    fs::write(root.join(source), "#Version: 2.0\nScreens:\n  Test:\n    ObjectType: HmiScreen\n    Width: 640\n    Height: 360\n").unwrap();
    let ops = root.join("ops.json");
    let empty = json!({"screen":"Test","operations":[]});
    fs::write(&ops, empty.to_string()).unwrap();
    let preview = [
        "edit",
        "screen-file",
        source,
        "--ops",
        "ops.json",
        "--dry-run",
    ];
    let publish = [
        "edit",
        "screen-file",
        source,
        "--ops",
        "ops.json",
        "--out",
        "copy",
    ];
    let before = run(root, &preview, true);
    let font = "Test.screen.fontlibrary.hmi.yml";
    let trigger = "Test.screen.VirtualTriggerModule.HMI.JS";
    fs::write(root.join(font), "\u{feff}# Łódź\r\nFontLibraries: {}\r\n").unwrap();
    fs::write(root.join(trigger), []).unwrap();
    fs::write(
        &ops,
        json!({"screen":"Test","operations":[],"expectHash":before["hash"]}).to_string(),
    )
    .unwrap();
    let rejected = run(root, &publish, false);
    assert_eq!(rejected["diagnostics"][0]["code"], "stale_hash");
    assert!(!root.join("copy").exists());
    fs::write(&ops, empty.to_string()).unwrap();
    let copied = run(root, &publish, true);
    assert_eq!(copied["changed"], json!([]));
    assert_ne!(before["hash"], copied["hash"]);
    assert!(copied.get("data").is_none());
    for name in [source, font, trigger] {
        assert_eq!(
            fs::read(root.join(name)).unwrap(),
            fs::read(root.join("copy").join(name)).unwrap()
        );
    }
    fs::write(root.join("Test.screen.Other.hmi.yml"), "other").unwrap();
    assert_eq!(
        run(root, &preview, false)["diagnostics"][0]["code"],
        "unsupported_screen_companion"
    );
}

#[test]
fn unlisted_project_companion_prevents_inspection_and_edits() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    run(root, &["project", "create", "Draft.deifinu"], true);
    let ops = root.join("ops.json");
    let apply = ["edit", "apply", "Draft.deifinu", "--ops", "ops.json"];
    fs::write(
        &ops,
        json!({"operations":[{"op":"createScreen","name":"Panel","width":800,"height":480}]})
            .to_string(),
    )
    .unwrap();
    run(root, &apply, true);
    fs::write(
        root.join("Draft.deifinu/source/Screens/Panel.screen.Other.hmi.yml"),
        "other",
    )
    .unwrap();
    fs::write(ops, json!({"screen":"Panel","operations":[]}).to_string()).unwrap();
    for args in [
        &apply[..],
        &["project", "inspect", "Draft.deifinu", "--kind", "screens"],
    ] {
        assert_eq!(
            run(root, args, false)["diagnostics"][0]["code"],
            "untracked_screen_companion"
        );
    }
}

#[test]
fn retired_live_option_is_a_usage_error_before_opening_the_project() -> anyhow::Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let cli = support::portable_cli();
    let args = [
        "edit",
        "apply",
        "Lab.deifinu",
        "--ops",
        "ops.json",
        "--live",
    ];
    let refuse = |arguments: &[&str]| {
        let output = Command::new(cli.path().join("deifinu-cli.exe"))
            .current_dir(root)
            .args(arguments)
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2), "{output:?}");
        assert!(output.stderr.is_empty());
        let report: Value = serde_json::from_slice(&output.stdout).unwrap();
        assert_eq!(
            report,
            json!({
                "contract":"1.0", "command":"edit apply", "ok":false,
                "changed":[], "hash":null, "data":null,
                "diagnostics":[{
                    "severity":"error", "code":"invalid_arguments",
                    "message":"Invalid arguments for edit apply. See deifinu-cli --help.",
                    "screen":null, "item":null, "property":null, "value":null, "suggestion":null
                }]
            })
        );
    };

    refuse(&args);
    assert!(fs::read_dir(root)?.next().is_none());
    let project = root.join("Lab.deifinu");
    deifinu::editor::create(&project, None)?;
    let saved = fs::read(project.join("bundle.json"))?;
    let edit =
        json!({"operations":[{"op":"createScreen","name":"Overview","width":640,"height":360}]});
    fs::write(root.join("ops.json"), serde_json::to_vec(&edit)?)?;
    refuse(&[&args[..], &["--dry-run"]].concat());
    refuse(&args);
    assert_eq!(fs::read(project.join("bundle.json"))?, saved);
    assert!(!project.join(".editor/write.lock").exists());
    assert!(!project.join(".editor/history.json").exists());
    Ok(())
}
