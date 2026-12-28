use super::*;

const FILE: &str = "Panel/Unified/Screens/Area/Main.screen.hmi.yml";
const SOURCE: &str = "#Version: 2.0\n#DirectExport\nScreens:\n  Main:\n    ObjectType: HmiScreen\n    Width: 640\n    Height: 480\n";

fn simulate(mut edit: impl FnMut(&str, &mut Value, &Path)) -> Result<Capture> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().canonicalize()?;
    let project = root.join("Demo.ap21_1");
    let work = root.join("export");
    fs::create_dir(&work)?;
    let target = Target {
        pid: 23,
        project: &project,
        device: "Panel",
        software: "Unified",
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
                    "availableScreens":[{"name":"Main","group":"Area"}],"exportedScreens":[{"name":"Main","path":FILE}],
                    "notFound":[],"isModified":true,"warnings":["Unsaved","Check language"],
                    "manifest":{"files":[{"path":FILE,"bytes":SOURCE.len(),"sha256":format!("{:x}",Sha256::digest(SOURCE.as_bytes()))}]}})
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
    assert_eq!(
        capture.report["warnings"],
        json!(["Unsaved", "Check language"])
    );
    assert_eq!(capture.report["isModified"], true);
    let bundle = capture.workspace.build(&[], &[])?;
    assert_eq!(bundle.files[&format!("source/{FILE}")], SOURCE.as_bytes());
    let doc = crate::bundle::Document::from_files(bundle.files)?;
    assert_eq!(doc.screens[0]["name"], "Main");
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
                2 => v["notFound"] = json!(["Main"]),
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
                11 => fs::write(work.join(FILE), SOURCE.replace("Main", "Fake")).unwrap(),
                12 => {
                    v["availableScreens"][0]["name"] = json!("Other");
                    v["exportedScreens"][0]["name"] = json!("Other");
                }
                13 => {
                    let extra = "Panel/Unified/Screens/Invalid.screen.hmi.yml";
                    fs::write(work.join(extra), b"bad").unwrap();
                    v["manifest"]["files"].as_array_mut().unwrap().push(json!({
                        "path":extra,"bytes":3,"sha256":format!("{:x}",Sha256::digest(b"bad"))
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
