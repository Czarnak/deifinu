use super::*;

fn project() -> Result<(tempfile::TempDir, PathBuf, PathBuf)> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().join("Recovery.deifinu");
    create(&root, None)?;
    fs::create_dir(root.join("source"))?;
    let tx = root.join(DIR);
    fs::create_dir(&tx)?;
    Ok((dir, root, tx))
}

fn pending(tx: &Path, entries: Value) -> Result<()> {
    fs::write(tx.join("pending.json"), serde_json::to_vec(&entries)?)?;
    Ok(())
}

#[test]
fn legacy_metadata_gap_recovers_but_a_forged_preimage_does_not_authorize_other_changes()
-> Result<()> {
    let (_dir, root, tx) = project()?;
    let before = fs::read(root.join(METADATA))?;
    fs::rename(root.join(METADATA), tx.join("0.before"))?;
    fs::write(tx.join("0.stage"), b"new metadata")?;
    fs::write(root.join("source/created"), b"created")?;
    pending(
        &tx,
        json!([
            {"Path":METADATA, "BeforeHash":hash(&before), "AfterHash":hash(b"new metadata")},
            {"Path":"source/created", "BeforeHash":null, "AfterHash":hash(b"created")}
        ]),
    )?;
    fs::write(tx.join("0.before"), b"corrupt")?;
    assert!(Project::open(&root).is_err());
    assert_eq!(fs::read(root.join("source/created"))?, b"created");
    assert!(tx.join("pending.json").is_file());
    fs::write(tx.join("0.before"), &before)?;
    Project::open(&root)?;
    assert_eq!(fs::read(root.join(METADATA))?, before);
    assert!(!root.join("source/created").exists());
    assert!(!tx.exists());
    Ok(())
}

#[test]
fn retries_keep_external_edits_and_report_conflicts_in_reverse_order() -> Result<()> {
    let (_dir, root, tx) = project()?;
    let file = root.join("source/replaced");
    let created = root.join("source/created");
    fs::write(&file, b"external")?;
    fs::write(&created, b"external")?;
    fs::write(tx.join("0.before"), b"old")?;
    fs::write(tx.join("1.before"), b"deleted")?;
    pending(
        &tx,
        json!([
            {"Path":"source/replaced", "BeforeHash":hash(b"old"), "AfterHash":hash(b"new")},
            {"Path":"source/deleted", "BeforeHash":hash(b"deleted"), "AfterHash":null},
            {"Path":"source/created", "BeforeHash":null, "AfterHash":hash(b"created")}
        ]),
    )?;
    let error = recover(&root).unwrap_err();
    assert_eq!(
        error.to_string(),
        "Could not safely recover these files: source/created, source/replaced. The recovery journal is still present."
    );
    assert_eq!(fs::read(&file)?, b"external");
    assert_eq!(fs::read(&created)?, b"external");
    assert_eq!(fs::read(root.join("source/deleted"))?, b"deleted");
    assert_eq!(fs::read(tx.join("0.before"))?, b"old");
    fs::write(root.join("source/deleted"), b"later")?;
    fs::write(&file, b"new")?;
    fs::write(&created, b"created")?;
    recover(&root)?;
    assert_eq!(fs::read(&file)?, b"old");
    assert_eq!(fs::read(root.join("source/deleted"))?, b"later");
    assert!(!created.exists());
    assert!(!tx.exists());
    Ok(())
}

