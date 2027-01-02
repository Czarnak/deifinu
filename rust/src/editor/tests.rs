use super::*;
use std::fs;

fn new_project() -> (tempfile::TempDir, PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().canonicalize().unwrap().join("Demo.deifinu");
    create(&path, None).unwrap();
    (dir, path)
}

fn rename(name: &str, project: &Project) -> Changes {
    let mut bundle: Value = serde_json::from_slice(&project.read(MANIFEST).unwrap()).unwrap();
    bundle["name"] = json!(name);
    Changes::from([(MANIFEST.into(), Some(serde_json::to_vec(&bundle).unwrap()))])
}

#[test]
fn only_edit_planning_can_diagnose_a_missing_graphic_and_it_cannot_publish() -> Result<()> {
    let (_dir, path) = new_project();
    let mut manifest: Value = serde_json::from_slice(&fs::read(path.join(MANIFEST))?)?;
    manifest["contents"]["graphics"] = json!("graphics/index.json");
    fs::create_dir_all(path.join("graphics"))?;
    fs::write(path.join(MANIFEST), serde_json::to_vec(&manifest)?)?;
    let index = path.join("graphics/index.json");
    assert!(ProjectEdit::open_for_apply(&path).is_err());
    fs::write(
        &index,
        br#"{"graphics":[{"name":"Pump","file":"graphics/pump.svg"}]}"#,
    )?;
    assert!(ProjectEdit::open(&path).is_err());
    assert!(Project::open(&path).is_err());
    let edit = ProjectEdit::open_for_apply(&path)?;
    assert!(!edit.project().files().contains_key("graphics/pump.svg"));
    assert!(edit.project().verify_saved().is_err());
    drop(edit);
    // A second, mandatory manifest reference cannot be bypassed via the index.
    manifest["contents"]["resources"] = json!(["graphics/pump.svg"]);
    fs::write(path.join(MANIFEST), serde_json::to_vec(&manifest)?)?;
    assert!(ProjectEdit::open_for_apply(&path).is_err());
    assert!(!path.join(HISTORY).exists());
    Ok(())
}

#[test]
fn cli_transaction_keeps_the_writer_lock_from_planning_through_publication() -> Result<()> {
    let (_dir, path) = new_project();
    let edit = ProjectEdit::open(&path)?;
    let mut batch = crate::batch::apply(
        edit.project(),
        &json!({"operations":[
            {"op":"createScreen","name":"Panel","width":640,"height":360}
        ]}),
    )?;
    assert!(ProjectEdit::open(&path).is_err());
    assert!(!path.join(HISTORY).exists());
    edit.commit(&mut batch)?;
    let reopened = Project::open(&path)?;
    assert_eq!(reopened.screen("Panel")?.name, "Panel");
    Ok(())
}

#[test]
fn cli_transaction_rejects_a_manifest_replaced_during_snapshot_capture() -> Result<()> {
    let (_dir, path) = new_project();
    let earlier = Project::open(&path)?;
    let external = rename("External", &earlier)[MANIFEST].clone().unwrap();
    let snapshot = Project::snapshot_with(&path, Capture::Complete, || {
        fs::write(path.join(MANIFEST), &external).unwrap();
    });
    assert_eq!(error_code(&snapshot.unwrap_err()), "project_changed");
    assert_eq!(fs::read(path.join(MANIFEST))?, external);
    Ok(())
}

#[test]
fn cli_transaction_rejects_a_preview_from_an_older_project_snapshot() -> Result<()> {
    let (_dir, path) = new_project();
    let earlier = Project::open(&path)?;
    let mut batch = crate::batch::apply(
        &earlier,
        &json!({"operations":[
            {"op":"createScreen","name":"Panel","width":640,"height":360}
        ]}),
    )?;
    let external = rename("External", &earlier)[MANIFEST].clone().unwrap();
    fs::write(path.join(MANIFEST), &external)?;
    let current = ProjectEdit::open(&path)?;
    assert_eq!(
        error_code(&current.commit(&mut batch).unwrap_err()),
        "project_changed"
    );
    assert_eq!(fs::read(path.join(MANIFEST))?, external);
    assert!(!path.join(HISTORY).exists());
    Ok(())
}

#[test]
fn inconsistent_batch_order_and_stale_inputs_leave_the_original_project_intact() -> Result<()> {
    let (_dir, path) = new_project();
    let input = json!({"operations":[
        {"op":"createScreen","name":"Panel","width":640,"height":360}
    ]});
    for duplicate in [false, true] {
        let edit = ProjectEdit::open(&path)?;
        let before = edit.project().base_revision();
        let mut batch = crate::batch::apply(edit.project(), &input)?;
        if duplicate {
            batch.order.push(batch.order[0].clone());
        } else {
            batch.order.pop();
        }
        assert!(edit.commit(&mut batch).is_err());
        assert_eq!(Project::open(&path)?.base_revision(), before);
        assert!(!path.join(HISTORY).exists());
    }
    let edit = ProjectEdit::open(&path)?;
    let mut batch = crate::batch::apply(edit.project(), &input)?;
    let external = rename("External", edit.project())[MANIFEST]
        .clone()
        .unwrap();
    fs::write(path.join(MANIFEST), &external)?;
    assert!(edit.commit(&mut batch).is_err());
    assert_eq!(fs::read(path.join(MANIFEST))?, external);
    assert!(!path.join(HISTORY).exists());
    Ok(())
}

