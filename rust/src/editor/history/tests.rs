use super::*;
use std::fs;

fn project() -> Result<(tempfile::TempDir, Project)> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?.join("History.deifinu");
    create(&root, None)?;
    Ok((temp, Project::open(&root)?))
}

fn change(path: &str, before: Option<&[u8]>, after: Option<&[u8]>) -> Change {
    Change {
        path: path.into(),
        before: before.map(<[u8]>::to_vec),
        after: after.map(<[u8]>::to_vec),
    }
}

#[test]
fn cli_history_keeps_order_and_pins_exact_present_and_absent_guards() -> Result<()> {
    let (_temp, project) = project()?;
    let changes = [
        change("source/Z+é.hmi.js", Some(&[0xfb, 0xff, 0xff]), None),
        change("source/A.hmi.js", None, Some(b"new")),
    ];
    let guards = ["source/Missing.hmi.js".to_owned(), METADATA.to_owned()];
    let update = record(&project, &changes, Some(&guards))?;
    let bytes = update.change.after.unwrap();
    let text = std::str::from_utf8(&bytes)?;
    // System.Text.Json escapes plus in paths, but writes byte[] as Base64 directly.
    assert!(
        text.contains(r#""path":"source/Z\u002B\u00E9.hmi.js","before":"+///","after":null"#),
        "{text}"
    );
    let history: Value = serde_json::from_slice(&bytes)?;
    let step = &history["steps"][0];
    assert_eq!(step["changes"][0]["path"], changes[0].path);
    assert_eq!(
        step["changes"][1]["after"],
        json!({"hash":hash(b"new"),"length":3})
    );
    let metadata = &project.files()[METADATA];
    assert_eq!(
        step["guards"],
        json!([
            {"path":guards[0],"expected":null},
            {"path":METADATA,"expected":{"hash":metadata.version,"length":metadata.size}}
        ])
    );
    assert_eq!(serde_json::to_value(&update.guards)?, step["guards"]);
    assert!(update.order.is_empty());
    Ok(())
}

#[test]
fn older_corrupt_step_blocks_both_undo_and_record_before_any_write() -> Result<()> {
    let (_temp, project) = project()?;
    let current = project.read(MANIFEST)?;
    let mut previous = project.manifest().clone();
    previous["name"] = json!("Old");
    let next = change(
        MANIFEST,
        Some(&serde_json::to_vec(&previous)?),
        Some(&current),
    );
    let update = record(&project, &[next], Some(&[]))?;
    let saved: Value = serde_json::from_slice(update.change.after.as_ref().unwrap())?;
    let history = project.root().join(HISTORY);
    for bad in [
        json!({"path":"source/a.hmi.js","before":"not base64","after":null}),
        json!({"path":".editor","before":"","after":null}),
        json!({"path":".EDITOR/project.json","before":"","after":null}),
        json!({"path":".editor/transaction/pending.json","before":"","after":null}),
        json!({"path":"source/../a.hmi.js","before":"","after":null}),
        json!({"path":"source/a.hmi.js","before":null,"after":{"length":2147483648_u64,"hash":"0".repeat(64)}}),
    ] {
        let bytes = serde_json::to_vec(&json!({"version":1,"steps":[
            {"changes":[bad],"guards":[]}, saved["steps"][0]
        ]}))?;
        fs::write(&history, &bytes)?;
        let failed = undo(project.root()).unwrap_err();
        assert_eq!(error_code(&failed), "undo_history_invalid", "{bad}");
        let next = change(MANIFEST, Some(&current), Some(b"new"));
        let failed = record(&project, &[next], None).err().unwrap();
        assert_eq!(error_code(&failed), "undo_history_invalid");
        assert_eq!(fs::read(&history)?, bytes);
        assert_eq!(project.read(MANIFEST)?, current);
    }
    Ok(())
}

#[test]
fn positional_history_records_block_undo_and_append_even_in_an_older_step() -> Result<()> {
    let (_temp, project) = project()?;
    let current = project.read(MANIFEST)?;
    let mut previous = project.manifest().clone();
    previous["name"] = json!("Old");
    let next = change(
        MANIFEST,
        Some(&serde_json::to_vec(&previous)?),
        Some(&current),
    );
    let update = record(&project, &[next], Some(&[METADATA.to_owned()]))?;
    let mut saved: Value = serde_json::from_slice(update.change.after.as_ref().unwrap())?;
    let step = saved["steps"][0].clone();
    saved["steps"].as_array_mut().unwrap().push(step);
    let files = project
        .files()
        .keys()
        .map(|path| Ok((path, project.read(path)?)))
        .collect::<Result<Vec<_>>>()?;
    let history = project.root().join(HISTORY);
    for (pointer, fields) in [
        ("", &["version", "steps"][..]),
        ("/steps/0", &["changes", "guards"]),
        ("/steps/0/changes/0", &["path", "before", "after"]),
        ("/steps/0/changes/0/after", &["hash", "length"]),
        ("/steps/0/guards/0", &["path", "expected"]),
        ("/steps/0/guards/0/expected", &["hash", "length"]),
    ] {
        let mut malformed = saved.clone();
        let record_value = malformed.pointer_mut(pointer).unwrap();
        *record_value = Value::Array(
            fields
                .iter()
                .map(|field| record_value[*field].clone())
                .collect(),
        );
        let bytes = serde_json::to_vec(&malformed)?;
        fs::write(&history, &bytes)?;
        let failed = undo(project.root()).unwrap_err();
        assert_eq!(error_code(&failed), "undo_history_invalid", "{pointer}");
        let next = change(MANIFEST, Some(&current), Some(b"new"));
        let failed = record(&project, &[next], None).err().unwrap();
        assert_eq!(error_code(&failed), "undo_history_invalid", "{pointer}");
        assert_eq!(fs::read(&history)?, bytes);
        for (path, expected) in &files {
            assert_eq!(
                &fs::read(project.root().join(path))?,
                expected,
                "{pointer} {path}"
            );
        }
    }
    Ok(())
}

#[test]
fn undo_returns_the_recorded_order_and_rechecks_absence() -> Result<()> {
    let (_temp, project) = project()?;
    let plan = crate::batch::apply(
        &project,
        &json!({"operations":[
            {"op":"createScreen","name":"Panel","width":320,"height":240}
        ]}),
    )?;
    let saved = project.save(plan.changes)?;
    let history = saved.root().join(HISTORY);
    let mut document: Value = serde_json::from_slice(&fs::read(&history)?)?;
    let step = &mut document["steps"][0];
    let changes = step["changes"].as_array_mut().unwrap();
    changes.reverse();
    let order: Vec<_> = changes
        .iter()
        .map(|c| c["path"].as_str().unwrap().to_owned())
        .collect();
    let guard = "source/Screens/Unexpected.hmi.js";
    step["guards"] = json!([{"path":guard,"expected":null}]);
    let bytes = serde_json::to_vec(&document)?;
    fs::write(&history, &bytes)?;
    fs::write(saved.root().join(guard), b"external")?;
    let failed = undo(saved.root()).unwrap_err();
    assert_eq!(error_code(&failed), "undo_conflict");
    assert_eq!(
        failed.to_string(),
        format!("Cannot undo because this project file changed after the edit: {guard}.")
    );
    assert_eq!(fs::read(&history)?, bytes);
    fs::remove_file(saved.root().join(guard))?;
    assert_eq!(undo(saved.root())?, order);
    assert!(!history.exists());
    Ok(())
}

#[test]
fn a_deleted_working_copy_conflicts_before_the_history_is_popped() -> Result<()> {
    let (_temp, project) = project()?;
    let plan = crate::batch::apply(
        &project,
        &json!({"operations":[
            {"op":"createScreen","name":"Panel","width":320,"height":240}
        ]}),
    )?;
    let saved = project.save(plan.changes)?;
    let source = "source/Screens/Panel.screen.hmi.yml";
    let history = saved.root().join(HISTORY);
    let bytes = fs::read(&history)?;
    fs::remove_file(saved.root().join(source))?;
    let failed = undo(saved.root()).unwrap_err();
    assert_eq!(error_code(&failed), "undo_conflict");
    assert_eq!(
        failed.to_string(),
        format!("Cannot undo because this project file changed after the edit: {source}.")
    );
    assert_eq!(fs::read(&history)?, bytes);
    Ok(())
}

#[test]
fn recording_rejects_duplicate_guards_and_invalid_new_steps() -> Result<()> {
    let (_temp, project) = project()?;
    let shared = "source/Σ.hmi.js";
    for paths in [
        vec!["source/ς.hmi.js".to_owned()],
        vec![HISTORY.to_owned()],
        vec!["source/a.hmi.js".to_owned(), "SOURCE/A.hmi.js".to_owned()],
    ] {
        let failed = record(
            &project,
            &[change(shared, None, Some(b"new"))],
            Some(&paths),
        )
        .err()
        .unwrap();
        assert_eq!(error_code(&failed), "undo_history_invalid");
        assert_eq!(failed.to_string(), "The undo batch is invalid.");
    }
    assert!(record(&project, &[change(shared, None, None)], None).is_err());
    assert!(record(&project, &[], None).is_err());
    Ok(())
}

#[test]
fn history_limits_use_utf16_path_lengths_and_evict_only_the_oldest_step() -> Result<()> {
    let (_temp, project) = project()?;
    let history = project.root().join(HISTORY);
    let path = "source/😀.hmi.js";
    let steps: Vec<_> = (0..MAX_STEPS).map(|i|json!({
        "changes":[{"path":path,"before":STANDARD.encode([i as u8]),"after":null}],"guards":[]
    })).collect();
    fs::write(
        &history,
        serde_json::to_vec(&json!({"version":1,"steps":steps}))?,
    )?;
    let (_, doc) = load(&project)?;
    assert_eq!(
        size_bound(&doc.steps[0]),
        64 + 160 + 6 * path.encode_utf16().count() + 4
    );
    let update = record(&project, &[change(path, None, Some(b"new"))], Some(&[]))?;
    let result: Value = serde_json::from_slice(update.change.after.as_ref().unwrap())?;
    assert_eq!(result["steps"].as_array().unwrap().len(), MAX_STEPS);
    assert_eq!(result["steps"][0], steps[1]);
    fs::File::create(history)?.set_len(MAX_HISTORY as u64 + 1)?;
    let error = load(&project).err().unwrap();
    assert_eq!(error_code(&error), "undo_history_invalid");
    Ok(())
}
