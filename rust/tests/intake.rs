//! Project intake, inspection and initial diff through the shipping CLI.
mod support;

use serde_json::{Value, json};
use std::fs;
use std::path::Path;
use std::process::Command;

const PROJECT: &str = "Draft.deifinu";
const BENCH: &str =
    include_str!("../../tests/fixtures/screen-workspace/Demo/Runtime/Screens/Bench.screen.hmi.yml");
const DESK: &str =
    include_str!("../../tests/fixtures/screen-workspace/Demo/Runtime/Screens/Desk.screen.hmi.yml");
const BENCH_PATH: &str = "Demo/Runtime/Screens/Bench.screen.hmi.yml";
const DESK_PATH: &str = "Demo/Runtime/Screens/Desk.screen.hmi.yml";
const SCRIPT_PATH: &str = "Demo/Runtime/Screens/Desk.screen.VirtualEventModule.hmi.js";
const SCRIPT: &str = "throw new Error('Project code must not execute during intake');\r\n";
const EOL: &str = if cfg!(windows) { "\r\n" } else { "\n" };

fn call(root: &Path, args: &[&str], success: bool) -> Value {
    let cli = support::portable_cli();
    let output = Command::new(cli.path().join("deifinu-cli.exe"))
        .current_dir(root)
        .args(args)
        .output()
        .unwrap();
    assert_eq!(
        output.status.code(),
        Some(i32::from(!success)),
        "{args:?} {output:?}"
    );
    assert!(output.stderr.is_empty(), "{output:?}");
    let stdout = std::str::from_utf8(&output.stdout).unwrap();
    let line = stdout
        .strip_suffix(EOL)
        .unwrap_or_else(|| panic!("{stdout:?}"));
    assert!(!line.contains(['\r', '\n']));
    let report: Value = serde_json::from_str(line).unwrap();
    if args[0] == "vci" {
        assert_eq!(report["status"], "success");
        return report;
    }
    let command = if args[0] == "project" {
        args[..2].join(" ")
    } else {
        args[0].to_owned()
    };
    assert_eq!(report["command"], command);
    assert_eq!(report["contract"], "1.0");
    assert_eq!(report["ok"], success);
    assert_eq!(report.get("hash"), Some(&Value::Null));
    if args[0] != "diff" || !success {
        assert_eq!(report["changed"], json!([]));
    }
    if success {
        assert_eq!(report["diagnostics"], json!([]));
    } else {
        assert_eq!(report.get("data"), Some(&Value::Null));
        assert_eq!(report["diagnostics"].as_array().unwrap().len(), 1);
    }
    report
}

fn write_source(root: &Path, path: &str, data: &str) -> std::io::Result<()> {
    let file = root.join("vci").join(path);
    fs::create_dir_all(file.parent().unwrap())?;
    fs::write(file, data)
}

#[test]
fn empty_and_retained_projects_have_no_adjustment_field_or_creation_lock() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let cwd = dir.path();
    let empty = call(cwd, &["project", "create", PROJECT], true);
    assert_eq!(
        empty["data"],
        json!({"path":cwd.join(PROJECT), "name":"Draft", "screens":0})
    );
    assert!(!cwd.join(PROJECT).join(".editor/write.lock").exists());

    let source = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../examples/render-demo.deifinu")
        .canonicalize()?;
    let project = "Demo.deifinu";
    let created = call(
        cwd,
        &[
            "project",
            "create",
            project,
            "--from",
            source.to_str().unwrap(),
        ],
        true,
    );
    assert_eq!(
        created["data"],
        json!({"path":cwd.join(project), "name":"Mixer cell demo", "screens":5})
    );
    assert!(!cwd.join(project).join(".editor/write.lock").exists());
    let summary = call(cwd, &["project", "inspect", project], true);
    let data = &summary["data"];
    assert_eq!(data.get("objects"), Some(&Value::Null));
    assert_eq!(
        data["summary"],
        json!({"screens":5,"tagTables":1,"faceplates":2,"scripts":0,"lists":2,"graphics":2})
    );
    for kind in [
        "screens",
        "objects",
        "tags",
        "faceplates",
        "scripts",
        "lists",
        "graphics",
    ] {
        let report = call(cwd, &["project", "inspect", project, "--kind", kind], true);
        let inventory = &report["data"];
        assert_eq!(inventory["name"], data["name"]);
        assert_eq!(inventory.as_object().unwrap().len(), 2);
        let field = if kind == "tags" { "tagTables" } else { kind };
        if kind == "objects" {
            assert_eq!(inventory["objects"][0]["name"], "Main surface");
        } else {
            assert_eq!(
                inventory[field].as_array().unwrap().len(),
                data["summary"][field].as_u64().unwrap() as usize
            );
        }
        if kind == "screens" {
            assert_eq!(inventory["screens"], data["screens"]);
            assert_eq!(inventory["screens"][0]["hash"].as_str().unwrap().len(), 64);
        }
    }
    let missing = call(
        cwd,
        &["project", "inspect", project, "--screen", "NotHere"],
        false,
    );
    assert_eq!(missing["diagnostics"][0]["code"], "screen_not_found");
    assert_eq!(
        missing["diagnostics"][0]["message"],
        "The project has no screen named 'NotHere'."
    );
    assert_eq!(
        call(cwd, &["diff", project], true)["data"]["files"],
        json!([])
    );
    Ok(())
}

