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
