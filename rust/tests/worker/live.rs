//! Synthetic live VCI exports through the packaged CLI and actual worker pipes.
use super::harness::{Lab, Run, success};
use deifinu::hash::sha256_hex;
use serde_json::{Value, json};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

const MAIN: &str = "Panel/Screens/Main.screen.hmi.yml";
const OTHER: &str = "Panel/Screens/Other.screen.hmi.yml";
const HEADER: &str = "#Version: 2.0\nScreens:\n";
const WINDOW: &str = "    Layers:\n      Layer:\n        Items:\n          Window:\n            ObjectType: HmiScreenWindow\n            Screen: ";

struct Live {
    lab: Lab,
    project: PathBuf,
    output: PathBuf,
    keep: PathBuf,
    emit: usize,
    dependency: &'static str,
}

impl Live {
    fn new() -> Self {
        let lab = Lab::new();
        let project = lab.root().join("engineering/Test.ap21_1");
        fs::create_dir(project.parent().unwrap()).unwrap();
        fs::write(&project, "synthetic project").unwrap();
        let output = lab.root().join("result.deifinu");
        let keep = lab.root().join("kept export");
        Self {
            lab,
            project,
            output,
            keep,
            emit: 2,
            dependency: "Other",
        }
    }

    fn workspaces(&self) -> PathBuf {
        self.lab.root().join("data/workspaces")
    }

    fn run(&self, options: &[&str], mut edit: impl FnMut(&Value, &mut Value)) -> Run {
        let mut args = vec![
            "vci",
            "bundle",
            "--live",
            "--pid",
            "42",
            "--device",
            "HMI2",
            self.output.to_str().unwrap(),
        ];
        args.extend_from_slice(options);
        let result = self.lab.run(&args, |request| {
            let mut answer = match request["method"].as_str().unwrap() {
                "listPortals" => json!({"portals":[
                    {"processId":42,"mode":"WithUserInterface","projectPath":self.project}
                ]}),
                "session.attach" => {
                    let mut session = super::attached();
                    session["projectPath"] = json!(self.project);
                    session["devices"][1]["screenCount"] = json!(2);
                    session
                }
                "hmi.export" => self.export(&request["params"]),
                method => panic!("unexpected worker method {method}"),
            };
            edit(request, &mut answer);
            if answer.is_null() {
                return String::new(); // Synthetic worker exits without replying.
            }
            if request["method"] == "hmi.export" {
                let progress = json!({"id":request["id"], "progress":{"done":0,"total":1,"message":"Reading screens"}});
                format!("{progress}\n{}", success(request, answer))
            } else {
                success(request, answer)
            }
        });
        if self.workspaces().exists() {
            assert!(fs::read_dir(self.workspaces()).unwrap().next().is_none());
        }
        result
    }

    fn export(&self, params: &Value) -> Value {
        let folder = Path::new(params["workFolder"].as_str().unwrap());
        assert!(folder.is_absolute());
        let reserved = fs::canonicalize(self.lab.root())
            .unwrap()
            .join("data/workspaces");
        assert!(fs::canonicalize(folder).unwrap().starts_with(reserved));
        assert!(fs::read_dir(folder).unwrap().next().is_none());
        let requested = params["screens"].as_array().unwrap();
        let mut files = vec![];
        let mut exported = vec![];
        let window = format!("{WINDOW}{}\n", self.dependency);
        let target = format!("Panel/Screens/{}.screen.hmi.yml", self.dependency);
        let screens = [
            ("Main", MAIN, window.as_str()),
            (self.dependency, target.as_str(), ""),
        ];
        for (name, relative, extra) in screens.into_iter().take(self.emit) {
            if params["allScreens"] != true && !requested.iter().any(|n| n == name) {
                continue;
            }
            // Only the window reference is a plain scalar in numeric-name cases.
            let key = if name.parse::<u64>().is_ok() {
                format!("'{name}'")
            } else {
                name.to_owned()
            };
            let text = format!("{HEADER}  {key}:\n    ObjectType: HmiScreen\n{extra}");
            let path = folder.join(relative);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, &text).unwrap();
            files.push(
                json!({"path":relative,"bytes":text.len(),"sha256":sha256_hex(text.as_bytes())}),
            );
            exported.push(json!({"name":name,"path":relative}));
        }
        let missing: Vec<_> = requested
            .iter()
            .filter(|n| *n != "Main" && *n != self.dependency)
            .collect();
        json!({
            "deviceName":"Panel", "softwareName":"HMI2", "devicePath":"Panel",
            "availableScreens":[{"name":"Main","group":""},{"name":self.dependency,"group":""}],
            "notFound":missing, "exportedScreens":exported, "isModified":true,
            "warnings":["The project has unsaved changes."], "manifest":{"files":files}
        })
    }

    fn rejected(&self, result: &Run, code: &str) {
        result.expect(1);
        let report: Value = serde_json::from_str(&result.stdout).unwrap();
        assert_eq!(
            report,
            json!({"status":"failure","code":code,"diagnostics":[]}),
            "{}",
            result.stderr
        );
        assert!(!self.output.exists());
    }
}