#[test]
fn interrupted_restore_keeps_both_recovery_copies_until_the_gap_is_closed() -> Result<()> {
    let (_dir, root, tx) = project()?;
    let target = root.join("source/replaced");
    fs::write(tx.join("0.before"), b"original")?;
    fs::write(tx.join("0.displaced"), b"published")?;
    fs::write(tx.join("0.restore"), b"wrong")?;
    pending(
        &tx,
        json!([{
            "Path":"source/replaced", "BeforeHash":hash(b"original"), "AfterHash":hash(b"published")
        }]),
    )?;
    assert!(recover(&root).is_err());
    assert!(!target.exists());
    assert_eq!(fs::read(tx.join("0.restore"))?, b"wrong");
    fs::write(tx.join("0.restore"), b"original")?;
    fs::write(&target, b"published")?;
    assert!(recover(&root).is_err());
    assert_eq!(fs::read(&target)?, b"published");
    assert_eq!(fs::read(tx.join("0.restore"))?, b"original");
    assert_eq!(fs::read(tx.join("0.before"))?, b"original");
    fs::rename(&target, root.join("external.keep"))?;
    recover(&root)?;
    assert_eq!(fs::read(&target)?, b"original");
    assert!(!tx.exists());
    Ok(())
}

#[test]
fn a_reverted_target_consumes_a_verified_stale_restore_before_retrying_other_conflicts()
-> Result<()> {
    let (_dir, root, tx) = project()?;
    let target = root.join("source/replaced");
    fs::write(&target, b"old")?;
    fs::write(root.join("source/created"), b"external")?;
    fs::write(tx.join("0.before"), b"old")?;
    fs::write(tx.join("0.restore"), b"old")?;
    pending(
        &tx,
        json!([
            {"Path":"source/replaced","BeforeHash":hash(b"old"),"AfterHash":hash(b"new")},
            {"Path":"source/created","BeforeHash":null,"AfterHash":hash(b"created")}
        ]),
    )?;
    assert!(recover(&root).is_err());
    assert!(!tx.join("0.restore").exists());
    fs::write(&target, b"new")?;
    fs::rename(root.join("source/created"), root.join("external.keep"))?;
    recover(&root)?;
    assert_eq!(fs::read(&target)?, b"new");
    assert!(!tx.exists());
    Ok(())
}

#[test]
fn intercepted_external_replacement_is_returned_and_all_evidence_is_kept() -> Result<()> {
    let (_dir, root, tx) = project()?;
    let target = root.join("source/replaced");
    fs::write(&target, b"original")?;
    fs::write(tx.join("0.before"), b"original")?;
    fs::write(tx.join("0.displaced"), b"external")?;
    pending(
        &tx,
        json!([{
            "Path":"source/replaced", "BeforeHash":hash(b"original"), "AfterHash":hash(b"published")
        }]),
    )?;
    for _ in 0..2 {
        assert!(recover(&root).is_err());
        assert_eq!(fs::read(&target)?, b"external");
        assert_eq!(fs::read(tx.join("0.displaced"))?, b"external");
        assert_eq!(fs::read(tx.join("0.external"))?, b"original");
        assert_eq!(fs::read(tx.join("0.before"))?, b"original");
        assert!(tx.join("pending.json").is_file());
    }
    Ok(())
}

#[test]
fn positional_metadata_backup_cannot_claim_project_ownership() -> Result<()> {
    let (_dir, root, tx) = project()?;
    let positional = b"[1,[],null]";
    fs::rename(root.join(METADATA), root.join("original.keep"))?;
    fs::write(tx.join("0.before"), positional)?;
    fs::write(tx.join("0.stage"), b"next")?;
    fs::write(root.join("source/keep"), b"outside")?;
    pending(
        &tx,
        json!([
            {"Path":METADATA,"BeforeHash":hash(positional),"AfterHash":hash(b"next")},
            {"Path":"source/keep","BeforeHash":null,"AfterHash":hash(b"outside")}
        ]),
    )?;
    assert!(recover(&root).is_err());
    assert_eq!(fs::read(root.join("source/keep"))?, b"outside");
    assert_eq!(fs::read(tx.join("0.before"))?, positional);
    assert!(tx.join("pending.json").is_file());
    Ok(())
}

#[test]
fn positional_arrays_cannot_authorize_journal_entries() -> Result<()> {
    let (_dir, root, tx) = project()?;
    let target = root.join("source/keep");
    fs::write(&target, b"outside")?;
    pending(&tx, json!([["source/keep", null, hash(b"outside"), null]]))?;
    assert!(recover(&root).is_err());
    assert_eq!(fs::read(&target)?, b"outside");
    assert!(tx.join("pending.json").is_file());
    Ok(())
}

