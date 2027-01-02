//! Write-intent commands run exclusively against the isolated scripted peer.
use super::harness::{Lab, Run, success};
use deifinu::hash::sha256_hex;
use serde_json::{Value, json};
use std::fs;
use std::io::Write;
use std::path::PathBuf;

const ALLOW: &str = "--allow-project-changes";
const PROBE: &str = "probe-defaults";
const DEFAULTS: &[u8] = b"{\"HmiRectangle\":{\"Width\":80,\"Height\":60}}\n";

struct Case {
    lab: Lab,
    project: PathBuf,
    output: PathBuf,
}

impl Case {
    fn new() -> Self {
        let lab = Lab::new();
        let project = lab.root().join("engineering/Example.ap21_1");
        fs::create_dir(project.parent().unwrap()).unwrap();
        fs::write(&project, b"synthetic project").unwrap();
        let output = lab.root().join("probe output");
        Self {
            lab,
            project,
            output,
        }
    }

    fn session(&self) -> Value {
        let mut session = super::attached();
        session["projectPath"] = json!(self.project);
        session["isModified"] = json!(false);
        session["warnings"] = json!([]);
        session
    }

    fn run(
        &self,
        command: &str,
        flags: &[&str],
        stdin: &[u8],
        mut script: impl FnMut(&Value) -> Option<String>,
    ) -> Run {
        let mut args = vec!["live", command, "--pid", "42", "--device", "HMI1"];
        args.extend_from_slice(flags);
        if command == PROBE {
            args.push(self.output.to_str().unwrap());
        }
        let run = self.lab.run_with_input(&args, stdin, |request| {
            script(request).unwrap_or_else(|| match request["method"].as_str().unwrap() {
                "listPortals" => success(
                    request,
                    json!({"portals": [
                        {"processId":42, "mode":"WithUserInterface", "projectPath":self.project}
                    ]}),
                ),
                "session.attach" => success(request, self.session()),
                _ => refused(request),
            })
        });
        assert_eq!(fs::read(&self.project).unwrap(), b"synthetic project");
        let workspaces = self.lab.root().join("data/workspaces");
        if command == PROBE && workspaces.exists() {
            assert!(fs::read_dir(workspaces).unwrap().next().is_none());
        }
        run
    }

    fn write_defaults(&self, request: &Value) {
        let folder = PathBuf::from(request["params"]["workFolder"].as_str().unwrap());
        let session = folder.parent().unwrap();
        let name = session.file_name().unwrap().to_str().unwrap();
        assert!(name.starts_with("session-"));
        let relative = PathBuf::from("data/workspaces").join(name).join("payload");
        assert_eq!(folder, self.lab.root().join(&relative));
        assert_eq!(
            fs::canonicalize(&folder).unwrap(),
            fs::canonicalize(self.lab.root()).unwrap().join(relative)
        );
        assert!(session.join("active.lock").is_file());
        assert!(fs::read_dir(&folder).unwrap().next().is_none());
        fs::File::create_new(folder.join("defaults.json"))
            .unwrap()
            .write_all(DEFAULTS)
            .unwrap();
    }
}

fn methods(run: &Run) -> Vec<&str> {
    run.requests
        .iter()
        .map(|r| r["method"].as_str().unwrap())
        .collect()
}

fn refused(request: &Value) -> String {
    json!({"id":request["id"],"ok":false,"error":{"code":"session_lost","message":"Lost connection."}}).to_string()
}

fn completed(request: &Value, message: &str, result: Value) -> String {
    let progress = json!({"id":request["id"],"progress":{"done":0,"total":1,"message":message}});
    format!("{progress}\n{}", success(request, result))
}

fn probe_completed(request: &Value, deleted: bool, digest: String) -> String {
    let warnings = if deleted {
        json!([])
    } else {
        json!(["Scratch screen cleanup failed."])
    };
    completed(
        request,
        "Item HmiRectangle",
        json!({
            "deviceName":"PC","softwareName":"HMI1","deviceType":"System:Device.PC",
            "screenName":"DeifinuDefaultsProbe_1","screenDeleted":deleted,
            "probed":["HmiRectangle"],"failed":["HmiScreenWindow: not allowed here"],"warnings":warnings,
            "manifest":{"files":[{"path":"defaults.json","bytes":DEFAULTS.len(),"sha256":digest}]}
        }),
    )
}