#[test]
fn selected_screen_follows_dependencies_in_fresh_folders_and_keeps_the_zipped_sources() {
    let live = Live::new();
    let result = live.run(
        &[
            "--screen",
            "Main",
            "--keep-export",
            live.keep.to_str().unwrap(),
            "--zip",
            "--json",
            "--vci-only",
        ],
        |_, _| {},
    );
    result.expect(0);
    assert_eq!(result.requests.len(), 4);
    assert_eq!(
        result.requests[0],
        json!({"id":"1","method":"listPortals","params":null})
    );
    assert_eq!(
        result.requests[1],
        json!({
            "id":"2","method":"session.attach","params":{"processId":42,"projectPath":live.project}
        })
    );
    for (request, id, first, screen) in [
        (&result.requests[2], "3", true, "Main"),
        (&result.requests[3], "4", false, "Other"),
    ] {
        assert_eq!(
            *request,
            json!({"id":id, "method":"hmi.export","params":{
                "processId":42,"projectPath":live.project,"device":"HMI2","screens":[screen],
                "allScreens":false,"tags":first,"includeEmptyTagTables":false,"scripts":first,
                "workFolder":request["params"]["workFolder"]
            }})
        );
    }
    assert_ne!(
        result.requests[2]["params"]["workFolder"],
        result.requests[3]["params"]["workFolder"]
    );
    let report: Value = serde_json::from_str(&result.stdout).unwrap();
    assert_eq!(
        report,
        json!({"status":"success","destination":live.output,"graphics":null,"diagnostics":[]})
    );
    assert!(result.stderr.contains("Attaching to TIA Portal 42"));
    assert!(result.stderr.contains("1/1: Reading screens"));
    assert!(
        result
            .stderr
            .contains("Exported 2 screens of Panel (HMI2).")
    );
    assert_eq!(
        result
            .stderr
            .matches("Warning: The project has unsaved changes.")
            .count(),
        1
    );
    let mut zip = zip::ZipArchive::new(fs::File::open(&live.output).unwrap()).unwrap();
    assert!(zip.by_name("bundle.json").is_ok());
    for file in [MAIN, OTHER] {
        let mut bytes = vec![];
        zip.by_name(&format!("source/{file}"))
            .unwrap()
            .read_to_end(&mut bytes)
            .unwrap();
        assert_eq!(bytes, fs::read(live.keep.join(file)).unwrap());
    }
}

#[test]
fn unquoted_numeric_window_target_preserves_its_catalog_name_across_export_and_bundle() {
    for name in ["123", "00123"] {
        let mut live = Live::new();
        live.dependency = name;
        let result = live.run(
            &[
                "--screen",
                "Main",
                "--keep-export",
                live.keep.to_str().unwrap(),
            ],
            |_, _| {},
        );
        result.expect(0);
        assert_eq!(result.requests.len(), 4, "{name}: {}", result.stderr);
        assert_eq!(result.requests[3]["method"], "hmi.export");
        assert_eq!(result.requests[3]["params"]["screens"], json!([name]));
        let bundle: Value =
            serde_json::from_slice(&fs::read(live.output.join("bundle.json")).unwrap()).unwrap();
        assert_eq!(bundle["contents"]["screens"].as_array().unwrap().len(), 2);
        let target = format!("Panel/Screens/{name}.screen.hmi.yml");
        for root in [&live.keep, &live.output.join("source")] {
            let main = fs::read_to_string(root.join(MAIN)).unwrap();
            assert!(main.contains(&format!("Screen: {name}\n")));
            let screen = fs::read_to_string(root.join(&target)).unwrap();
            assert!(screen.contains(&format!("  '{name}':\n")));
        }
    }
}

#[test]
fn explicit_project_and_excluded_reference_skip_discovery_and_the_dependency_call() {
    let live = Live::new();
    let result = live.run(
        &[
            "--project",
            live.project.to_str().unwrap(),
            "--screen",
            "Main",
            "--exclude",
            "Other",
        ],
        |_, _| {},
    );
    result.expect(0);
    assert_eq!(result.requests.len(), 2);
    assert_eq!(result.requests[0]["method"], "session.attach");
    assert_eq!(result.requests[1]["params"]["screens"], json!(["Main"]));
    assert!(result.stdout.contains("Exported 1 screen of Panel (HMI2)."));
    assert!(live.output.join("source").join(MAIN).is_file());
    assert!(!live.output.join("source").join(OTHER).exists());
    let inventory = fs::read_to_string(live.output.join("reports/inventory.json")).unwrap();
    assert!(inventory.contains("live-compiled-device-unconfirmed"));
}