#[test]
fn save_is_versioned_and_atomic_and_undo_survives_reopen() {
    let (_dir, path) = new_project();
    let project = Project::open(&path).unwrap();
    let original = project.read(MANIFEST).unwrap();
    let mut changes = rename("Updated", &project);
    changes.insert(".editor/history.json".into(), Some(vec![]));
    assert!(project.save(changes).is_err());
    assert_eq!(project.read(MANIFEST).unwrap(), original);
    let saved = project.save(rename("Next", &project)).unwrap();
    assert_eq!(saved.name(), "Next");
    let stale = project.save(rename("Again", &saved)).unwrap_err();
    assert_eq!(error_code(&stale), "project_changed");
    assert!(project.read(MANIFEST).is_err());
    undo(&path).unwrap();
    assert_eq!(project.read(MANIFEST).unwrap(), original);
    assert_eq!(error_code(&undo(&path).unwrap_err()), "nothing_to_undo");
}

#[test]
fn case_equivalent_baseline_entries_cannot_hide_a_changed_source() -> Result<()> {
    let (_dir, root) = new_project();
    let hash = "0".repeat(64);
    fs::write(
        root.join(METADATA),
        serde_json::to_vec(&json!({
            "version":1,"baseline":[
                {"path":"source/Σ.hmi.yml","hash":hash},
                {"path":"source/ς.hmi.yml","hash":hash}
            ]
        }))?,
    )?;
    assert_eq!(
        Project::diff_at(&root, None).unwrap_err().to_string(),
        "The editable project lists a baseline path more than once."
    );
    Ok(())
}

#[test]
fn inspection_pins_case_variant_companions_and_checks_their_encoding() -> Result<()> {
    let (_dir, root) = new_project();
    let mut manifest = Project::open(&root)?.manifest().clone();
    let primary = "source/Écran.screen.hmi.yml";
    let companion = "source/écran.screen.VirtualEventModule.hmi.js";
    manifest["contents"]["sources"] = json!([primary, companion]);
    manifest["contents"]["screens"] = json!(["screens/1.json"]);
    fs::create_dir(root.join("screens"))?;
    fs::create_dir(root.join("source"))?;
    fs::write(root.join(MANIFEST), serde_json::to_vec(&manifest)?)?;
    fs::write(
        root.join("screens/1.json"),
        serde_json::to_vec(&json!({
            "name":"Écran", "sourcePath":"Écran.screen.hmi.yml", "root":{"children":[]}, "diagnostics":[]
        }))?,
    )?;
    fs::write(root.join(primary), "#Version: 2.0\nScreens:\n  Écran: {}\n")?;
    let inspect = || Project::inspect_at(&root, None, Some("screens"));
    fs::write(root.join(companion), "// original")?;
    let first = inspect()?;
    fs::write(root.join(companion), "// new")?;
    assert_ne!(
        first["screens"][0]["hash"],
        inspect()?["screens"][0]["hash"]
    );
    fs::write(root.join(companion), [0xff])?;
    assert_eq!(error_code(&inspect().unwrap_err()), "invalid_encoding");
    Project::inspect_at(&root, None, Some("objects"))?;
    Ok(())
}

#[test]
fn inspecting_an_uninitialized_folder_leaves_it_untouched() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path();
    fs::create_dir(root.join(".editor"))?;
    for error in [
        Project::inspect_at(root, None, None).unwrap_err(),
        Project::diff_at(root, None).unwrap_err(),
    ] {
        assert_eq!(
            error.to_string(),
            "This folder is not an editable project. Create one with project create."
        );
    }
    assert!(!root.join(".editor/write.lock").exists());
    Ok(())
}

#[test]
fn diff_recognizes_a_removed_source_without_allowing_partial_editing() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("Copy.deifinu");
    let input = Path::new(env!("CARGO_MANIFEST_DIR")).join("../examples/render-demo.deifinu");
    create(&path, Some(&input))?;
    let source = "source/DemoStation/DemoPanel/Screens/Overview.screen.hmi.yml";
    let original = fs::read(path.join(source))?;
    fs::remove_file(path.join(source))?;
    let files = Project::diff_at(&path, Some(&source.to_uppercase().replace('/', "\\")))?;
    assert_eq!(
        files,
        [
            json!({"path":source, "status":"removed", "beforeHash":hash(&original).to_lowercase(), "afterHash":null, "lines":null})
        ]
    );
    assert!(Project::open(&path).is_err());
    assert!(!path.join(source).exists());
    let error = Project::diff_at(&path, Some("NotHere")).unwrap_err();
    assert_eq!(error_code(&error), "screen_not_found");
    assert_eq!(
        error.to_string(),
        "The project has no screen named 'NotHere'."
    );
    Ok(())
}

#[test]
fn bundle_copy_retains_sources_and_rejects_baseline_edits() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().canonicalize().unwrap().join("Copy.deifinu");
    let input = Path::new(env!("CARGO_MANIFEST_DIR")).join("../examples/render-demo.deifinu");
    create(&path, Some(&input)).unwrap();
    let project = Project::open(&path).unwrap();
    let filename = "source/DemoStation/DemoPanel/Screens/Overview.screen.hmi.yml";
    let baseline = format!(".editor/baseline/{filename}");
    let original = project.read(filename).unwrap();
    assert_eq!(project.read(&baseline).unwrap(), original);
    assert!(
        project
            .save(Changes::from([(baseline.clone(), None)]))
            .is_err()
    );
    let saved = project
        .save(Changes::from([(
            filename.into(),
            Some(b"changed".to_vec()),
        )]))
        .unwrap();
    assert_eq!(saved.read(&baseline).unwrap(), original);
    fs::write(path.join(filename), "external").unwrap();
    assert_eq!(error_code(&undo(&path).unwrap_err()), "undo_conflict");
    assert_eq!(fs::read(path.join(filename)).unwrap(), b"external");
}