#[test]
fn unrelated_manifest_cannot_authorize_restoring_a_foreign_path() -> Result<()> {
    let (_dir, root, tx) = project()?;
    let snapshot = br#"{"contents":{"screens":["notes.json"]}}"#;
    fs::write(tx.join("manifest.before"), snapshot)?;
    fs::write(root.join("notes.json"), b"outside")?;
    pending(
        &tx,
        json!([{
            "Path":"notes.json", "BeforeHash":null, "AfterHash":hash(b"outside"),
            "UnchangedManifestHash":hash(snapshot)
        }]),
    )?;
    assert!(recover(&root).is_err());
    assert_eq!(fs::read(root.join("notes.json"))?, b"outside");
    assert!(tx.join("pending.json").is_file());
    Ok(())
}

#[test]
fn matching_a_baseline_cannot_authorize_removing_a_foreign_path_from_an_unpublished_manifest()
-> Result<()> {
    let (_dir, root, tx) = project()?;
    let before = fs::read(root.join(MANIFEST))?;
    let after = br#"{"contents":{"screens":["notes.json"]}}"#;
    fs::write(tx.join("manifest.before"), &before)?;
    fs::write(tx.join("manifest.after"), after)?;
    fs::write(root.join("notes.json"), b"outside")?;
    pending(
        &tx,
        json!([
            {"Path":MANIFEST,"BeforeHash":hash(&before),"AfterHash":hash(after)},
            {"Path":"notes.json","BeforeHash":null,"AfterHash":hash(b"outside")}
        ]),
    )?;
    // Neither snapshots alone nor a still-staged manifest can establish
    // publication of a later item in the transaction.
    for staged in [false, true] {
        if staged {
            fs::write(tx.join("0.stage"), after)?;
        }
        assert!(recover(&root).is_err());
        assert_eq!(fs::read(root.join("notes.json"))?, b"outside");
        assert!(tx.join("pending.json").is_file());
    }
    Ok(())
}

#[test]
fn custom_creation_requires_a_reachable_save_prefix_before_the_staged_manifest() -> Result<()> {
    let (_dir, root, tx) = project()?;
    let before = fs::read(root.join(MANIFEST))?;
    let after = br#"{"contents":{"screens":["new.json"]}}"#;
    fs::write(tx.join("manifest.before"), &before)?;
    fs::write(tx.join("manifest.after"), after)?;
    fs::write(tx.join("0.stage"), b"new source")?;
    fs::write(tx.join("2.stage"), after)?;
    fs::write(root.join("new.json"), b"new view")?;
    pending(
        &tx,
        json!([
            {"Path":"source/new","BeforeHash":null,"AfterHash":hash(b"new source")},
            {"Path":"new.json","BeforeHash":null,"AfterHash":hash(b"new view")},
            {"Path":MANIFEST,"BeforeHash":hash(&before),"AfterHash":hash(after)}
        ]),
    )?;
    assert!(recover(&root).is_err());
    assert_eq!(fs::read(root.join("new.json"))?, b"new view");
    assert!(tx.join("pending.json").is_file());

    fs::rename(tx.join("0.stage"), root.join("source/new"))?;
    recover(&root)?;
    assert!(!root.join("new.json").exists());
    assert!(!root.join("source/new").exists());
    assert_eq!(fs::read(root.join(MANIFEST))?, before);
    assert!(!tx.exists());
    Ok(())
}