#[test]
fn whole_device_uses_all_screens_and_missing_selected_roots_publish_nothing() {
    let live = Live::new();
    let rejected = live.run(
        &[
            "--screen",
            "Main",
            "--screen",
            "Missing",
            "--keep-export",
            live.keep.to_str().unwrap(),
            "--json",
        ],
        |_, _| {},
    );
    live.rejected(&rejected, "live-export-rejected");
    assert!(
        rejected
            .stderr
            .contains("Panel has no screen named: Missing.")
    );
    assert!(!live.keep.exists());
    let result = live.run(&["--json"], |_, _| {});
    result.expect(0);
    assert_eq!(result.requests.len(), 3);
    let first = &result.requests[2]["params"];
    assert_eq!(first["allScreens"], true);
    assert_eq!(first["screens"], json!([]));
    assert!(live.output.join("source").join(MAIN).is_file());
    assert!(live.output.join("source").join(OTHER).is_file());
}

#[test]
fn whole_device_needs_at_least_one_confirmed_screen_and_reports_partial_exports() {
    let mut live = Live::new();
    live.emit = 0;
    let empty = live.run(&["--json"], |request, reply| {
        if request["method"] == "session.attach" {
            reply["devices"][1]["screenCount"] = json!(0);
        } else if request["method"] == "hmi.export" {
            reply["availableScreens"] = json!([]);
        }
    });
    live.rejected(&empty, "live-export-rejected");
    assert!(
        empty
            .stderr
            .contains("Panel exported no confirmed screens.")
    );

    live.emit = 1;
    let partial = live.run(&["--json"], |_, _| {});
    partial.expect(0);
    assert!(
        partial
            .stderr
            .contains("Selected screen exports could not be confirmed: Other.")
    );
    assert!(live.output.join("source").join(MAIN).is_file());
    assert!(!live.output.join("source").join(OTHER).exists());
}

#[test]
fn project_and_device_mismatches_stop_before_export() {
    let live = Live::new();
    for (key, value, code) in [
        (
            "projectPath",
            json!(live.lab.root().join("Other.ap21_1")),
            "live-worker-failed",
        ),
        ("devices", json!([]), "live-device-missing"),
    ] {
        let result = live.run(&["--json"], |request, answer| {
            if request["method"] == "session.attach" {
                answer[key] = value.clone();
            }
        });
        live.rejected(&result, code);
        assert_eq!(result.requests.len(), 2);
    }
}

#[test]
fn invalid_or_interrupted_second_batch_publishes_neither_export_nor_bundle() {
    let live = Live::new();
    for (fault, code) in [
        ("device", "live-export-failed"),
        ("digest", "live-export-failed"),
        ("eof", "live-worker-failed"),
    ] {
        let result = live.run(
            &[
                "--screen",
                "Main",
                "--keep-export",
                live.keep.to_str().unwrap(),
                "--json",
            ],
            |request, reply| {
                if request["id"] == "4" {
                    match fault {
                        "device" => reply["softwareName"] = json!("Another"),
                        "digest" => reply["manifest"]["files"][0]["sha256"] = json!("0".repeat(64)),
                        _ => *reply = Value::Null,
                    }
                }
            },
        );
        live.rejected(&result, code);
        assert_eq!(result.requests.len(), 4);
        assert!(!live.keep.exists());
    }
}

#[test]
fn keep_export_refuses_managed_scratch_project_paths_and_nonempty_folders() {
    let live = Live::new();
    fs::create_dir(&live.keep).unwrap();
    let notes = live.keep.join("notes.txt");
    fs::write(&notes, "original").unwrap();
    let project = live.project.parent().unwrap().join("export");
    let scratch = live.workspaces().join("export");
    for (keep, expected) in [(&scratch, 0), (&project, 2), (&live.keep, 2)] {
        let result = live.run(
            &["--keep-export", keep.to_str().unwrap(), "--json"],
            |_, _| {},
        );
        live.rejected(&result, "live-export-failed");
        assert_eq!(result.requests.len(), expected);
    }
    assert!(!scratch.exists());
    assert!(!project.exists());
    assert_eq!(fs::read_to_string(notes).unwrap(), "original");
}

