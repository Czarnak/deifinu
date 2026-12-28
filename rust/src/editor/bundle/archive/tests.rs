use super::*;
use crate::batch;

fn original(root: &Path) -> Result<Project> {
    let path = root.join("Source.deifinu");
    create(
        &path,
        Some(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../examples/render-demo.deifinu")),
    )?;
    Project::open(&path)
}

fn edit(project: &Project, request: Value) -> Result<Project> {
    let plan = batch::apply(project, &request)?;
    ensure!(plan.success(), "{:?}", plan.diagnostics);
    project.stage(plan.changes)
}

#[test]
fn restores_changes_and_draft_without_rebasing_or_reading_the_original_again() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?;
    let saved = original(&root)?;
    let changed = edit(
        &saved,
        json!({"screen":"Detail","operations":[{"op":"moveItem","item":"Track","left":44,"top":56}]}),
    )?;
    let draft = edit(
        &changed,
        json!({"operations":[{"op":"createScreen","name":"Panel","width":640,"height":360}]}),
    )?;
    let archive = root.join("Export.zip");
    draft.export_zip(&Document::from_project(&draft)?, &archive)?;
    let mut doc = Document::open(&archive)?;
    Project::check_archive(&doc)?;
    doc.files
        .insert("source/unlisted.bin".into(), b"unrelated".to_vec());
    // Simulate the original archive changing after the review.
    fs::write(&archive, b"replaced")?;
    let target = root.join("Editable.deifinu");
    Project::restore_archive(&target, &doc)?;
    assert_eq!(fs::read(&archive)?, b"replaced");
    let restored = Project::open(&target)?;
    assert_eq!(restored.revision(), draft.revision());
    assert_eq!(restored.diff(None)?, draft.diff(None)?);
    assert!(restored.screen("Panel")?.draft);
    assert!(!restored.screen("Detail")?.draft);
    assert!(!target.join("source/unlisted.bin").exists());
    assert!(restored.read_recovery()?.is_none());
    assert!(!target.join(HISTORY).exists());
    assert!(Project::restore_archive(&target, &doc).is_err());
    assert_eq!(Project::open(&target)?.revision(), draft.revision());
    Ok(())
}

#[test]
fn rejects_stale_metadata_unsafe_paths_and_untrusted_editor_state_before_publish() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?;
    let saved = original(&root)?;
    let archive = root.join("Export.deifinu");
    saved.export_zip(&Document::from_project(&saved)?, &archive)?;
    let mut doc = Document::open(&archive)?;
    let target = root.join("Editable.deifinu");
    let reject = |doc: &Document| {
        assert!(Project::check_archive(doc).is_err());
        assert!(Project::restore_archive(&target, doc).is_err());
        assert!(!target.exists());
    };
    let baseline = doc
        .files
        .keys()
        .find(|p| p.starts_with(BASELINE))
        .unwrap()
        .clone();
    let bytes = doc.files.remove(&baseline).unwrap();
    reject(&doc);
    doc.files
        .insert(baseline.clone(), b"forged original".to_vec());
    reject(&doc);
    doc.files.insert(baseline, bytes);
    let meta = doc.files.remove(METADATA).unwrap();
    reject(&doc);
    for bogus in [
        json!({"version":2,"baseline":[]}),
        json!({"version":2,"baseline":[],"drafts":[{"sourcePath":"missing","viewPath":"missing"}]}),
        json!({"version":1,"baseline":[{"path":"source/../../escape","hash":hash(b"")}]}),
    ] {
        doc.files
            .insert(METADATA.into(), serde_json::to_vec(&bogus)?);
        reject(&doc);
    }
    doc.files.insert(METADATA.into(), meta);
    for path in [
        HISTORY,
        ".editor/native-draft.json",
        ".editor/transaction/pending.json",
        ".EDITOR/project.json",
        "../escape",
        "source",
        "BUNDLE.JSON",
    ] {
        doc.files.insert(path.into(), b"untrusted".to_vec());
        reject(&doc);
        doc.files.remove(path);
    }
    Project::check_archive(&doc)?;
    // Fewer than the archive file limit, but each implies two new folders.
    for i in 0..=MAX_ENTRIES / 2 {
        doc.files.insert(format!("extra{i}/sub/file"), vec![]);
    }
    assert!(doc.files.len() <= MAX_ENTRIES);
    reject(&doc);
    assert!(!root.join("escape").exists());
    Ok(())
}

#[cfg(unix)]
#[test]
fn rejects_destination_with_a_symlink_ancestor() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?;
    let saved = original(&root)?;
    let archive = root.join("Export.zip");
    saved.export_zip(&Document::from_project(&saved)?, &archive)?;
    std::os::unix::fs::symlink(&root, root.join("link"))?;
    assert!(
        Project::restore_archive(&root.join("link/Test.deifinu"), &Document::open(&archive)?)
            .is_err()
    );
    assert!(!root.join("Test.deifinu").exists());
    Ok(())
}