#[test]
fn recovered_manifest_keeps_the_next_writers_changes_on_retry() -> Result<()> {
    let (_dir, root, tx) = project()?;
    let before = br#"{"contents":{"screens":[]}}"#;
    let after = br#"{"contents":{"screens":["new.json"]}}"#;
    let external = fs::read(root.join(MANIFEST))?;
    fs::write(tx.join("manifest.before"), before)?;
    fs::write(tx.join("manifest.after"), after)?;
    fs::write(tx.join("1.before"), before)?;
    fs::write(tx.join("1.displaced"), after)?;
    fs::write(root.join("new.json"), b"new view")?;
    pending(
        &tx,
        json!([
            {"Path":"new.json","BeforeHash":null,"AfterHash":hash(b"new view")},
            {"Path":MANIFEST,"BeforeHash":hash(before),"AfterHash":hash(after)}
        ]),
    )?;
    recover(&root)?;
    assert!(!root.join("new.json").exists());
    assert_eq!(fs::read(root.join(MANIFEST))?, external);
    assert!(!tx.exists());
    Ok(())
}

#[test]
fn published_custom_view_changes_restore_the_old_manifest_and_membership() -> Result<()> {
    let (_dir, root, tx) = project()?;
    let before = br#"{"contents":{"screens":["views/previous.json"]}}"#;
    let after = br#"{"contents":{"screens":["views/new.json"]}}"#;
    fs::create_dir(root.join("views"))?;
    fs::write(root.join(MANIFEST), after)?;
    fs::write(root.join("views/new.json"), b"new view")?;
    fs::write(tx.join("0.before"), b"old view")?;
    fs::write(tx.join("2.before"), before)?;
    fs::write(tx.join("manifest.before"), before)?;
    fs::write(tx.join("manifest.after"), after)?;
    pending(
        &tx,
        json!([
            {"Path":"views/previous.json","BeforeHash":hash(b"old view"),"AfterHash":null},
            {"Path":"views/new.json","BeforeHash":null,"AfterHash":hash(b"new view")},
            {"Path":MANIFEST,"BeforeHash":hash(before),"AfterHash":hash(after)}
        ]),
    )?;
    recover(&root)?;
    assert_eq!(fs::read(root.join("views/previous.json"))?, b"old view");
    assert!(!root.join("views/new.json").exists());
    assert_eq!(fs::read(root.join(MANIFEST))?, before);
    assert!(!tx.exists());
    Ok(())
}

#[test]
fn interrupted_custom_view_replacement_preserves_an_external_manifest_change() -> Result<()> {
    let (_dir, root, tx) = project()?;
    let external = fs::read(root.join(MANIFEST))?;
    let before = br#"{"contents":{"screens":["views/previous.json","views/later.json"]}}"#;
    fs::create_dir(root.join("views"))?;
    let view = root.join("views/previous.json");
    fs::write(&view, b"new view")?;
    let later = root.join("views/later.json");
    fs::write(&later, b"untouched")?;
    fs::write(tx.join("1.stage"), b"staged")?;
    fs::write(tx.join("manifest.before"), before)?;
    pending(
        &tx,
        json!([{
            "Path":"views/previous.json","BeforeHash":hash(b"old view"),"AfterHash":hash(b"new view"),
            "UnchangedManifestHash":hash(before)
        },{
            "Path":"views/later.json","BeforeHash":hash(b"untouched"),"AfterHash":hash(b"staged")
        }]),
    )?;
    fs::write(tx.join("0.before"), b"unrelated")?;
    assert!(recover(&root).is_err());
    assert_eq!(fs::read(&view)?, b"new view");
    fs::write(tx.join("0.before"), b"old view")?;
    recover(&root)?;
    assert_eq!(fs::read(&view)?, b"old view");
    assert_eq!(fs::read(&later)?, b"untouched");
    assert_eq!(fs::read(root.join(MANIFEST))?, external);
    assert!(!tx.exists());
    Ok(())
}

