use super::*;

const FILE: &str = "Panel/Unified/Screens/Area/Overview.screen.hmi.yml";
const SOURCE: &str = "#Version: 2.0\n#DirectExport\nScreens:\n  Overview:\n    ObjectType: HmiScreen\n    Width: 640\n    Height: 480\n";

fn simulate(edit: impl FnMut(&str, &mut Value, &Path)) -> Result<Capture> {
    let dir = tempfile::tempdir()?;
    simulate_in(dir.path().canonicalize()?, true, edit)
}

fn simulate_in(
    root: PathBuf,
    include_saved: bool,
    mut edit: impl FnMut(&str, &mut Value, &Path),
) -> Result<Capture> {
    let project = root.join("Demo.ap21_1");
    fs::write(&project, "synthetic")?;
    let work = root.join("export");
    fs::create_dir_all(&work)?;
    let target = Target {
        pid: 23,
        project: &project,
        device: "Panel",
        software: "Unified",
        include_saved,
    };
    let id = uuid::Uuid::new_v4().to_string();
    let mut calls = Vec::new();
    let result = read_session(&target, root.clone(), &work, |method, params, _| {
        calls.push(method.to_owned());
        let mut reply = match method {
            "session.attach" => {
                assert_eq!(params, json!({"processId":23,"projectPath":project}));
                json!({"workerAttachmentId":id,"processId":23,"projectPath":project,"isModified":true,
                "warnings":["Unsaved"],"devices":[{"deviceName":"Panel","softwareName":"Unified","screenCount":1,"isPcStation":true}]})
            }
            "hmi.export" => {
                assert_eq!(
                    params,
                    json!({"device":"Panel","processId":23,"projectPath":project,"screens":[],"allScreens":true,
                    "scripts":true,"tags":true,"includeEmptyTagTables":false,"workFolder":work})
                );
                let out = work.join(FILE);
                fs::create_dir_all(out.parent().unwrap())?;
                fs::write(out, SOURCE)?;
                json!({"deviceName":"Panel","softwareName":"Unified","devicePath":"Panel/Unified",
                    "availableScreens":[{"name":"Overview","group":"Area"}],"exportedScreens":[{"name":"Overview","path":FILE}],
                    "notFound":[],"isModified":true,"warnings":["Unsaved","Check language"],
                    "manifest":{"files":[{"path":FILE,"bytes":SOURCE.len(),"sha256":crate::hash::sha256_hex(SOURCE.as_bytes())}]}})
            }
            "session.detach" => {
                assert_eq!(params, json!({"workerAttachmentId":id}));
                json!({"workerAttachmentId":id,"confirmed":true})
            }
            _ => panic!("Unexpected worker request"),
        };
        edit(method, &mut reply, &work);
        if let Some(message) = reply["error"].as_str() {
            bail!("{message}");
        }
        Ok(reply)
    });
    assert!(
        calls == ["session.attach", "hmi.export", "session.detach"]
            || calls == ["session.attach", "session.detach"]
    );
    result
}

#[test]
fn captured_screen_builds_after_the_worker_and_folder_are_gone() -> Result<()> {
    let capture = simulate(|_, _, _| {})?;
    let warnings = capture.report["warnings"].as_array().unwrap();
    assert_eq!(warnings[0], "Unsaved");
    assert_eq!(warnings[1], "Check language");
    assert!(warnings[2].as_str().unwrap().starts_with("VCI only."));
    assert!(capture.report["compiled"].is_null());
    assert_eq!(capture.report["isModified"], true);
    let bundle = capture.workspace.build(&[], &[])?;
    assert_eq!(bundle.files[&format!("source/{FILE}")], SOURCE.as_bytes());
    let inventory: Value = serde_json::from_slice(&bundle.files["reports/inventory.json"])?;
    assert!(
        inventory["diagnostics"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d["code"] == "live-compiled-device-unconfirmed")
    );
    let doc = crate::bundle::Document::from_files(bundle.files)?;
    assert_eq!(doc.screens[0]["name"], "Overview");
    assert!(doc.manifest["source"]["project"].is_null());
    Ok(())
}

#[test]
fn attachment_device_and_detachment_must_match() {
    for case in 0..6 {
        let result = simulate(|method, v, _| match (case, method) {
            (0, "session.attach") => v["processId"] = json!(24),
            (1, "session.attach") => v["projectPath"] = json!("Other.ap21_1"),
            (2, "session.attach") => v["devices"][0]["softwareName"] = json!("Other"),
            (3, "session.attach") => v["devices"] = json!([v["devices"][0], v["devices"][0]]),
            (4, "session.detach") => v["confirmed"] = json!(false),
            (5, "session.detach") => {
                v["workerAttachmentId"] = json!(uuid::Uuid::new_v4().to_string())
            }
            (_, "hmi.export") if case < 4 => panic!("Read after selection changed"),
            _ => (),
        });
        assert!(result.is_err(), "case {case}");
    }
}

