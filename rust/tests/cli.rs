use deifinu::bundle::Document;
use serde_json::{Value, json};
use std::fs;
use std::path::Path;
use std::process::{Command, Output};

fn run(cwd: &Path, args: &[&str], expected: i32) -> Output {
    let output = Command::new(env!("CARGO_BIN_EXE_deifinu-cli"))
        .current_dir(cwd)
        .args(args)
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(expected), "{args:?} {output:?}");
    output
}

fn json_result(output: Output) -> Value {
    assert_eq!(output.stdout.first(), Some(&b'{'));
    serde_json::from_slice(&output.stdout).unwrap()
}

fn workspace(root: &Path) {
    fs::create_dir_all(root.join("source/Device/Screens")).unwrap();
    for name in ["Overview", "Detail"] {
        let path = root.join(format!("source/Device/Screens/{name}.screen.hmi.yml"));
        fs::write(path,format!("#Version: 2.0\nScreens:\n  {name}:\n    Width: 320\n    Height: 240\n    Custom: SyntheticContent\n")).unwrap();
    }
}

#[test]
fn usage_and_doctor_have_stable_exit_codes_and_streams() {
    let cwd = tempfile::tempdir().unwrap();
    let help = run(cwd.path(), &["--help"], 0);
    assert!(help.stderr.is_empty());
    assert!(String::from_utf8_lossy(&help.stdout).contains("doctor"));
    let invalid = run(cwd.path(), &["unknown-command"], 2);
    assert!(invalid.stdout.is_empty());
    assert!(!invalid.stderr.is_empty());
    let report = json_result(run(cwd.path(), &["doctor", "--json"], 0));
    assert!(
        report["checks"]
            .as_array()
            .unwrap()
            .iter()
            .any(|check| check["id"] == "editor" && check["status"] == "pass")
    );
    let report = json_result(run(cwd.path(), &["render", "bad.deifinu"], 2));
    assert_eq!(report["ok"], false);
    assert_eq!(report["diagnostics"][0]["code"], "invalid_arguments");
    #[cfg(not(windows))]
    assert!(run(cwd.path(), &["worker", "ping"], 1).stdout.is_empty());
}

#[test]
fn probes_saved_graphics_without_a_windows_worker() {
    let cwd = Path::new(env!("CARGO_MANIFEST_DIR"));
    let saved = "../tests/fixtures/producer-rdf/project/IM/HMI/I/1/Saved";
    let result = run(cwd, &["graphics", "probe", saved], 0);
    let report = String::from_utf8(result.stdout).unwrap();
    assert!(report.contains("Device: I/1"));
    assert!(report.contains("Reader: Native RDF"));
    assert!(report.contains("Images: 1"));
    assert!(report.contains("Images skipped: 0"));
    let failure = run(cwd, &["graphics", "probe", "missing/Saved"], 1);
    assert!(failure.stdout.is_empty());
    assert!(String::from_utf8_lossy(&failure.stderr).contains("Error probing compiled graphics"));
}

#[test]
fn inventories_and_exports_single_screen_folder_and_archive() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    workspace(dir);
    let summary = json_result(run(dir, &["vci", "inventory", "source", "--json"], 0));
    assert_eq!(summary["inventory"]["screens"], 2);
    assert_eq!(summary["diagnostics"], json!([]));
    assert!(!summary.to_string().contains("SyntheticContent"));
    for (name, archive) in [("Łódź.deifinu", false), ("Zürich.deifinu", true)] {
        let mut args = vec![
            "vci",
            "bundle",
            "source",
            name,
            "--screen",
            "Overview",
            "--json",
            "--vci-only",
        ];
        if archive {
            args.push("--zip");
        }
        let output = run(dir, &args, 0);
        assert!(output.stderr.is_empty());
        let reply = json_result(output);
        assert_eq!(reply["status"], "success");
        let destination = Path::new(reply["destination"].as_str().unwrap());
        assert!(destination.is_absolute());
        assert_eq!(
            destination.canonicalize().unwrap(),
            dir.join(name).canonicalize().unwrap()
        );
        assert_eq!(reply["graphics"], Value::Null);
        let document = Document::open(&dir.join(name)).unwrap();
        assert_eq!(document.screens.len(), 1);
        assert_eq!(document.screens[0]["name"], "Overview");
        let failure = json_result(run(dir, &args, 1));
        assert_eq!(
            failure,
            json!({"status":"failure","code":"bundle-failed","diagnostics":[]})
        );
    }
}