#[test]
fn foreign_file_changes_and_locks_block_save() {
    let (_dir, path) = new_project();
    let project = Project::open(&path).unwrap();
    let writer = journal::lock(&path).unwrap();
    assert!(project.save(rename("Blocked", &project)).is_err());
    drop(writer);
    fs::create_dir(path.join("source")).unwrap();
    fs::write(path.join("source/unlisted.hmi.js"), "external").unwrap();
    assert_eq!(
        error_code(&project.save(rename("Blocked", &project)).unwrap_err()),
        "project_changed"
    );
    assert_eq!(Project::open(&path).unwrap().name(), "Demo");
}

#[test]
fn invalid_paths_cannot_traverse_or_alias_a_project_file() {
    let (_dir, path) = new_project();
    for name in [
        "../escape",
        "/absolute",
        "a//b",
        "a/.",
        "a/..",
        "c:/abc",
        r"a\b",
        "a. ",
        "CON.txt",
    ] {
        assert!(resolve(&path, name).is_err(), "{name}");
    }
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(path.parent().unwrap(), path.join("source")).unwrap();
        assert!(Project::open(&path).is_err());
    }
}

#[test]
fn archived_bundle_inventory_and_diff_are_scoped_to_retained_files() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().canonicalize().unwrap().join("Copy.deifinu");
    let input = Path::new(env!("CARGO_MANIFEST_DIR")).join("../examples/render-demo.deifinu");
    create(&path, Some(&input)).unwrap();
    let project = Project::open(&path).unwrap();
    let summary = project.inspect(None, None).unwrap();
    assert_eq!(summary["summary"]["screens"], 5);
    assert_eq!(summary["summary"]["tagTables"], 1);
    assert_eq!(summary["summary"]["graphics"], 2);
    assert_eq!(summary["summary"]["faceplates"], 2);
    let selected = project.inspect(Some("Detail"), Some("objects")).unwrap();
    assert_eq!(selected["objects"][1]["name"], "Track");
    let tags = project.inspect(Some("Detail"), Some("tags")).unwrap();
    assert_eq!(tags["tagTables"][0]["tags"][1]["startValue"], "36.5");
    assert!(project.diff(None).unwrap().is_empty());
    let source = "source/DemoStation/DemoPanel/Screens/Detail.screen.hmi.yml";
    let edited = project
        .save(Changes::from([(
            source.into(),
            Some(b"#Version: 2.0\nScreens: [".to_vec()),
        )]))
        .unwrap();
    let diff = edited.diff(Some("Detail")).unwrap();
    assert_eq!(diff.len(), 1);
    assert_eq!(diff[0]["status"], "modified");
    assert_eq!(diff[0]["lines"]["firstLine"], 2);
    assert!(edited.diff(Some("Overview")).unwrap().is_empty());
    assert!(
        edited
            .check(Some("Detail"))
            .unwrap()
            .iter()
            .any(|d| d["code"] == "invalid-yaml")
    );
}

#[test]
fn importing_a_workspace_keeps_the_engineering_bytes() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().canonicalize().unwrap().join("Capture.deifinu");
    let input =
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../examples/render-demo.deifinu/source");
    create(&path, Some(&input)).unwrap();
    let project = Project::open(&path).unwrap();
    assert_eq!(project.screens().len(), 5);
    let screen = project.screen("Detail").unwrap();
    let source = format!("source/{}", screen.source_path);
    assert_eq!(
        project.read(&source).unwrap(),
        fs::read(input.join(&screen.source_path)).unwrap()
    );
    let copied = project.fingerprint(screen).unwrap();
    let original = crate::batch::screen_file(
        &input.join(&screen.source_path),
        &json!({"screen":"Detail","operations":[]}),
        None,
    )
    .unwrap();
    assert_eq!(original.hash.as_deref(), Some(copied.as_str()));
    assert!(
        project
            .check(Some("Detail"))
            .unwrap()
            .iter()
            .all(|d| d["severity"] != "error")
    );
}

#[test]
fn a_pending_dotnet_journal_recovers_a_mixed_save() {
    let (_dir, path) = new_project();
    let journal = path.join(".editor/transaction");
    fs::create_dir(&journal).unwrap();
    fs::create_dir(path.join("source")).unwrap();
    let original = fs::read(path.join(MANIFEST)).unwrap();
    fs::rename(path.join(MANIFEST), journal.join("0.before")).unwrap();
    fs::write(path.join(MANIFEST), b"replaced").unwrap();
    fs::write(path.join("source/new.hmi.yml"), b"new").unwrap();
    fs::write(journal.join("2.before"), b"old").unwrap();
    let pending = json!([
        {"Path":MANIFEST,"BeforeHash":hash(&original),"AfterHash":hash(b"replaced")},
        {"Path":"source/new.hmi.yml","BeforeHash":null,"AfterHash":hash(b"new")},
        {"Path":"source/old.hmi.yml","BeforeHash":hash(b"old"),"AfterHash":null}
    ]);
    fs::write(journal.join("pending.json"), pending.to_string()).unwrap();
    let project = Project::open(&path).unwrap();
    assert_eq!(project.read(MANIFEST).unwrap(), original);
    assert_eq!(project.read("source/old.hmi.yml").unwrap(), b"old");
    assert!(!path.join("source/new.hmi.yml").exists());
    assert!(!journal.exists());
}