#[test]
fn malformed_export_result_fields_are_protocol_errors() {
    for (row, value) in [
        ("/isModified", json!("true")),
        ("/availableScreens/0/group", json!([])),
        ("/manifest/files/0/bytes", json!("32")),
    ] {
        let live = Live::new();
        let run = live.run(&["--json"], |request, reply| {
            if request["method"] == "hmi.export" {
                *reply.pointer_mut(row).unwrap() = value.clone();
            }
        });
        live.rejected(&run, "live-worker-failed");
    }
}

#[test]
fn live_bundle_never_requests_lists_or_substitutes_editable_yaml_for_bad_compiled_lists() {
    let live = Live::new();
    let saved = live.project.parent().unwrap().join("IM/HMI/I/1/Saved");
    let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/producer-rdf");
    let catalog = "general/ChromIdentification.rdf";
    fs::create_dir_all(saved.join("general")).unwrap();
    fs::copy(
        fixture.join("project/IM/HMI/I/1/Saved").join(catalog),
        saved.join(catalog),
    )
    .unwrap();
    fs::write(
        saved.join("DownloadTask.xml"),
        r#"<DownloadTask><ProjectInfo ESProjectName="Test" ESDeviceName="HMI2"/></DownloadTask>"#,
    )
    .unwrap();
    fs::write(
        saved.join("general/textListLibrary.rdf"),
        "unsupported list catalog",
    )
    .unwrap();

    let screen = fs::read_to_string(fixture.join("text-only-screen.hmi.yml"))
        .unwrap()
        .replace("ResourceList: Mode", "ResourceList: list-17");
    let main = "Panel/Screens/Overview.screen.hmi.yml";
    let decoy = "TextLists:\n  list-17:\n    Id: 17\n    Entries:\n      Zero:\n        Value: 0\n        Text: From editable YAML\n";
    let result = live.run(
        &[
            "--project", live.project.to_str().unwrap(),
            "--screen", "Overview",
            "--compiled", saved.to_str().unwrap(),
            "--json",
        ],
        |request, response| {
            if request["method"] != "hmi.export" {
                return;
            }
            assert_eq!(
                request["params"],
                json!({
                    "processId":42,"projectPath":live.project,"device":"HMI2","screens":["Overview"],
                    "allScreens":false,"tags":true,"includeEmptyTagTables":false,"scripts":true,
                    "workFolder":request["params"]["workFolder"]
                })
            );
            let folder = Path::new(request["params"]["workFolder"].as_str().unwrap());
            let files = [(main, screen.as_str()), ("Panel/Text lists/Values.hmi.yml", decoy)]
                .map(|(relative, text)| {
                    let path = folder.join(relative);
                    fs::create_dir_all(path.parent().unwrap()).unwrap();
                    fs::write(path, text).unwrap();
                    json!({"path":relative,"bytes":text.len(),"sha256":sha256_hex(text.as_bytes())})
                });
            response["availableScreens"] = json!([{"name":"Overview","group":""}]);
            response["exportedScreens"] = json!([{"name":"Overview","path":main}]);
            response["notFound"] = json!([]);
            response["manifest"]["files"] = json!(files);
        },
    );
    result.expect(1);
    assert_eq!(result.requests.len(), 2);
    assert_eq!(result.requests[0]["method"], "session.attach");
    assert_eq!(result.requests[1]["method"], "hmi.export");
    assert!(result.stderr.contains("list-17"), "{}", result.stderr);
    let report: Value = serde_json::from_str(&result.stdout).unwrap();
    assert_eq!(report["code"], "compiled-dependencies-incomplete");
    assert_eq!(
        report["diagnostics"],
        json!([{"code":"required-text-list"}])
    );
    assert!(!live.output.exists());
}

#[test]
fn compiled_selection_is_pinned_before_discovery_and_rechecked_before_publication() {
    let live = Live::new();
    let saved = live.project.parent().unwrap().join("IM/HMI/I/1/Saved");
    let args = ["--compiled", saved.to_str().unwrap(), "--zip", "--json"];
    let missing = live.run(&args, |_, _| {});
    live.rejected(&missing, "compiled-selection-invalid");
    assert!(missing.executable.is_none());

    let catalog = saved.join("general/ChromIdentification.rdf");
    fs::create_dir_all(catalog.parent().unwrap()).unwrap();
    fs::write(&catalog, b"before").unwrap();
    let modified = fs::metadata(&catalog).unwrap().modified().unwrap();
    let changed = live.run(&args, |request, _| {
        if request["method"] == "listPortals" {
            fs::write(&catalog, b"edited").unwrap();
            fs::File::options()
                .write(true)
                .open(&catalog)
                .unwrap()
                .set_modified(modified)
                .unwrap();
        }
    });
    live.rejected(&changed, "bundle-failed");
    assert!(
        changed.stderr.contains("selected inputs changed"),
        "{}",
        changed.stderr
    );
}