#[test]
fn both_commands_require_permission_and_only_accept_lowercase_yes_on_the_first_line() {
    let case = Case::new();
    for op in ["compile", PROBE] {
        let missing = case.run(op, &[], b"yes\n", |_| None);
        missing.expect(2);
        assert!(missing.executable.is_none());
        assert!(missing.stdout.is_empty());
        assert!(missing.stderr.contains(ALLOW));
        for answer in ["no\nyes\n", "", "YES\r\n", "\ryes\n", " \ryes\n"] {
            let declined = case.run(op, &[ALLOW], answer.as_bytes(), |_| None);
            declined.expect(1);
            assert_eq!(methods(&declined), ["listPortals"]);
            assert!(declined.stdout.contains(case.project.to_str().unwrap()));
            assert!(declined.stdout.ends_with("Type yes to continue: \r\n"));
            assert_eq!(
                declined.stderr,
                "Cancelled. The project was not changed.\r\n"
            );
        }
        let explicit = case.run(
            op,
            &[ALLOW, "--project", case.project.to_str().unwrap()],
            b"y\n",
            |_| None,
        );
        explicit.expect(1);
        assert!(explicit.executable.is_none());
        assert!(explicit.requests.is_empty());
        assert!(!case.output.exists());
    }
}

#[test]
fn compile_forwards_only_the_approved_save_choice_and_reports_the_compiler_result() {
    let case = Case::new();
    for save in [false, true] {
        let flags: &[&str] = if save { &[ALLOW, "--save"] } else { &[ALLOW] };
        let input: &[u8] = if save { b"yes" } else { b" \tyes \r\n" };
        let run = case.run("compile", flags, input, |r| {
            (r["method"] == "hmi.compile").then(|| completed(r, "Compiling HMI1", json!({
                "deviceName":"PC","softwareName":"HMI1","compiledWith":"deviceItem",
                "state":"Warning","errorCount":0,"warningCount":1,"durationMs":12345,
                "messages":[{"depth":1,"path":"Screens","state":"Warning","description":"No start screen."}],
                "messagesTruncated":false,"isModified":false,"becameModified":!save,
                "saved":save,"notSavedReason":null,"warnings":["Check compiler output."]
            })))
        });
        run.expect(0);
        assert_eq!(
            methods(&run),
            ["listPortals", "session.attach", "hmi.compile"]
        );
        assert_eq!(
            run.requests[2],
            json!({"id":"3","method":"hmi.compile","params":{
                "processId":42,"projectPath":case.project,"device":"HMI1","allowProjectChanges":true,"save":save
            }})
        );
        assert_eq!(run.stdout.contains("Then it saves the project"), save);
        assert!(
            run.stdout
                .contains("Type yes to continue: Attaching to TIA Portal 42.")
        );
        assert!(run.stdout.contains("  Compiling HMI1\r\nCompiled PC (HMI1) through its device item in 12.3 s: Warning, 0 errors, 1 warning."));
        assert!(
            run.stdout
                .contains("    Warning  Screens: No start screen.")
        );
        assert_eq!(run.stdout.contains("Compiled and saved."), save);
        assert_eq!(run.stdout.contains("Save the project in TIA Portal"), !save);
        assert!(run.stderr.contains("Warning: Check compiler output."));
        assert_eq!(
            run.stderr.contains("Compiling made the project modified."),
            !save
        );
    }
}

#[test]
fn compile_error_in_a_successful_rpc_does_not_save_or_retry() {
    let case = Case::new();
    let run =
        case.run("compile", &[ALLOW, "--save"], b"yes\n", |r| {
            (r["method"] == "hmi.compile").then(|| success(r, json!({
            "deviceName":"PC","softwareName":"HMI1","compiledWith":"device",
            "state":"Error","errorCount":1,"warningCount":0,"durationMs":1000,
            "isModified":false,"becameModified":true,"saved":false,
            "notSavedReason":"The compile reported errors, so the project was not saved."
        })))
        });
    run.expect(1);
    assert_eq!(
        methods(&run),
        ["listPortals", "session.attach", "hmi.compile"]
    );
    assert_eq!(run.requests[2]["params"]["save"], true);
    assert!(run.stdout.contains("Error, 1 error, 0 warnings."));
    assert!(!run.stdout.contains("Compiled and saved."));
    assert!(!run.stdout.contains("Save the project in TIA Portal"));
    assert!(
        run.stderr
            .contains("The compile reported errors, so the project was not saved.")
    );
}