#[test]
fn interrupted_save_keeps_external_edits_and_recovery_evidence() {
    let (_dir, path) = new_project();
    let journal = path.join(".editor/transaction");
    fs::create_dir(&journal).unwrap();
    fs::create_dir(path.join("source")).unwrap();
    let contested = path.join("source/contested.hmi.yml");
    fs::write(&contested, b"external").unwrap();
    fs::write(journal.join("0.before"), b"old").unwrap();
    fs::write(path.join("source/new.hmi.yml"), b"new").unwrap();
    let pending = json!([
        {"Path":"source/contested.hmi.yml","BeforeHash":hash(b"old"),"AfterHash":hash(b"new")},
        {"Path":"source/new.hmi.yml","BeforeHash":null,"AfterHash":hash(b"new")}
    ]);
    fs::write(journal.join("pending.json"), pending.to_string()).unwrap();
    assert!(Project::open(&path).is_err());
    assert!(!path.join("source/new.hmi.yml").exists());
    assert_eq!(fs::read(&contested).unwrap(), b"external");
    assert!(journal.join("pending.json").exists());
    assert_eq!(fs::read(journal.join("0.before")).unwrap(), b"old");
}

#[test]
fn malformed_or_foreign_journals_cannot_overwrite_the_baseline() {
    let (_dir, path) = new_project();
    let journal = path.join(".editor/transaction");
    fs::create_dir(&journal).unwrap();
    let pending = json!([
        {"Path":".editor/baseline/source/test.hmi.yml","BeforeHash":hash(b"old"),"AfterHash":null}
    ]);
    fs::write(journal.join("pending.json"), pending.to_string()).unwrap();
    fs::write(journal.join("0.before"), b"old").unwrap();
    assert!(Project::open(&path).is_err());
    assert!(!path.join(".editor/baseline").exists());
    assert!(journal.join("pending.json").exists());
}

#[test]
fn undo_rechecks_unchanged_screen_companions() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().canonicalize().unwrap().join("Copy.deifinu");
    let input = Path::new(env!("CARGO_MANIFEST_DIR")).join("../examples/render-demo.deifinu");
    create(&path, Some(&input)).unwrap();
    let project = Project::open(&path).unwrap();
    let source = "source/DemoStation/DemoPanel/Screens/Detail.screen.hmi.yml";
    let edited = project
        .save(Changes::from([(source.into(), Some(b"changed".to_vec()))]))
        .unwrap();
    let companion =
        path.join("source/DemoStation/DemoPanel/Screens/Detail.screen.VirtualEventModule.hmi.js");
    fs::write(&companion, b"external").unwrap();
    assert_eq!(error_code(&undo(&path).unwrap_err()), "undo_conflict");
    assert_eq!(edited.read(source).unwrap(), b"changed");
    assert_eq!(fs::read(companion).unwrap(), b"external");
}

#[test]
fn retrying_a_rollback_keeps_later_external_deletions() {
    let (_dir, path) = new_project();
    let journal = path.join(".editor/transaction");
    fs::create_dir(&journal).unwrap();
    fs::create_dir(path.join("source")).unwrap();
    fs::write(journal.join("0.before"), b"before").unwrap();
    fs::write(journal.join("0.displaced"), b"after").unwrap();
    let pending = json!([{"Path":"source/deleted.hmi.js","BeforeHash":hash(b"before"),"AfterHash":hash(b"after")}]);
    fs::write(journal.join("pending.json"), pending.to_string()).unwrap();
    Project::open(&path).unwrap();
    assert!(!path.join("source/deleted.hmi.js").exists());
    assert!(!journal.exists());
}

#[test]
fn nested_links_must_be_complete_acyclic_and_match_the_exact_child_identity() {
    let parent = json!({"type":"Frame","version":"1.0","compiledName":"Frame_V_1_0",
        "screenItems":[{"type":"HmiFaceplateContainer","elementId":2,"properties":{"ContainedType":"Valve_V_1_0"}}]});
    let child = json!({"type":"Valve","version":"1.0","compiledName":"Valve_V_1_0"});
    let link = json!({"type":"Valve","version":"1.0","path":"valve.json","containedType":"Valve_V_1_0",
        "contentHash":"a".repeat(64),"itemId":"2"});
    let mut references = [json!({"path":"frame.json","children":[link]}), link.clone()];
    let lookup = |path: &str| {
        Ok(if path == "valve.json" {
            child.clone()
        } else {
            parent.clone()
        })
    };
    validate_links(&references, lookup).unwrap();
    references[0]["children"][0]["contentHash"] = json!("b".repeat(64));
    assert!(validate_links(&references, lookup).is_err());
    references[0]["children"] = Value::Null;
    assert!(validate_links(&references, lookup).is_err());
    references[1]["children"] = json!([link]);
    let mut cyclic = parent;
    cyclic["type"] = child["type"].clone();
    cyclic["compiledName"] = child["compiledName"].clone();
    assert!(validate_links(&references[1..], |_| Ok(cyclic.clone())).is_err());
}

#[test]
fn invalid_history_cannot_turn_a_missing_field_into_a_deletion() {
    let (_dir, path) = new_project();
    let project = Project::open(&path).unwrap();
    let original = project.read(MANIFEST).unwrap();
    let history = json!({"version":1,"steps":[{"changes":[{"path":MANIFEST,
        "after":{"hash":hash(&original),"length":original.len()}}],"guards":[]}]});
    fs::write(path.join(HISTORY), history.to_string()).unwrap();
    assert_eq!(
        error_code(&undo(&path).unwrap_err()),
        "undo_history_invalid"
    );
    assert_eq!(
        error_code(&project.save(rename("No", &project)).unwrap_err()),
        "undo_history_invalid"
    );
    assert_eq!(project.read(MANIFEST).unwrap(), original);
}