#[test]
fn invalid_options_and_missing_inputs_return_one_json_error_without_publishing() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    workspace(dir);
    for extras in [
        vec!["--compiled", "Saved", "--vci-only"],
        vec!["--exclude", "Overview"],
        vec!["--screen"],
    ] {
        let mut args = vec!["vci", "bundle", "source", "bundle", "--json"];
        args.extend(extras);
        let result = run(dir, &args, 2);
        assert!(!result.stderr.is_empty());
        assert_eq!(
            json_result(result),
            json!({"status":"usageError","code":"invalid-arguments","diagnostics":[]})
        );
    }
    let result = run(
        dir,
        &[
            "vci",
            "bundle",
            "source",
            "bundle",
            "--json",
            "--compiled",
            "Saved",
        ],
        1,
    );
    assert_eq!(json_result(result)["status"], "failure");
    assert!(!dir.join("bundle").exists());
    let result = run(dir, &["vci", "inventory", "missing"], 1);
    assert!(result.stdout.is_empty());
}

#[test]
fn selects_a_definition_then_embeds_it_in_a_viewable_bundle() {
    let temp = tempfile::tempdir().unwrap();
    let dir = temp.path();
    let source = dir.join("source");
    fs::create_dir(&source).unwrap();
    fs::write(source.join("Demo.screen.hmi.yml"),"#Version: 2.0\nScreens:
  Demo:
    Width: 100
    Height: 100
    Layers:
      Base:
        Items:
          Motor: { ObjectType: HmiFaceplateContainer, Width: 70, Height: 50, ContainedType: Motor_V_1_0 }
").unwrap();
    let folder = dir.join("capture/Motor/v1.0");
    fs::create_dir_all(&folder).unwrap();
    fs::write(
        folder.join("Motor.json"),
        r#"{"type":"Motor","version":"1.0","compiledName":"Motor_V_1_0"}"#,
    )
    .unwrap();
    run(dir, &["faceplates", "add", "registry", "capture"], 0);
    let list = json_result(run(dir, &["faceplates", "list", "registry", "--json"], 0));
    let hash = list["entries"][0]["contentHash"].as_str().unwrap();
    run(
        dir,
        &["faceplates", "select", "registry", "Motor_V_1_0", hash],
        0,
    );
    run(
        dir,
        &[
            "vci",
            "bundle",
            "source",
            "bundle",
            "--registry",
            "registry",
        ],
        0,
    );
    let doc = Document::open(&dir.join("bundle")).unwrap();
    assert_eq!(doc.definitions.len(), 1);
    assert_eq!(
        doc.manifest["contents"]["faceplates"][0]["contentHash"],
        hash
    );
}

#[test]
fn renders_png_with_visible_layout_issues_and_refuses_to_replace_either_file() {
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path();
    fs::create_dir(cwd.join("source")).unwrap();
    fs::write(
        cwd.join("source/Main.screen.hmi.yml"),
        "#Version: 2.0
Screens:
  Main:
    Width: 160
    Height: 90
    Layers:
      Base:
        Items:
          A: {ObjectType: HmiRectangle, Left: 0, Top: 10, Width: 20, Height: 20}
          B: {ObjectType: HmiButton, Left: 15, Top: 15, Width: 60, Height: 25}
          Outside: {ObjectType: HmiRectangle, Left: 150, Width: 30, Height: 25}
          Hidden: {ObjectType: HmiRectangle, Visible: false, Width: 500, Height: 500}
",
    )
    .unwrap();
    run(cwd, &["vci", "bundle", "source", "bundle"], 0);
    let args = ["render", "bundle", "--screen", "Main", "--out", "main.png"];
    let result = json_result(run(cwd, &args, 0));
    assert_eq!(result["ok"], true);
    assert_eq!(result["command"], "render");
    assert_eq!(result["changed"].as_array().unwrap().len(), 2);
    let image = cwd.join("main.png");
    let report = cwd.join("main.layout.json");
    let bytes = fs::read(&image).unwrap();
    assert_eq!(&bytes[..8], b"\x89PNG\r\n\x1a\n");
    assert_eq!(&bytes[16..20], &160u32.to_be_bytes());
    assert_eq!(&bytes[20..24], &90u32.to_be_bytes());
    let saved = fs::read(&report).unwrap();
    let layout: Value = serde_json::from_slice(&saved).unwrap();
    assert_eq!(layout["screen"]["name"], "Main");
    assert_eq!(layout["screen"]["width"], 160);
    assert_eq!(layout["screen"]["height"], 90);
    let issues = layout["issues"].as_array().unwrap();
    assert_eq!(issues.len(), 2);
    assert!(
        issues
            .iter()
            .any(|issue| issue["code"] == "outside_screen" && issue["object"]["name"] == "Outside")
    );
    assert!(issues.iter().any(|issue| issue["code"] == "overlap"
        && issue["objects"][0]["name"] == "A"
        && issue["objects"][1]["name"] == "B"));
    assert_eq!(layout["overlapsTruncated"], false);
    assert_eq!(json_result(run(cwd, &args, 1))["ok"], false);
    assert_eq!(fs::read(&image).unwrap(), bytes);
    fs::remove_file(&image).unwrap();
    assert_eq!(json_result(run(cwd, &args, 1))["ok"], false);
    assert_eq!(fs::read(&report).unwrap(), saved);
    assert!(!image.exists());
}

#[test]
fn live_capture_requires_an_explicit_pair_and_never_replaces_output() {
    let dir = tempfile::tempdir().unwrap();
    let destination = dir.path().join("Read.deifinu");
    fs::write(&destination, b"existing").unwrap();
    let mut args = vec![
        "live",
        "capture",
        "--pid",
        "17",
        "--project",
        "Demo.ap21_1",
        "--device",
        "Device",
        "--output",
        "Read.deifinu",
    ];
    run(dir.path(), &args, 2);
    args.extend(["--software", "Panel"]);
    let rejected = run(dir.path(), &args, 1);
    assert!(String::from_utf8_lossy(&rejected.stderr).contains("new .deifinu ZIP"));
    assert_eq!(fs::read(destination).unwrap(), b"existing");
    args[9] = "New.deifinu";
    let rejected = run(dir.path(), &args, 1);
    assert!(String::from_utf8_lossy(&rejected.stderr).contains("absolute path"));
    assert!(!dir.path().join("New.deifinu").exists());
}

#[test]
fn offline_readiness_reports_target_drift_without_publishing() {
    let dir = tempfile::tempdir().unwrap();
    // macOS can expose its temporary directory through the /var symlink.
    // Use the physical path that the CLI sees as its working directory.
    let root = &dir.path().canonicalize().unwrap();
    let file = root.join("export/Device/Screens/Main.screen.hmi.yml");
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    let source = "#Version: 2.0\n#DirectExport\nScreens:\n  Main:\n    ObjectType: HmiScreen\n    Width: 640\n    Height: 480\n";
    fs::write(&file, source).unwrap();
    run(
        root,
        &["project", "create", "Check.deifinu", "--from", "export"],
        0,
    );
    let path = root.join("Check.deifinu");
    let before = deifinu::editor::Project::open(&path).unwrap().revision();
    let args = [
        "tia",
        "readiness",
        "Check.deifinu",
        "--workspace",
        "export",
        "--device",
        "Device",
    ];
    let result = json_result(run(root, &args, 0));
    assert_eq!(result["command"], "tia readiness");
    assert_eq!(result["data"]["advisoryOnly"], true);
    assert_eq!(result["data"]["screens"][0]["status"], "unchanged");
    fs::write(&file, source.replace("640", "800")).unwrap();
    let blocked = json_result(run(root, &args, 1));
    assert_eq!(blocked["ok"], false);
    assert_eq!(blocked["data"]["screens"][0]["status"], "blocked");
    assert_eq!(blocked["changed"], json!([]));
    assert_eq!(
        deifinu::editor::Project::open(&path).unwrap().revision(),
        before
    );
    assert!(fs::read_to_string(file).unwrap().contains("800"));
}

#[test]
fn confirmed_offline_bundle_reopens_with_compiled_resources() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../tests/fixtures/producer-rdf")
        .canonicalize()?;
    let saved = fixture.join("project/IM/HMI/I/1/Saved");
    let ws = fixture.join("workspace");
    let mut args = vec![
        "vci",
        "bundle",
        ws.to_str().unwrap(),
        "test.deifinu",
        "--zip",
        "--compiled",
        saved.to_str().unwrap(),
        "--json",
    ];
    assert_eq!(json_result(run(dir.path(), &args, 1))["status"], "failure");
    let output = dir.path().join("test.deifinu");
    assert!(!output.exists());
    args.push("--confirm-unverified-compiled");
    let result = json_result(run(dir.path(), &args, 0));
    assert_eq!(result["graphics"]["written"], 1);
    assert_eq!(result["graphics"]["lists"]["textLists"], 1);
    assert_eq!(result["graphics"]["lists"]["graphicLists"], 1);
    let doc = Document::open(&output)?;
    assert!(doc.files.contains_key("lists/index.json"));
    assert!(doc.graphics.contains_key("Marker"));
    Ok(())
}

