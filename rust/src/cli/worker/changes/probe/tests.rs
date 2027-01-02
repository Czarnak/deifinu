use super::*;
use std::fs;

fn approved(project: &Path) -> Approved<'_> {
    Approved {
        pid: 42,
        project,
        device: "HMI1",
        station: "PC",
        software: "HMI1",
    }
}

fn result() -> Value {
    json!({
        "deviceName": "PC",
        "softwareName": "HMI1",
        "screenName": "DeifinuDefaultsProbe_1",
        "screenDeleted": true,
        "probed": ["HmiRectangle"],
        "warnings": ["first"],
        "failed": ["second"],
        "manifest": {"files":[
            {"path":"defaults.json","bytes":2,"sha256":"stale"},
            {"path":"other.json","bytes":0,"sha256":"missing"},
            {"path":"../outside","bytes":0,"sha256":"unsafe"}
        ]}
    })
}

#[test]
fn refuses_reserved_occupied_and_project_outputs_without_creating_any_parents() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let occupied = root.join("occupied");
    fs::create_dir(&occupied)?;
    let file = occupied.join("user.txt");
    fs::write(&file, b"user")?;
    for path in [&occupied, &file] {
        let error = preflight(path, root).unwrap_err();
        assert!(error.is::<Occupied>());
        assert_eq!(
            error.to_string(),
            format!("'{}' must be a new or empty folder.", path.display())
        );
    }
    assert!(preflight(&root.join("workspaces/test/probe"), root).is_err());
    assert!(!root.join("workspaces").exists());
    let project = root.join("Project/Plant.ap21_1");
    assert!(Destination::pin(&root.join("Project/nested/probe"), &project, root, true).is_err());
    assert!(!root.join("Project").exists());
    assert_eq!(fs::read(file)?, b"user");
    Ok(())
}

#[test]
fn a_concurrent_writer_keeps_its_defaults_even_if_the_worker_answers_successfully() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let project = root.join("Project/Plant.ap21_1");
    let path = preflight(&root.join("nested/probe"), root)?;
    assert!(!path.parent().unwrap().exists());
    fs::create_dir_all(&path)?;
    let destination = Destination::pin(&path, &project, root, true)?;
    let capture = Workspace::create(root)?;
    fs::write(capture.payload().join("defaults.json"), b"{}")?;
    fs::write(path.join("defaults.json"), b"user")?;
    let mut reply = result();
    reply["screenDeleted"] = json!(false);
    let response = decode(&approved(&project), reply)?;
    let error = report(
        &capture,
        destination,
        &response,
        Vec::new(),
        Vec::new(),
        false,
    )
    .unwrap_err();
    assert!(error.to_string().contains("DeifinuDefaultsProbe_1"));
    assert!(error.to_string().contains("without saving"));
    assert_eq!(fs::read(path.join("defaults.json"))?, b"user");
    assert!(Destination::pin(&path, &project, root, true).is_err());
    Ok(())
}

#[test]
fn no_defaults_or_linked_output_never_reaches_the_users_destination() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let project = root.join("Project/Plant.ap21_1");
    let path = root.join("output");
    let response = decode(&approved(&project), result())?;
    for linked in [false, true] {
        let destination = Destination::pin(&path, &project, root, true)?;
        let capture = Workspace::create(root)?;
        if linked {
            let defaults = capture.payload().join("defaults.json");
            fs::write(&defaults, b"{}")?;
            fs::hard_link(&defaults, root.join("other"))?;
        }
        assert!(
            report(
                &capture,
                destination,
                &response,
                Vec::new(),
                Vec::new(),
                false
            )
            .is_err()
        );
        assert!(!path.exists());
    }
    assert_eq!(fs::read(root.join("other"))?, b"{}");
    Ok(())
}

#[test]
fn detects_malformed_results_and_never_credits_another_device() {
    let project = Path::new("C:/Project/Plant.ap21_1");
    for (field, invalid) in [
        ("deviceName", json!("Other")),
        ("softwareName", json!("Other")),
        ("screenDeleted", json!("false")),
        ("screenName", json!("")),
        ("probed", json!([1])),
        ("manifest", json!({"files":[["defaults.json",2,"x"]]})),
    ] {
        let mut reply = result();
        reply[field] = invalid;
        assert!(decode(&approved(project), reply).is_err());
    }
}

#[test]
fn failed_progress_preserves_the_known_probe_result_and_the_warning_to_discard_changes()
-> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let project = root.join("Project/Plant.ap21_1");
    let path = root.join("output");
    let destination = Destination::pin(&path, &project, root, true)?;
    let capture = Workspace::create(root)?;
    let response = decode(&approved(&project), result())?;
    fs::write(capture.payload().join("defaults.json"), b"{}")?;
    let (mut output, mut err) = (Vec::new(), Vec::new());
    assert_eq!(
        report(
            &capture,
            destination,
            &response,
            &mut output,
            &mut err,
            true
        )?,
        1
    );
    assert!(output.is_empty());
    let message = String::from_utf8(err)?;
    assert!(message.contains("Scratch screen DeifinuDefaultsProbe_1 deleted."));
    assert!(message.contains("close it in TIA Portal without saving."));
    assert_eq!(fs::read(path.join("defaults.json"))?, b"{}");
    Ok(())
}

#[test]
fn checks_exact_manifest_warnings_and_reports_an_undeleted_screen_as_failure() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let project = root.join("Project/Plant.ap21_1");
    let path = root.join("output");
    let destination = Destination::pin(&path, &project, root, true)?;
    let capture = Workspace::create(root)?;
    let mut reply = result();
    reply["screenDeleted"] = json!(false);
    let response = decode(&approved(&project), reply)?;
    fs::write(capture.payload().join("defaults.json"), b"{}")?;
    fs::write(capture.payload().join("extra.txt"), b"extra")?;
    let (mut output, mut err) = (Vec::new(), Vec::new());
    assert_eq!(
        report(
            &capture,
            destination,
            &response,
            &mut output,
            &mut err,
            false
        )?,
        1
    );
    assert_eq!(
        String::from_utf8(err)?,
        format!(
            "Warning: first{EOL}Warning: second{EOL}Warning: defaults.json: the content differs from the manifest.{EOL}Warning: other.json: the file is missing.{EOL}Warning: ../outside: the path leaves the work folder.{EOL}Warning: extra.txt: the file is not in the manifest.{EOL}"
        )
    );
    assert_eq!(
        String::from_utf8(output)?,
        format!(
            "Read 1 item type of PC (HMI1) into {}.{EOL}The project is modified now: close it in TIA Portal without saving.{EOL}",
            path.join("defaults.json").display()
        )
    );
    assert_eq!(fs::read(path.join("defaults.json"))?, b"{}");
    assert_eq!(fs::read(path.join("extra.txt"))?, b"extra");
    Ok(())
}