#[test]
fn retrying_a_partial_rollback_keeps_later_writes_identical_to_the_failed_save() {
    let (_dir, path) = new_project();
    let journal = path.join(".editor/transaction");
    fs::create_dir(&journal).unwrap();
    fs::create_dir(path.join("source")).unwrap();
    fs::create_dir(path.join("faceplates")).unwrap();
    let created = "faceplates/new.json";
    let replaced = "source/replaced.hmi.yml";
    let deleted = "source/deleted.hmi.yml";
    let restoring = "source/restoring.hmi.yml";
    let pending = json!([
        {"Path":created,"BeforeHash":null,"AfterHash":hash(b"created")},
        {"Path":replaced,"BeforeHash":hash(b"old"),"AfterHash":hash(b"new")},
        {"Path":deleted,"BeforeHash":hash(b"original"),"AfterHash":null},
        {"Path":restoring,"BeforeHash":hash(b"before"),"AfterHash":hash(b"after")}
    ]);
    fs::write(journal.join("pending.json"), pending.to_string()).unwrap();
    fs::write(journal.join("1.before"), b"old").unwrap();
    fs::write(path.join(replaced), b"old").unwrap();
    fs::write(journal.join("2.before"), b"original").unwrap();
    fs::write(path.join(deleted), b"external").unwrap();
    fs::write(journal.join("3.before"), b"before").unwrap();
    fs::write(journal.join("3.displaced"), b"after").unwrap();
    fs::write(journal.join("3.restore"), b"before").unwrap();
    fs::write(path.join(restoring), b"before").unwrap();

    let error = Project::open(&path).unwrap_err();
    assert!(error.to_string().contains(deleted));
    assert_eq!(fs::read(path.join(deleted)).unwrap(), b"external");
    assert!(!journal.join("3.restore").exists());

    // A user writes the same bytes as the interrupted save after these
    // entries have recovered, then resolves the remaining conflict.
    fs::write(path.join(created), b"created").unwrap();
    fs::write(path.join(replaced), b"new").unwrap();
    fs::write(path.join(restoring), b"after").unwrap();
    fs::rename(path.join(deleted), path.join("external.keep")).unwrap();
    for _ in 0..2 {
        let project = Project::open(&path).unwrap();
        assert_eq!(project.read(created).unwrap(), b"created");
        assert_eq!(project.read(replaced).unwrap(), b"new");
        assert_eq!(project.read(deleted).unwrap(), b"original");
        assert_eq!(project.read(restoring).unwrap(), b"after");
        assert!(!journal.exists());
    }
}

#[test]
fn an_orphan_journal_cannot_modify_a_bundle_without_editor_metadata() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().canonicalize()?;
    let tx = root.join(".editor/transaction");
    fs::create_dir_all(&tx)?;
    let pending = json!([{"Path":MANIFEST,"BeforeHash":null,"AfterHash":hash(b"current")}]);
    fs::write(root.join(MANIFEST), b"current")?;
    fs::write(tx.join("pending.json"), pending.to_string())?;
    assert!(crate::bundle::Document::open(&root).is_err());
    assert_eq!(fs::read(root.join(MANIFEST))?, b"current");
    assert!(tx.join("pending.json").is_file());
    Ok(())
}

#[test]
fn opening_a_document_recovers_an_interrupted_metadata_publish() {
    let (_dir, path) = new_project();
    let tx = path.join(".editor/transaction");
    fs::create_dir(&tx).unwrap();
    let before = fs::read(path.join(METADATA)).unwrap();
    fs::rename(path.join(METADATA), tx.join("0.before")).unwrap();
    fs::write(tx.join("0.stage"), b"new").unwrap();
    let pending = json!([{"Path":METADATA,"BeforeHash":hash(&before),"AfterHash":hash(b"new")}]);
    fs::write(tx.join("pending.json"), pending.to_string()).unwrap();
    crate::bundle::Document::open(&path).unwrap();
    assert_eq!(fs::read(path.join(METADATA)).unwrap(), before);
    assert!(!tx.exists());
}

#[test]
fn editable_snapshot_uses_only_validated_references_and_never_replaces_files() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().canonicalize()?;
    let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("../examples/render-demo.deifinu");
    let mut doc = crate::bundle::Document::open(&source)?;
    let path = root.join("Copy.deifinu");
    for invalid in [
        "../escape",
        "/absolute",
        ".editor/project.json",
        "BUNDLE.JSON",
    ] {
        doc.files.insert(invalid.to_owned(), b"extra".to_vec());
        assert!(create_from_document(&path, &doc, None).is_err());
        assert!(!path.exists());
        doc.files.remove(invalid);
    }
    let file = "source/DemoStation/DemoPanel/Screens/Overview.screen.hmi.yml";
    let bytes = doc.files.remove(file).unwrap();
    assert!(create_from_document(&path, &doc, None).is_err());
    assert!(!path.exists());
    doc.files.insert(file.into(), bytes.clone());
    let opened = root.join("Original");
    fs::create_dir(&opened)?;
    assert!(create_from_document(&opened.join("Inside.deifinu"), &doc, Some(&opened)).is_err());
    assert_eq!(fs::read_dir(&opened)?.count(), 0);
    create_from_document(&path, &doc, Some(&source))?;
    assert!(create_from_document(&path, &doc, Some(&source)).is_err());
    assert_eq!(fs::read(path.join(file))?, bytes);
    assert_eq!(fs::read(path.join(BASELINE).join(file))?, bytes);
    Ok(())
}

fn plan(project: &Project, operation: Value) -> Result<Changes> {
    let plan = crate::batch::apply(project, &operation)?;
    ensure!(plan.success(), "{:?}", plan.diagnostics);
    Ok(plan.changes)
}