#[test]
fn saved_review_is_read_only_and_bound_to_inputs_selection_and_destination() -> anyhow::Result<()> {
    fn copy(src: &Path, dst: &Path) -> anyhow::Result<()> {
        fs::create_dir_all(dst)?;
        for entry in fs::read_dir(src)? {
            let item = entry?;
            let path = dst.join(item.file_name());
            if item.file_type()?.is_dir() {
                copy(&item.path(), &path)?;
            } else {
                fs::copy(item.path(), path)?;
            }
        }
        Ok(())
    }
    let dir = tempfile::tempdir()?;
    let cwd = dir.path().canonicalize()?;
    let saved = "Project/IM/HMI/I/1/Saved";
    copy(
        &Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../tests/fixtures/producer-rdf/project/IM/HMI/I/1/Saved"),
        &cwd.join(saved),
    )?;
    let inspect = |dest: &str, status| {
        run(
            &cwd,
            &[
                "faceplates",
                "inspect",
                dest,
                saved,
                "--type",
                "Outer_V_1_0",
                "--json",
            ],
            status,
        )
    };
    inspect("Project/registry", 1);
    let response = json_result(inspect("registry", 0));
    let token = response["review"]["token"].as_str().unwrap();
    assert_eq!(
        response["review"]["definitions"].as_array().unwrap().len(),
        2
    );
    let register = |dest: &str, selection: &str, status| {
        run(
            &cwd,
            &[
                "faceplates",
                "register",
                dest,
                saved,
                "--type",
                selection,
                "--review",
                token,
                "--json",
            ],
            status,
        )
    };
    register("registry", "Inner_V_1_0", 1);
    register("other", "Outer_V_1_0", 1);
    let task = cwd.join(saved).join("DownloadTask.xml");
    let original = fs::read_to_string(&task)?;
    fs::write(&task, format!("{original}\n"))?;
    register("registry", "Outer_V_1_0", 1);
    for dest in ["registry", "other", "Project/registry"] {
        assert!(!cwd.join(dest).exists());
    }
    fs::write(task, original)?;
    let result = json_result(register("registry", "Outer_V_1_0", 0));
    assert_eq!(result["added"], 2);
    assert_ne!(
        json_result(inspect("registry", 0))["review"]["token"],
        token
    );
    register("registry", "Outer_V_1_0", 1);
    Ok(())
}