#[test]
fn malformed_metadata_returns_a_contract_diagnostic_for_inspect_and_diff() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let cwd = dir.path();
    call(cwd, &["project", "create", PROJECT], true);
    fs::write(cwd.join(PROJECT).join(".editor/project.json"), "{")?;
    for args in [&["project", "inspect", PROJECT][..], &["diff", PROJECT]] {
        let failed = call(cwd, args, false);
        assert_eq!(failed["diagnostics"][0]["code"], "invalid_json");
        assert_eq!(
            failed["diagnostics"][0]["message"],
            "Could not read the edit batch or project data as JSON."
        );
    }
    Ok(())
}

#[test]
fn rotated_child_moves_only_its_group_and_preserves_input_scripts_and_baseline()
-> anyhow::Result<()> {
    for from_bundle in [false, true] {
        let dir = tempfile::tempdir()?;
        let cwd = dir.path();
        let mut bench = BENCH
            .replace("\r\n", "\n")
            .replace("Left: 200", "Left: -300");
        if from_bundle {
            bench = format!("\u{feff}{}", bench.replace('\n', "\r\n"));
        }
        write_source(cwd, BENCH_PATH, &bench)?;
        write_source(cwd, DESK_PATH, DESK)?;
        write_source(cwd, SCRIPT_PATH, SCRIPT)?;
        write_source(
            cwd,
            "Demo/Runtime/Scripts/Shared.hmi.yml",
            "#Version: 2.0\nScriptModules: { Shared: { ScriptFile: Shared.hmi.js } }\n",
        )?;
        write_source(cwd, "Demo/Runtime/Scripts/Shared.hmi.js", SCRIPT)?;
        let from = if from_bundle {
            call(
                cwd,
                &["vci", "bundle", "vci", "Source.deifinu", "--json"],
                true,
            );
            "Source.deifinu"
        } else {
            "vci"
        };
        let report = call(cwd, &["project", "create", PROJECT, "--from", from], true);
        assert_eq!(report["data"]["screens"], 2);
        let rows = report["data"]["workspaceAdjustments"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        let adjustment = &rows[0];
        assert_eq!(adjustment["sourcePath"], BENCH_PATH);
        assert_eq!(adjustment["screen"], "Bench");
        assert_eq!(adjustment["layer"], "Layer_0");
        assert_eq!(adjustment["item"], "Assembly");
        assert_eq!(adjustment["before"]["x"], -305);
        assert_eq!(adjustment["after"]["x"], -300);
        assert_eq!(adjustment["after"]["width"], 65);
        assert_eq!(adjustment["sides"], json!(["left"]));
        assert_eq!(adjustment["becameVisible"], false);
        assert_eq!(adjustment["overlaps"], json!([]));

        let project = cwd.join(PROJECT);
        let source = project.join("source");
        let baseline = project.join(".editor/baseline/source");
        let adjusted = bench.replace("Left: -300", "Left: -295");
        assert_eq!(
            fs::read(cwd.join("vci").join(BENCH_PATH))?,
            bench.as_bytes()
        );
        if from_bundle {
            assert_eq!(
                fs::read(cwd.join("Source.deifinu/source").join(BENCH_PATH))?,
                bench.as_bytes()
            );
        }
        assert_eq!(fs::read(baseline.join(BENCH_PATH))?, bench.as_bytes());
        assert_eq!(fs::read(source.join(BENCH_PATH))?, adjusted.as_bytes());
        for (path, expected) in [
            (DESK_PATH, DESK),
            (SCRIPT_PATH, SCRIPT),
            ("Demo/Runtime/Scripts/Shared.hmi.js", SCRIPT),
        ] {
            assert_eq!(fs::read(source.join(path))?, expected.as_bytes());
            assert_eq!(fs::read(baseline.join(path))?, expected.as_bytes());
        }
        assert!(!project.join(".editor/history.json").exists());

        let scripts = call(
            cwd,
            &["project", "inspect", PROJECT, "--kind", "scripts"],
            true,
        );
        assert_eq!(
            scripts["data"]["scripts"][0]["modulePath"],
            "Demo/Runtime/Scripts/Shared.hmi.js"
        );
        let selected = call(
            cwd,
            &["project", "inspect", PROJECT, "--screen", "Bench"],
            true,
        );
        let objects = selected["data"]["objects"].as_array().unwrap();
        let group = objects
            .iter()
            .find(|row| row["name"] == "Assembly")
            .unwrap();
        let child = objects
            .iter()
            .find(|row| row["name"] == "Indicator")
            .unwrap();
        assert_eq!(child["parentId"], group["id"]);
        assert_eq!(child["geometry"]["kind"], "polygon");
        assert_eq!(child["geometry"]["x"], -300);
        let diff = call(cwd, &["diff", PROJECT], true);
        assert_eq!(diff["changed"], json!([format!("source/{BENCH_PATH}")]));
        let file = &diff["data"]["files"][0];
        assert_eq!(file["status"], "modified");
        assert_ne!(file["beforeHash"], file["afterHash"]);
        assert_eq!(
            file["lines"],
            json!({"firstLine":26,"before":["            Left: -300"],"after":["            Left: -295"],"truncated":false})
        );
        assert_eq!(
            call(cwd, &["diff", PROJECT, "--screen", "Desk"], true)["changed"],
            json!([])
        );
        assert_eq!(fs::read(source.join(BENCH_PATH))?, adjusted.as_bytes());

        fs::rename(source.join(SCRIPT_PATH), cwd.join("removed.js"))?;
        let missing = call(cwd, &["diff", PROJECT, "--screen", "Desk"], true);
        assert_eq!(missing["changed"], json!([format!("source/{SCRIPT_PATH}")]));
        let removed = &missing["data"]["files"][0];
        assert_eq!(removed["status"], "removed");
        assert_eq!(removed.get("afterHash"), Some(&Value::Null));
        assert_eq!(removed.get("lines"), Some(&Value::Null));
    }
    Ok(())
}

#[test]
fn ambiguous_dynamic_and_oversized_items_refuse_the_whole_project() -> anyhow::Result<()> {
    let outside = BENCH.replace("Left: 5 #", "Left: 700 #");
    for (invalid, reason) in [
        (
            outside.replace("Indicator:", "Plate:"),
            "Plate is ambiguous in layer Layer_0.",
        ),
        (
            outside.replace(
                "BackColor:",
                "Dynamics: { Track: { Property: Left } }\n            BackColor:",
            ),
            "Plate has a dynamic Left binding.",
        ),
        (
            BENCH.replace("Width: 294", "Width: 901"),
            "Plate cannot fit inside the target area with a whole-pixel translation.",
        ),
    ] {
        let dir = tempfile::tempdir()?;
        let cwd = dir.path();
        let earlier = BENCH
            .replace("Bench:", "A:")
            .replace("Left: 200", "Left: -300");
        let first = "Demo/Runtime/Screens/A.screen.hmi.yml";
        write_source(cwd, first, &earlier)?;
        write_source(cwd, BENCH_PATH, &invalid)?;
        let failed = call(cwd, &["project", "create", PROJECT, "--from", "vci"], false);
        assert_eq!(
            failed["diagnostics"],
            json!([{
                "severity":"error", "code":"workspace_intake_failed", "message":format!("{BENCH_PATH} (Bench) — {reason}"),
                "screen":null,"item":null,"property":null,"value":null,"suggestion":null
            }])
        );
        assert_eq!(fs::read_dir(cwd)?.count(), 1);
        assert_eq!(fs::read(cwd.join("vci").join(first))?, earlier.as_bytes());
        assert_eq!(
            fs::read(cwd.join("vci").join(BENCH_PATH))?,
            invalid.as_bytes()
        );
    }
    Ok(())
}