#[test]
fn edits_use_staged_screens_and_tags_and_publish_in_one_undo_step() -> Result<()> {
    let (_dir, path) = new_project();
    let original = Project::open(&path)?;
    let created = original.stage(plan(
        &original,
        json!({"operations":[{"op":"createScreen","name":"Panel","width":640,"height":360}]}),
    )?)?;
    let old = created.screen("Panel")?;
    let old_source = format!("source/{}", old.source_path);
    assert!(created.read(&old_source).is_ok());
    let table = "source/HMI tags/Signals.hmi.yml";
    let tagged = created.stage(plan(
        &created,
        json!({"operations":[
            {"op":"createTagTable","path":table},
            {"op":"upsertInternalTags","path":table,"rows":[{"name":"Ready","dataType":"Bool"}]}
        ]}),
    )?)?;
    let bound = tagged.stage(plan(
        &tagged,
        json!({"screen":"Panel","operations":[
            {"op":"addItem","type":"HmiRectangle","name":"Plant"},
            {"op":"setItemBinding","item":"Plant","property":"Visible","binding":{"kind":"tag","tag":"Ready"}}
        ]}),
    )?)?;
    let renamed = bound.stage(plan(
        &bound,
        json!({"operations":[{"op":"renameScreen","screen":"Panel","name":"Overview"}]}),
    )?)?;
    assert!(!renamed.pending().contains_key(&old_source));
    assert_eq!(renamed.screen("Overview")?.view_path, old.view_path);
    assert!(renamed.read(&old_source).is_err());
    let screen = renamed.screen("Overview")?;
    let source = format!("source/{}", screen.source_path);
    assert!(String::from_utf8(renamed.read(&source)?)?.contains("Ready"));
    assert_eq!(
        renamed.inspect(Some("Overview"), Some("objects"))?["objects"][0]["name"],
        "Plant"
    );
    assert_eq!(renamed.diff(Some("Overview"))?[0]["status"], "added");
    let checks = renamed.check(None)?;
    assert!(
        !checks.iter().any(|d| d["severity"] == "error"),
        "{checks:?}"
    );
    let doc = crate::bundle::Document::from_project(&renamed)?;
    assert_eq!(doc.screens[0]["name"], "Overview");
    assert_eq!(doc.files[table], renamed.read(table)?);
    assert!(!doc.files.contains_key(METADATA));
    assert!(!path.join("source").exists());
    assert!(!path.join(HISTORY).exists());
    assert_eq!(original.files(), Project::open(&path)?.files());
    assert_eq!(original.base_revision(), renamed.base_revision());
    assert_ne!(renamed.revision(), renamed.base_revision());
    // Recovery can reconstruct the view from the original plus only net bytes.
    let restored = original.stage(renamed.pending().clone())?;
    assert_eq!(renamed.revision(), restored.revision());
    let saved = restored.save(rename("Saved", &restored))?;
    assert_eq!(saved.name(), "Saved");
    assert!(saved.pending().is_empty());
    assert_eq!(saved.base_revision(), Project::open(&path)?.base_revision());
    assert_eq!(fs::read(path.join(&source))?, renamed.read(&source)?);
    assert!(!path.join(&old_source).exists());
    undo(&path)?;
    assert_eq!(original.files(), Project::open(&path)?.files());
    assert_eq!(error_code(&undo(&path).unwrap_err()), "nothing_to_undo");
    Ok(())
}

#[test]
fn staging_back_to_original_bytes_removes_pending_edits_and_rechecks_disk() -> Result<()> {
    let (_dir, path) = new_project();
    let disk = Project::open(&path)?;
    let draft = disk.stage(rename("Draft", &disk))?;
    let clean = draft.stage(Changes::from([(
        MANIFEST.to_owned(),
        Some(disk.read(MANIFEST)?),
    )]))?;
    assert!(clean.pending().is_empty());
    assert_eq!(clean.revision(), disk.base_revision());
    clean.save(Changes::new())?;
    assert!(!path.join(HISTORY).exists());
    assert_eq!(draft.name(), "Draft");
    for forbidden in [
        HISTORY,
        ".editor/native-draft.json",
        "../outside",
        ".editor/baseline/source/test.hmi.yml",
    ] {
        let changes = Changes::from([(forbidden.to_owned(), Some(b"bad".to_vec()))]);
        assert!(draft.stage(changes.clone()).is_err());
        assert!(draft.save(changes).is_err());
    }
    let external = disk.save(rename("External", &disk))?;
    assert_eq!(
        error_code(&disk.stage(Changes::new()).unwrap_err()),
        "project_changed"
    );
    assert_eq!(
        error_code(&draft.save(Changes::new()).unwrap_err()),
        "project_changed"
    );
    assert_eq!(external.files(), Project::open(&path)?.files());
    assert_eq!(draft.name(), "Draft");
    Ok(())
}

#[test]
fn checks_and_diffs_read_the_unsaved_source_bytes() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().canonicalize()?.join("Copy.deifinu");
    let input = Path::new(env!("CARGO_MANIFEST_DIR")).join("../examples/render-demo.deifinu");
    create(&path, Some(&input))?;
    let disk = Project::open(&path)?;
    let file = "source/DemoStation/DemoPanel/Screens/Detail.screen.hmi.yml";
    let original = disk.read(file)?;
    let broken = disk.stage(Changes::from([(
        file.into(),
        Some(b"#Version: 2.0\nScreens: [".to_vec()),
    )]))?;
    assert_eq!(broken.diff(Some("Detail"))?[0]["status"], "modified");
    assert!(
        broken
            .check(Some("Detail"))?
            .iter()
            .any(|issue| issue["code"] == "invalid-yaml")
    );
    assert_eq!(disk.read(file)?, original);
    assert!(
        broken
            .stage(Changes::from([(format!("{BASELINE}{file}"), None)]))
            .is_err()
    );
    let saved = broken.save(Changes::new())?;
    assert_eq!(broken.revision(), saved.base_revision());
    let repaired = saved.stage(Changes::from([(file.into(), Some(original))]))?;
    assert!(repaired.diff(None)?.is_empty());
    assert!(
        !repaired
            .check(Some("Detail"))?
            .iter()
            .any(|issue| issue["code"] == "invalid-yaml")
    );
    assert_ne!(repaired.base_revision(), disk.base_revision());
    assert_eq!(repaired.revision(), disk.base_revision());
    Ok(())
}

