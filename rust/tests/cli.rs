mod support;
use deifinu::bundle::Document;
use serde_json::{Value, json};
use std::fs;
use std::path::Path;
use std::process::{Command, Output};

fn run(cwd: &Path, args: &[&str], expected: i32) -> Output {
    let cli = support::portable_cli();
    let output = Command::new(cli.path().join("deifinu-cli.exe"))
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
fn rejected_option_forms_cannot_dispatch_or_create_output() {
    let dir = tempfile::tempdir().unwrap();
    for args in [
        &["project", "create", "Test.deifinu", "--from=source"][..],
        &["edit", "apply", "Test.deifinu", "--ops=ops.json"],
        &["project", "inspect", "--screen", "S", "Test.deifinu"],
        &["vci", "inventory", "--json", "source"],
        &["faceplates", "list", "  "],
        &[
            "faceplates",
            "inspect",
            "store",
            "saved",
            "--type",
            "A",
            "--type",
            "B",
        ],
        &[
            "faceplates",
            "register",
            "store",
            "saved",
            "--review",
            "bad",
        ],
        &[
            "tia",
            "readiness",
            "Demo",
            "--workspace",
            "src",
            "--device",
            "HMI",
        ],
        &["tia", "verify", "a.txt", "--actual", "b.txt"],
        &["check", "--", "source"],
    ] {
        run(dir.path(), args, 2);
    }
    assert!(fs::read_dir(dir.path()).unwrap().next().is_none());
}

#[test]
fn global_help_and_usage_errors_follow_the_managed_stream_contract() {
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path();
    let help = run(cwd, &["--help"], 0);
    assert!(help.stdout.starts_with(b"Usage:\n  deifinu-cli doctor"));
    assert!(help.stderr.is_empty());
    for args in [["-h"], ["help"]] {
        let output = run(cwd, &args, 0);
        assert_eq!(output.stdout, help.stdout);
        assert!(output.stderr.is_empty());
    }
    for args in [
        &[][..],
        &["--version"],
        &["-V"],
        &["help", "doctor"],
        &["doctor", "--help"],
        &["vci", "help"],
        &["unknown"],
    ] {
        let output = run(cwd, args, 2);
        assert_eq!(output.stderr, help.stdout, "{args:?}");
        assert!(output.stdout.is_empty());
    }
    let failure = run(cwd, &["vci", "bundle", "--json"], 2);
    assert_eq!(failure.stderr, help.stdout);
    assert_eq!(
        json_result(failure),
        json!({"status":"usageError","code":"invalid-arguments","diagnostics":[]})
    );
    assert!(fs::read_dir(cwd).unwrap().next().is_none());
}

#[test]
fn malformed_editor_commands_emit_one_structured_error_without_usage_text() {
    let dir = tempfile::tempdir().unwrap();
    for (args, name, message) in [
        (
            &["describe", "item-type"][..],
            "describe item-type",
            "Use describe item-type <VCI-object-type>.",
        ),
        (
            &["project", "inspect", "Lab", "--kind", "other"],
            "project inspect",
            "Invalid arguments for project inspect. See deifinu-cli --help.",
        ),
        (
            &["check", "--help"],
            "check",
            "Invalid arguments for check. See deifinu-cli --help.",
        ),
    ] {
        let output = run(dir.path(), args, 2);
        assert!(output.stderr.is_empty(), "{args:?}");
        assert_eq!(
            json_result(output),
            json!({
                "contract":"1.0","command":name,"ok":false,"changed":[],"hash":null,"data":null,
                "diagnostics":[{
                    "severity":"error","code":"invalid_arguments","message":message,
                    "screen":null,"item":null,"property":null,"value":null,"suggestion":null
                }]
            })
        );
    }
    assert!(fs::read_dir(dir.path()).unwrap().next().is_none());
}

#[test]
fn malformed_screen_and_tia_commands_preserve_their_own_diagnostic_fields() {
    let dir = tempfile::tempdir().unwrap();
    for (args, fields) in [
        (
            ["edit", "screen-file"],
            &["screen", "item", "property", "value", "suggestion"][..],
        ),
        (["tia", "plan"], &["sourcePath"][..]),
        (
            ["tia", "verify"],
            &[
                "screen",
                "sourcePath",
                "path",
                "item",
                "property",
                "language",
                "expected",
                "actual",
            ][..],
        ),
    ] {
        let output = run(dir.path(), &args, 2);
        assert!(output.stderr.is_empty());
        let report = json_result(output);
        assert_eq!(report["command"], args.join(" "));
        assert_eq!(
            report.get("data"),
            if args[0] == "edit" {
                None
            } else {
                Some(&Value::Null)
            }
        );
        let diagnostic = &report["diagnostics"][0];
        assert_eq!(diagnostic["severity"], "error");
        assert_eq!(diagnostic["code"], "invalid_arguments");
        assert!(diagnostic["message"].as_str().unwrap().starts_with("Use "));
        assert_eq!(diagnostic.as_object().unwrap().len(), fields.len() + 3);
        for field in fields {
            assert_eq!(
                diagnostic.get(*field),
                Some(&Value::Null),
                "{args:?} {field}"
            );
        }
    }
    assert!(fs::read_dir(dir.path()).unwrap().next().is_none());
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
fn missing_worker_and_unrecognized_legacy_capture_fail_without_writes() {
    let dir = tempfile::tempdir().unwrap();
    let capture = [
        "live",
        "capture",
        "--pid",
        "17",
        "--project",
        "Demo.ap21_1",
        "--device",
        "Device",
        "--software",
        "Panel",
        "--output",
        "Read.deifinu",
    ];
    let worker = run(dir.path(), &["worker", "ping"], 1);
    assert!(worker.stdout.is_empty());
    #[cfg(windows)]
    {
        let error = String::from_utf8_lossy(&worker.stderr);
        assert!(
            error.starts_with("Error (worker_crashed): Could not prepare the worker:"),
            "{error}"
        );
        assert!(error.contains("The bundled worker directory"));
    }
    #[cfg(not(windows))]
    assert!(String::from_utf8_lossy(&worker.stderr).contains("unavailable"));
    {
        let args = &capture[..];
        let rejected = run(dir.path(), args, 2);
        assert!(rejected.stdout.is_empty());
        assert!(rejected.stderr.starts_with(b"Usage:"));
        assert!(fs::read_dir(dir.path()).unwrap().next().is_none());
    }
}

#[test]
fn offline_candidate_rejects_render_without_publishing() {
    let dir = tempfile::tempdir().unwrap();
    let args = ["render", "bundle", "--screen", "Main", "--out", "main.png"];
    let rejected = run(dir.path(), &args, 1);
    assert!(rejected.stderr.is_empty());
    let report = json_result(rejected);
    assert_eq!(report["command"], "render");
    assert_eq!(report["ok"], false);
    assert_eq!(report["diagnostics"][0]["code"], "renderer_unavailable");
    assert_eq!(report["changed"], json!([]));
    assert!(fs::read_dir(dir.path()).unwrap().next().is_none());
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
    let readiness = || {
        let project = deifinu::editor::Project::open(&path).unwrap();
        let workspace = deifinu::vci::Workspace::read(&root.join("export")).unwrap();
        project.readiness(&workspace, "Device").unwrap()
    };
    let report = readiness();
    assert_eq!(report["advisoryOnly"], true);
    assert_eq!(report["screens"][0]["status"], "unchanged");
    fs::write(&file, source.replace("640", "800")).unwrap();
    assert_eq!(readiness()["screens"][0]["status"], "blocked");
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
    let nested = format!("{saved}/registry");
    inspect(&nested, 1);
    inspect("Project/registry", 0);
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
                "--review",
                token,
                "--type",
                selection,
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
    for dest in ["registry", "other", "Project/registry", &nested] {
        assert!(!cwd.join(dest).exists());
    }
    fs::write(task, original)?;
    let result = register("registry", "Outer_V_1_0", 0);
    assert!(
        String::from_utf8_lossy(&result.stdout)
            .contains("Registry registry: 2 added, 0 already present, 0 conflicts.")
    );
    assert_ne!(
        json_result(inspect("registry", 0))["review"]["token"],
        token
    );
    register("registry", "Outer_V_1_0", 1);
    Ok(())
}