#[test]
fn rejects_partial_ambiguous_misreported_or_modified_captures() {
    for case in 0..14 {
        let result = simulate(|method, v, work| {
            if method != "hmi.export" {
                return;
            }
            match case {
                0 => v["devicePath"] = json!("Panel"),
                1 => v["deviceName"] = json!("Other"),
                2 => v["notFound"] = json!(["Overview"]),
                3 => v["exportedScreens"] = json!([]),
                4 => v["availableScreens"][0]["group"] = json!("Other"),
                5 => v["manifest"]["files"][0]["bytes"] = json!(u64::MAX),
                6 => v["manifest"]["files"][0]["path"] = json!("Panel/Unified/../unexpected"),
                7 => {
                    v["manifest"]["files"] =
                        json!([v["manifest"]["files"][0], v["manifest"]["files"][0]])
                }
                8 => v["manifest"]["files"][0]["sha256"] = json!("wrong"),
                9 => fs::write(work.join("extra"), b"extra").unwrap(),
                10 => fs::remove_file(work.join(FILE)).unwrap(),
                11 => fs::write(work.join(FILE), SOURCE.replace("Overview", "Fake")).unwrap(),
                12 => {
                    v["availableScreens"][0]["name"] = json!("Other");
                    v["exportedScreens"][0]["name"] = json!("Other");
                }
                13 => {
                    let extra = "Panel/Unified/Screens/Invalid.screen.hmi.yml";
                    fs::write(work.join(extra), b"bad").unwrap();
                    v["manifest"]["files"].as_array_mut().unwrap().push(json!({
                        "path":extra,"bytes":3,"sha256":crate::hash::sha256_hex(b"bad")
                    }));
                }
                _ => unreachable!(),
            }
        });
        assert!(result.is_err(), "case {case}");
    }
}

#[cfg(unix)]
#[test]
fn never_follows_work_folder_links() {
    assert!(
        simulate(|method, _, work| if method == "hmi.export" {
            std::os::unix::fs::symlink(work, work.join("again")).unwrap();
        })
        .is_err()
    );
}

#[test]
fn export_error_survives_cleanup_after_worker_has_detached() {
    let result = simulate(|method, reply, _| match method {
        "hmi.export" => *reply = json!({"error":"Access denied"}),
        "session.detach" => *reply = json!({"error":"Session lost"}),
        _ => (),
    });
    let message = result.err().unwrap().to_string();
    assert!(message.starts_with("Access denied"), "{message}");
    assert!(message.contains("Session lost"));
}

fn compile(root: &Path, id: u32, project: &str, software: &str) -> Result<PathBuf> {
    let fixture = Path::new("../tests/fixtures/producer-rdf/project/IM/HMI/I/1/Saved");
    let saved = root.join(format!("IM/HMI/I/{id}/Saved"));
    for subdir in ["general", "graphics"] {
        fs::create_dir_all(saved.join(subdir))?;
        for entry in fs::read_dir(fixture.join(subdir))? {
            let item = entry?;
            fs::copy(item.path(), saved.join(subdir).join(item.file_name()))?;
        }
    }
    fs::write(
        saved.join("DownloadTask.xml"),
        format!(
            r#"<DownloadTask xmlns="urn:synthetic"><ProjectInfo ESProjectName="{project}" ESDeviceName="{software}"/></DownloadTask>"#
        ),
    )?;
    Ok(saved)
}

#[test]
fn live_read_pairs_the_unique_software_and_publishes_without_a_vci_folder() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().canonicalize()?;
    // The other device has exactly the same screen names.
    compile(&root, 1, "Demo", "Other")?;
    let saved = compile(&root, 42, "Demo", "Unified")?;
    fs::create_dir(saved.join("config"))?;
    fs::write(
        saved.join("config/CompileTimestamp.txt"),
        "2026-03-04T12:15:00Z",
    )?;
    let capture = simulate_in(root.clone(), true, |_, _, _| {})?;
    let compiled = &capture.report["compiled"];
    assert_eq!(compiled["identity"], "verified");
    assert_eq!(compiled["freshness"], "unverified");
    assert_eq!(compiled["device"], "I/42");
    assert_eq!(compiled["images"], 1);
    assert_eq!(compiled["faceplateTypes"], 3);
    assert!(
        compiled_summary(&capture.report)
            .unwrap()
            .contains("2026-03-04")
    );
    assert_eq!(capture.report["isModified"], true);
    // Retained worker bytes must be used even after the export is removed.
    fs::remove_dir_all(root.join("export"))?;
    let bundle = capture.workspace.build(&[], &[])?;
    let inventory: Value = serde_json::from_slice(&bundle.files["reports/inventory.json"])?;
    assert_eq!(inventory["graphics"]["identity"], "verified");
    assert_eq!(inventory["graphics"]["freshness"], "unverified");
    assert!(
        inventory
            .to_string()
            .contains("compiled-freshness-unverified")
    );
    assert!(!inventory.to_string().contains("user-confirmed"));
    assert!(bundle.files.contains_key("graphics/Marker.png"));
    assert!(bundle.files.contains_key("lists/index.json"));
    assert!(bundle.publish(&root.join("blocked.deifinu"), true).is_err());
    let out = tempfile::tempdir()?;
    let path = bundle.publish(&out.path().join("live.deifinu"), true)?;
    let doc = crate::bundle::Document::open(&path)?;
    assert_eq!(doc.files[&format!("source/{FILE}")], SOURCE.as_bytes());
    assert!(doc.manifest["source"]["project"].is_null());
    // Changes between selection, preview and publication invalidate the pair.
    let blocked = out.path().join("blocked.deifinu");
    fs::write(root.join("Demo.ap21_1"), "changed")?;
    assert!(bundle.publish(&blocked, true).is_err());
    fs::write(root.join("Demo.ap21_1"), "synthetic")?;
    compile(&root, 3, "Demo", "Unified")?;
    assert!(capture.workspace.build(&[], &[]).is_err());
    assert!(bundle.publish(&blocked, true).is_err());
    assert!(!blocked.exists());
    Ok(())
}