#[test]
fn recovery_cannot_overwrite_or_clear_newer_edits_or_publish_a_stale_review() -> Result<()> {
    let (_dir, path) = new_project();
    let first = Project::open(&path)?;
    let second = Project::open(&path)?;
    let draft = first.stage(rename("Draft", &first))?;
    let one = Some(b"first".as_slice());
    let two = Some(b"second".as_slice());
    assert_eq!(first.read_recovery()?, None);
    draft.update_recovery(None, one)?;
    assert_eq!(second.read_recovery()?.as_deref(), one);
    assert_eq!(first.files(), Project::open(&path)?.files());
    assert!(second.update_recovery(None, two).is_err());
    assert!(
        second
            .save_reviewed(rename("Conflict", &second), None)
            .is_err()
    );
    second.update_recovery(one, two)?;
    assert_eq!(
        error_code(&draft.update_recovery(one, None).unwrap_err()),
        "draft_conflict"
    );
    assert!(draft.save_reviewed(Changes::new(), one).is_err());
    assert!(!path.join(HISTORY).exists());
    assert_eq!(first.files(), Project::open(&path)?.files());
    assert_eq!(first.read_recovery()?.as_deref(), two);
    let lock = journal::lock(&path)?;
    assert!(draft.update_recovery(two, one).is_err());
    assert!(draft.read_recovery().is_err());
    drop(lock);
    let saved = draft.save_reviewed(Changes::new(), two)?;
    assert_eq!(saved.name(), "Draft");
    assert_eq!(saved.read_recovery()?.as_deref(), two);
    saved.update_recovery(two, None)?;
    assert_eq!(saved.read_recovery()?, None);
    assert_eq!(saved.files(), Project::open(&path)?.files());
    Ok(())
}

#[test]
fn recovery_bounds_bytes_and_rejects_non_files() -> Result<()> {
    let (_dir, path) = new_project();
    let project = Project::open(&path)?;
    let recovery = path.join(".editor/native-draft.json");
    assert!(
        project
            .update_recovery(None, Some(&vec![0; MAX_JSON + 1]))
            .is_err()
    );
    assert!(!recovery.exists());
    fs::File::create_new(&recovery)?.set_len((MAX_JSON + 1) as u64)?;
    assert!(project.read_recovery().is_err());
    assert!(project.update_recovery(None, Some(b"small")).is_err());
    fs::remove_file(&recovery)?;
    fs::create_dir(&recovery)?;
    assert!(project.read_recovery().is_err());
    assert!(project.update_recovery(None, Some(b"draft")).is_err());
    assert!(recovery.is_dir());
    #[cfg(unix)]
    {
        fs::remove_dir(&recovery)?;
        let metadata = project.read(METADATA)?;
        let target = path.join(METADATA);
        for link in [
            std::os::unix::fs::symlink::<&PathBuf, &PathBuf>,
            fs::hard_link::<&PathBuf, &PathBuf>,
        ] {
            link(&target, &recovery)?;
            assert!(project.read_recovery().is_err());
            assert!(project.update_recovery(Some(&metadata), None).is_err());
            assert_eq!(fs::read(path.join(METADATA))?, metadata);
            fs::remove_file(&recovery)?;
        }
    }
    Ok(())
}

#[test]
fn export_zip_keeps_the_reviewed_edits_and_baseline_without_private_files() -> Result<()> {
    use crate::bundle::Document;
    let dir = tempfile::tempdir()?;
    let root = dir.path().canonicalize()?;
    let path = root.join("Original.deifinu");
    let input = Path::new(env!("CARGO_MANIFEST_DIR")).join("../examples/render-demo.deifinu");
    create(&path, Some(&input))?;
    fs::write(path.join("source/unlisted.txt"), b"unrelated")?;
    fs::write(path.join(".editor/private.txt"), b"unrelated")?;
    let original = Project::open(&path)?;
    let saved = original.save(rename("Saved", &original))?;
    saved.update_recovery(None, Some(b"private draft"))?;
    let detail = "source/DemoStation/DemoPanel/Screens/Detail.screen.hmi.yml";
    let moved = saved.stage(plan(
        &saved,
        json!({"screen":"Detail","operations":[{"op":"moveItem","item":"Track","left":44,"top":56}]}),
    )?)?;
    let staged = moved.stage(plan(
        &moved,
        json!({"operations":[{"op":"createScreen","name":"Panel","width":640,"height":360}]}),
    )?)?;
    let document = Document::from_project(&staged)?;
    assert!(document.files.contains_key("source/unlisted.txt"));
    assert_ne!(saved.read(detail)?, staged.read(detail)?);
    let other = "source/DemoStation/DemoPanel/Screens/Overview.screen.hmi.yml";
    fs::write(path.join(other), b"changed by another editor")?;
    assert_eq!(
        error_code(&staged.save(Changes::new()).unwrap_err()),
        "project_changed"
    );
    let archive = root.join("Exports/Reviewed.zip");
    staged.export_zip(&document, &archive)?;
    assert_eq!(fs::read(path.join(detail))?, saved.read(detail)?);
    assert_eq!(fs::read(path.join(other))?, b"changed by another editor");
    assert_eq!(saved.read_recovery()?.unwrap(), b"private draft");
    assert!(path.join(HISTORY).is_file());

    let preview = Document::open(&archive)?;
    assert_eq!(preview.screens, document.screens);
    assert_eq!(preview.files[detail], staged.read(detail)?);
    assert_eq!(preview.files[other], document.files[other]);
    assert_eq!(
        preview.files[&format!("{BASELINE}{detail}")],
        saved.read(detail)?
    );
    assert_eq!(preview.files[METADATA], staged.read(METADATA)?);
    for entry in [
        "source/unlisted.txt",
        HISTORY,
        ".editor/write.lock",
        ".editor/private.txt",
        ".editor/native-draft.json",
    ] {
        assert!(!preview.files.contains_key(entry), "{entry}");
    }
    let copy = root.join("Extracted.deifinu");
    let mut zip = zip::ZipArchive::new(fs::File::open(&archive)?)?;
    assert_eq!(
        zip.by_name(detail)?.compression(),
        zip::CompressionMethod::Stored
    );
    zip.extract(&copy)?;
    let reopened = Project::open(&copy)?;
    assert!(reopened.screen("Panel")?.draft);
    assert_eq!(reopened.diff(None)?, staged.diff(None)?);
    assert!(reopened.read_recovery()?.is_none());
    assert_eq!(error_code(&undo(&copy).unwrap_err()), "nothing_to_undo");
    assert_eq!(
        reopened.save(rename("Continued", &reopened))?.name(),
        "Continued"
    );

    fs::write(path.join(BASELINE).join(detail), b"changed baseline")?;
    let failed = root.join("Unverified.zip");
    assert!(staged.export_zip(&document, &failed).is_err());
    assert!(!failed.exists());
    Ok(())
}