#[test]
fn save_requires_a_reported_clean_state_and_absolute_attached_project() {
    let case = Case::new();
    let mut missing = case.session();
    missing.as_object_mut().unwrap().shift_remove("isModified");
    let mut relative = case.session();
    // Resolves to the requested project from the CLI's exchange directory.
    relative["projectPath"] = json!("../engineering/Example.ap21_1");
    for session in [missing, relative] {
        let run = case.run("compile", &[ALLOW, "--save"], b"yes\n", |r| {
            (r["method"] == "session.attach").then(|| success(r, session.clone()))
        });
        run.expect(1);
        assert_eq!(methods(&run), ["listPortals", "session.attach"]);
    }
}

#[test]
fn dirty_save_and_changed_or_ambiguous_targets_stop_at_attachment() {
    let case = Case::new();
    let mut dirty = case.session();
    dirty["isModified"] = json!(true);
    let run = case.run("compile", &[ALLOW, "--save"], b"yes\n", |r| {
        (r["method"] == "session.attach").then(|| success(r, dirty.clone()))
    });
    run.expect(1);
    assert_eq!(methods(&run), ["listPortals", "session.attach"]);
    assert!(run.stderr.contains("Error (project_modified):"));

    for (field, value) in [
        ("processId", json!(43)),
        (
            "projectPath",
            json!(case.lab.root().join("Different.ap21_1")),
        ),
        ("devices", json!([])),
        (
            "devices",
            json!([case.session()["devices"][0], case.session()["devices"][0]]),
        ),
    ] {
        let mut changed = case.session();
        changed[field] = value;
        for op in ["compile", PROBE] {
            let run = case.run(op, &[ALLOW], b"yes\n", |r| {
                (r["method"] == "session.attach").then(|| success(r, changed.clone()))
            });
            run.expect(1);
            assert_eq!(methods(&run), ["listPortals", "session.attach"]);
            assert!(!case.output.exists());
        }
    }
}

#[test]
fn unexpected_failure_after_dispatch_cannot_confirm_or_exclude_a_save() {
    let case = Case::new();
    let run = case.run("compile", &[ALLOW, "--save"], b"yes\n", |r| {
        (r["method"] == "hmi.compile").then(|| json!({
            "id":r["id"],"ok":false,"error":{"code":"internal_error","message":"Final report failed."}
        }).to_string())
    });
    run.expect(1);
    assert_eq!(
        methods(&run),
        ["listPortals", "session.attach", "hmi.compile"]
    );
    assert!(run.stderr.contains("project may already have been saved"));
    assert!(!run.stdout.contains("Compiled and saved."));
}

#[test]
fn remote_error_or_lost_reply_never_retries_or_claims_completion() {
    let case = Case::new();
    for op in ["compile", PROBE] {
        let (method, flags): (_, &[&str]) = if op == PROBE {
            ("hmi.probeDefaults", &[ALLOW])
        } else {
            ("hmi.compile", &[ALLOW, "--save"])
        };
        for lost in [false, true] {
            let run = case.run(op, flags, b"yes\n", |r| {
                (r["method"] == method).then(|| if lost { String::new() } else { refused(r) })
            });
            run.expect(1);
            assert_eq!(methods(&run), ["listPortals", "session.attach", method]);
            assert!(run.stderr.contains(if lost {
                "Error (worker_crashed):"
            } else {
                "Error (session_lost): Lost connection."
            }));
            assert!(!run.stdout.contains("Compiled and saved."));
            assert!(!run.stdout.contains("Scratch screen "));
            if op == PROBE {
                assert!(run.stderr.contains("check the project for a DeifinuDefaultsProbe screen and close it without saving."));
                assert!(!case.output.exists());
            } else if lost {
                assert!(run.stderr.contains("before retrying"), "{}", run.stderr);
            }
        }
    }
}