#[test]
fn live_read_reports_vci_only_when_matching_is_disabled_or_unsafe() -> Result<()> {
    for case in [
        "opt out",
        "wrong project",
        "wrong software",
        "ambiguous",
        "unknown",
        "duplicate live",
        "bad catalog",
    ] {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        let saved = compile(
            &root,
            1,
            if case == "wrong project" {
                "Other"
            } else {
                "Demo"
            },
            if case == "wrong software" {
                "Panel"
            } else {
                "Unified"
            },
        )?;
        match case {
            "ambiguous" => {
                compile(&root, 2, "Demo", "Unified")?;
            }
            "unknown" => {
                fs::remove_file(compile(&root, 2, "Demo", "Other")?.join("DownloadTask.xml"))?;
            }
            "bad catalog" => fs::write(saved.join("general/ChromIdentification.rdf"), "broken")?,
            _ => {}
        }
        let capture = simulate_in(root, case != "opt out", |method, reply, _| {
            if method == "session.attach" && case == "duplicate live" {
                reply["devices"].as_array_mut().unwrap().push(json!({
                    "deviceName":"Other","softwareName":"Unified","screenCount":1,"isPcStation":true
                }));
            }
        })?;
        assert!(capture.report["compiled"].is_null(), "{case}");
        assert!(
            capture.report["warnings"].to_string().contains("VCI only."),
            "{case}"
        );
        assert!(capture.workspace.build(&[], &[])?.compiled.is_none());
    }
    Ok(())
}

#[test]
fn live_panel_uses_worker_software_and_needs_corroborating_screen_names() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().canonicalize()?;
    let project = root.join("Demo.ap21_1");
    fs::write(&project, "synthetic")?;
    let saved = compile(&root, 1, "Demo", "Unified")?;
    let panel = |screen: &str| {
        Workspace::from_capture(
            root.clone(),
            BTreeMap::from([(
                format!("Panel/Screens/{screen}.screen.hmi.yml"),
                SOURCE.replace("Overview", screen).into_bytes(),
            )]),
        )
    };
    assert!(
        panel("Other")?
            .match_live_saved(
                crate::rdf::Saved::for_live(&project, "Unified")?,
                "Panel",
                "Unified"
            )
            .is_err()
    );
    let mut workspace = panel("Overview")?;
    workspace.match_live_saved(
        crate::rdf::Saved::for_live(&project, "Unified")?,
        "Panel",
        "Unified",
    )?;
    assert!(workspace.build(&[], &[])?.compiled.is_some());
    fs::write(saved.join("graphics/imageLibrary_127.rdf"), "changed")?;
    assert!(workspace.build(&[], &[]).is_err());
    Ok(())
}

#[cfg(unix)]
#[test]
fn live_discovery_never_pairs_a_linked_saved_folder() -> Result<()> {
    let real = tempfile::tempdir()?;
    let saved = compile(real.path(), 1, "Demo", "Unified")?;
    let dir = tempfile::tempdir()?;
    let root = dir.path().canonicalize()?;
    let device = root.join("IM/HMI/I/1");
    fs::create_dir_all(&device)?;
    std::os::unix::fs::symlink(saved, device.join("Saved"))?;
    let capture = simulate_in(root, true, |_, _, _| {})?;
    assert!(capture.report["compiled"].is_null());
    assert!(capture.report["warnings"].to_string().contains("links"));
    Ok(())
}

#[test]
fn live_read_rejects_recompilation_during_export_after_detaching() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().canonicalize()?;
    let saved = compile(&root, 1, "Demo", "Unified")?;
    let result = simulate_in(root, true, |method, _, _| {
        if method == "hmi.export" {
            fs::write(saved.join("graphics/imageLibrary_127.rdf"), "recompiled").unwrap();
        }
    });
    let error = result.err().context("A changed compile was accepted.")?;
    assert!(error.to_string().contains("after export"));
    Ok(())
}