#[test]
fn desktop_numbered_faceplates_use_the_published_or_staged_manifest_without_snapshots() -> Result<()>
{
    for published in [false, true] {
        let (_dir, root, tx) = project()?;
        let before = fs::read(root.join(MANIFEST))?;
        let mut full: Value = serde_json::from_slice(&before)?;
        let definition = serde_json::to_vec(&json!({
            "type":"Lamp","version":"1.0","compiledName":"Lamp_V_1_0",
            "faceplate":{"properties":{"Width":80,"Height":60}},"screenItems":[]
        }))?;
        let stamp = crate::registry::content_hash(&definition, &BTreeMap::new())?;
        let path = format!("faceplates/0001/{stamp}/definition.json");
        full["registry"] = json!("Test");
        full["contents"]["faceplates"] = json!([{
            "type":"Lamp","version":"1.0","containedType":"Lamp_V_1_0",
            "contentHash":stamp,"path":path,"files":[]
        }]);
        let resources = [
            "source/Panel/HMI tags/Controls.hmi.yml",
            "source/Panel/Scripts/Motor.hmi.yml",
            "source/Panel/Scripts/Motor.hmi.js",
        ];
        if published {
            full["name"] = json!("Edited");
            full["contents"]["resources"] = json!(resources);
            for resource in resources {
                let file = root.join(resource);
                fs::create_dir_all(file.parent().unwrap())?;
                fs::write(file, b"resource")?;
            }
        }
        let after = serde_json::to_vec(&full)?;
        let target = root.join(&path);
        fs::create_dir_all(target.parent().unwrap())?;
        if published {
            fs::rename(root.join(MANIFEST), tx.join("1.before"))?;
            fs::write(root.join(MANIFEST), &after)?;
        } else {
            fs::write(tx.join("1.stage"), &after)?;
        }
        for bytes in [b"foreign".as_slice(), definition.as_slice()] {
            fs::write(&target, bytes)?;
            let mut entries = vec![
                json!({"Path":path,"BeforeHash":null,"AfterHash":hash(bytes)}),
                json!({"Path":MANIFEST,"BeforeHash":hash(&before),"AfterHash":hash(&after)}),
            ];
            if published {
                entries.extend(resources.map(|resource| {
                    json!({
                        "Path":resource,"BeforeHash":null,"AfterHash":hash(b"resource")
                    })
                }));
            }
            pending(&tx, Value::Array(entries))?;
            if bytes != definition.as_slice() {
                assert!(recover(&root).is_err());
                assert_eq!(fs::read(&target)?, bytes);
                assert!(tx.join("pending.json").is_file());
            } else {
                recover(&root)?;
                assert!(!target.exists());
                assert!(
                    resources
                        .iter()
                        .all(|resource| !root.join(resource).exists())
                );
                assert_eq!(fs::read(root.join(MANIFEST))?, before);
                assert!(!tx.exists());
            }
        }
    }
    Ok(())
}

#[test]
fn unexpected_journal_artifacts_cannot_consume_the_only_backup_or_pending_marker() -> Result<()> {
    let (_dir, root, tx) = project()?;
    fs::write(tx.join("0.before"), b"original")?;
    fs::write(tx.join("99.before"), b"foreign")?;
    pending(
        &tx,
        json!([{
            "Path":"source/deleted", "BeforeHash":hash(b"original"), "AfterHash":null
        }]),
    )?;
    assert!(recover(&root).is_err());
    assert_eq!(fs::read(tx.join("99.before"))?, b"foreign");
    assert_eq!(fs::read(tx.join("0.before"))?, b"original");
    assert!(tx.join("pending.json").is_file());
    Ok(())
}

#[test]
fn recovery_requires_a_completion_marker_to_discard_rollback_copies() -> Result<()> {
    let (_dir, root, tx) = project()?;
    fs::write(tx.join("0.before"), b"original")?;
    assert!(recover(&root).is_err());
    assert_eq!(fs::read(tx.join("0.before"))?, b"original");
    // Simulate interruption after rollback completed and before cleanup.
    fs::write(root.join("source/replaced"), b"later")?;
    fs::write(
        tx.join("committed.json"),
        serde_json::to_vec(&json!([{
            "Path":"source/replaced","BeforeHash":hash(b"original"),"AfterHash":hash(b"published")
        }]))?,
    )?;
    recover(&root)?;
    assert_eq!(fs::read(root.join("source/replaced"))?, b"later");
    assert!(!tx.exists());
    Ok(())
}