#[test]
fn export_zip_rejects_mismatched_bytes_nested_paths_and_overwrites() -> Result<()> {
    let (dir, root) = new_project();
    let destination = dir.path().canonicalize()?.join("Alternate.deifinu");
    let project = Project::open(&root)?;
    let mut doc = crate::bundle::Document::from_project(&project)?;
    let staged = project.stage(rename("Changed", &project))?;
    assert!(staged.export_zip(&doc, &destination).is_err());
    assert!(!destination.exists());
    assert!(
        project
            .export_zip(&doc, &root.join("nested/backup.zip"))
            .is_err()
    );
    assert!(!root.join("nested").exists());
    #[cfg(unix)]
    {
        let link = destination.with_extension("alias");
        std::os::unix::fs::symlink(&root, &link)?;
        assert!(project.export_zip(&doc, &link.join("backup.zip")).is_err());
        assert!(!root.join("backup.zip").exists());
    }
    project.export_zip(&doc, &destination)?;
    let original = fs::read(&destination)?;
    assert!(
        staged
            .export_zip(
                &crate::bundle::Document::from_project(&staged)?,
                &destination
            )
            .is_err()
    );
    assert_eq!(fs::read(&destination)?, original);
    let missing = destination.with_extension("zip");
    doc.files.remove(MANIFEST);
    assert!(project.export_zip(&doc, &missing).is_err());
    assert!(!missing.exists());
    Ok(())
}

#[test]
fn reviewed_undo_refuses_a_newer_save_or_another_windows_draft() -> Result<()> {
    let (_dir, path) = new_project();
    let project = Project::open(&path)?;
    let first = project.save(rename("First", &project))?;
    let latest = first.save(rename("Other window", &first))?;
    let history = fs::read(path.join(HISTORY))?;
    assert_eq!(
        error_code(&first.undo_reviewed().unwrap_err()),
        "project_changed"
    );
    assert!(
        latest
            .stage(rename("Unsaved", &latest))?
            .undo_reviewed()
            .is_err()
    );
    let recovery = Some(b"unsaved".as_slice());
    latest.update_recovery(None, recovery)?;
    assert_eq!(
        error_code(&latest.undo_reviewed().unwrap_err()),
        "draft_conflict"
    );
    assert_eq!(latest.read_recovery()?.as_deref(), recovery);
    assert_eq!(Project::open(&path)?.files(), latest.files());
    assert_eq!(fs::read(path.join(HISTORY))?, history);
    latest.update_recovery(recovery, None)?;
    assert_eq!(latest.undo_reviewed()?, vec![MANIFEST]);
    assert_eq!(Project::open(&path)?.files(), first.files());
    Ok(())
}

#[test]
fn verifying_a_draft_before_closing_checks_both_files_and_never_mutates() -> Result<()> {
    let (_dir, path) = new_project();
    let disk = Project::open(&path)?;
    let draft = disk.stage(rename("Unsaved", &disk))?;
    let bytes = b"reviewed draft";
    assert!(draft.verify_recovery(bytes).is_err());
    draft.update_recovery(None, Some(bytes))?;
    draft.verify_recovery(bytes)?;
    assert_eq!(
        error_code(&draft.verify_recovery(b"another draft").unwrap_err()),
        "draft_conflict"
    );
    let writer = journal::lock(&path)?;
    assert!(draft.verify_recovery(bytes).is_err());
    drop(writer);
    let interrupted = path.join(".editor/transaction");
    fs::create_dir(&interrupted)?;
    fs::write(interrupted.join("preparing.json"), b"partial")?;
    assert!(draft.verify_recovery(bytes).is_err());
    assert_eq!(fs::read(interrupted.join("preparing.json"))?, b"partial");
    let latest = disk.save(rename("Another save", &disk))?;
    assert_eq!(
        error_code(&draft.verify_recovery(bytes).unwrap_err()),
        "project_changed"
    );
    assert_eq!(draft.read_recovery()?.as_deref(), Some(bytes.as_slice()));
    assert_eq!(Project::open(&path)?.files(), latest.files());
    Ok(())
}