#[test]
fn probe_accepts_empty_output_and_reports_manifest_warnings_and_failed_screen_cleanup() {
    for deleted in [true, false] {
        let case = Case::new();
        if deleted {
            fs::create_dir(&case.output).unwrap();
        }
        let run = case.run(
            PROBE,
            &[ALLOW, "--project", case.project.to_str().unwrap()],
            b"yes\n",
            |r| {
                (r["method"] == "hmi.probeDefaults").then(|| {
                    case.write_defaults(r);
                    let digest = if deleted {
                        "0".repeat(64)
                    } else {
                        sha256_hex(DEFAULTS)
                    };
                    probe_completed(r, deleted, digest)
                })
            },
        );
        run.expect(i32::from(!deleted));
        assert_eq!(methods(&run), ["session.attach", "hmi.probeDefaults"]);
        assert_eq!(
            run.requests[1],
            json!({"id":"2","method":"hmi.probeDefaults","params":{
                "processId":42,"projectPath":case.project,"device":"HMI1","allowProjectChanges":true,
                "workFolder":run.requests[1]["params"]["workFolder"]
            }})
        );
        assert!(
            run.stdout
                .contains("  1/1: Item HmiRectangle\r\nRead 1 item type of PC (HMI1)")
        );
        assert!(
            run.stdout
                .contains(case.output.join("defaults.json").to_str().unwrap())
        );
        assert_eq!(
            run.stdout
                .contains("Scratch screen DeifinuDefaultsProbe_1 deleted."),
            deleted
        );
        assert!(
            run.stdout.ends_with(
                "The project is modified now: close it in TIA Portal without saving.\r\n"
            )
        );
        assert!(
            run.stderr
                .contains("Warning: HmiScreenWindow: not allowed here")
        );
        assert_eq!(
            run.stderr
                .contains("defaults.json: the content differs from the manifest."),
            deleted
        );
        assert_eq!(
            run.stderr
                .contains("Warning: Scratch screen cleanup failed."),
            !deleted
        );
        assert_eq!(
            fs::read(case.output.join("defaults.json")).unwrap(),
            DEFAULTS
        );
    }
}

#[test]
fn probe_rejects_reserved_workspace_output_before_worker_launch() {
    let mut case = Case::new();
    case.output = case.lab.root().join("data/workspaces/reserved");
    let run = case.run(PROBE, &[ALLOW], b"yes\n", |_| None);
    run.expect(1);
    assert!(run.executable.is_none());
    assert!(run.requests.is_empty());
    assert!(!run.stdout.contains("Type yes to continue:"));
    assert!(!case.output.exists());
}

#[test]
fn probe_never_overwrites_defaults_arriving_before_publication() {
    let case = Case::new();
    fs::create_dir(&case.output).unwrap();
    let competing = case.output.join("defaults.json");
    let run = case.run(PROBE, &[ALLOW], b"yes\n", |r| {
        (r["method"] == "hmi.probeDefaults").then(|| {
            case.write_defaults(r);
            fs::File::create_new(&competing)
                .unwrap()
                .write_all(b"concurrent")
                .unwrap();
            probe_completed(r, true, sha256_hex(DEFAULTS))
        })
    });
    run.expect(1);
    assert_eq!(
        methods(&run),
        ["listPortals", "session.attach", "hmi.probeDefaults"]
    );
    assert_eq!(fs::read(competing).unwrap(), b"concurrent");
    assert!(!run.stdout.contains("Read 1 item type"));
}

#[test]
fn probe_refuses_occupied_output_and_preserves_unrelated_files_during_failure_cleanup() {
    let case = Case::new();
    fs::create_dir(&case.output).unwrap();
    let notes = case.output.join("notes.txt");
    fs::write(&notes, "original").unwrap();
    let run = case.run(PROBE, &[ALLOW], b"yes\n", |_| None);
    run.expect(1);
    assert!(run.executable.is_none());
    assert!(run.stderr.contains("must be a new or empty folder."));
    assert_eq!(fs::read_to_string(notes).unwrap(), "original");

    for (existing, unrelated) in [(false, false), (true, false), (true, true)] {
        let case = Case::new();
        if existing {
            fs::create_dir(&case.output).unwrap();
        }
        let notes = case.output.join("notes.txt");
        let run = case.run(PROBE, &[ALLOW], b"yes\n", |r| {
            (r["method"] == "hmi.probeDefaults").then(|| {
                case.write_defaults(r);
                if unrelated {
                    fs::write(&notes, "preserve").unwrap();
                }
                refused(r)
            })
        });
        run.expect(1);
        assert_eq!(
            methods(&run),
            ["listPortals", "session.attach", "hmi.probeDefaults"]
        );
        assert!(run.stderr.contains("Error (session_lost):"));
        assert!(!case.output.join("defaults.json").exists());
        if unrelated {
            assert_eq!(fs::read_to_string(notes).unwrap(), "preserve");
        } else if existing {
            assert!(fs::read_dir(&case.output).unwrap().next().is_none());
        } else {
            assert!(!case.output.exists());
        }
    }
}
