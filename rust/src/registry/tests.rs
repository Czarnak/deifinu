use super::*;
use crate::vci::Registry as _;
use std::fs;

const TOKEN: &str = "DemoValve_V_1_0";
const HASH: &str = "d4b2bf3f46410e85b89c59729b0ad2f7a879a8f256488825c3e939fad3fedc50";
const DEFINITION: &str = r#"{
    "type": "DemoValve", "version": "1.0", "compiledName": "DemoValve_V_1_0",
    "source": "decoded-capture-a",
    "screenItems": [{"Graphic": {"graphic": "graphics/symbol.png"}, "left": 7}]
}"#;

fn capture(root: &Path) -> PathBuf {
    let capture = root.join("capture");
    let version = capture.join("DemoValve/v1.0");
    fs::create_dir_all(version.join("graphics")).unwrap();
    fs::write(capture.join("DemoValve/_type.json"), r#"{"name":"DemoValve","versions":[{"versionNumber":"1.0","Guid":"d9b544ea-2d78-4cd7-a7d2-4eb52bd33f71"}]}"#).unwrap();
    fs::write(version.join("DemoValve.json"), DEFINITION).unwrap();
    fs::write(version.join("DemoValve.xml"), "<Faceplate />").unwrap();
    fs::write(version.join("graphics/symbol.png"), [1, 2, 3]).unwrap();
    fs::write(version.join("graphics/unused.png"), [4, 5, 6]).unwrap();
    capture
}

#[test]
fn imports_reopens_resolves_conflicts_and_checks_for_tampering() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let capture = capture(dir.path());
    let path = dir.path().join("registry");
    let mut store = Registry::open(&path)?;
    assert!(!path.exists());
    assert_eq!(store.add(&capture)?["added"], 1);
    let list = store.list();
    assert_eq!(list["entries"][0]["contentHash"], HASH);
    assert_eq!(
        list["entries"][0]["versionGuid"],
        "d9b544ea-2d78-4cd7-a7d2-4eb52bd33f71"
    );
    let entry = path.join("entries").join(HASH);
    assert_eq!(
        fs::read_to_string(entry.join("definition.json"))?,
        DEFINITION
    );
    assert!(entry.join("decoded.xml").is_file());
    assert!(!entry.join("graphics/unused.png").exists());

    fs::write(
        capture.join("DemoValve/v1.0/DemoValve.json"),
        r#"{
      "screenItems":[{"left":7,"Graphic":{"graphic":"graphics/symbol.png"}}],
      "compiledName":"DemoValve_V_1_0","version":"1.0","type":"DemoValve","source":"b"}"#,
    )?;
    assert_eq!(store.add(&capture)?["existing"], 1);
    fs::write(
        capture.join("DemoValve/v1.0/graphics/symbol.png"),
        [1, 2, 4],
    )?;
    assert_eq!(store.add(&capture)?["conflicts"], 1);
    assert!(matches!(store.resolve(TOKEN)?, Resolution::Conflict));
    assert!(matches!(
        store.resolve("demovalve_V_1_0")?,
        Resolution::Missing
    ));
    assert!(store.select(TOKEN, &"0".repeat(64)).is_err());
    store.select(TOKEN, &HASH.to_uppercase())?;
    let Resolution::Resolved {
        metadata, files, ..
    } = Registry::open(&path)?.resolve(TOKEN)?
    else {
        panic!()
    };
    assert_eq!(metadata["contentHash"], HASH);
    assert_eq!(files["graphics/symbol.png"], vec![1, 2, 3]);
    assert!(definition_matches(&entry, &metadata)?);
    fs::write(entry.join("graphics/symbol.png"), [3, 2, 1])?;
    assert!(!definition_matches(&entry, &metadata)?);
    assert!(Registry::open(&path).is_err());
    Ok(())
}

#[test]
fn registering_an_existing_hash_publishes_only_new_evidence_warnings_and_choices() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let capture = capture(dir.path());
    let root = dir.path().join("registry");
    let mut store = Registry::open(&root)?;
    store.add(&capture)?;
    let catalog = root.join("catalog.json");
    let warning = json!({"code":"rdf-tag-quality","containedType":TOKEN,"severity":1,
        "message":"A&B","path":"Valve"});
    let evidence = json!({"sourceSnapshot":"🔧","definitionHash":HASH,"dependencies":[
        {"sha256":HASH,"reference":{"name":"Über","kind":1}}
    ]});
    let (entries, _) = package::capture(&capture)?;
    let result = store.import(
        entries,
        vec![warning.clone()],
        vec![evidence.clone()],
        &BTreeMap::from([(TOKEN.into(), HASH.into())]),
    )?;
    assert_eq!(result["existing"], 1);
    assert_eq!(result["added"], 0);
    let expected = r#"{"formatVersion":1,"entries":["HASH"],"choices":{"DemoValve_V_1_0":"HASH"},"evidence":[{"definitionHash":"HASH","sourceSnapshot":"\uD83D\uDD27","dependencies":[{"reference":{"kind":1,"name":"\u00DCber","objectId":null,"elementId":null},"sha256":"HASH"}]}],"warnings":{"HASH":[{"path":"Valve","message":"A\u0026B","code":"rdf-tag-quality","containedType":"DemoValve_V_1_0","severity":1}]}}"#.replace("HASH", HASH);
    assert_eq!(fs::read_to_string(&catalog)?, expected);
    let mut reopened = Registry::open(&root)?;
    assert_eq!(reopened.list()["entries"][0]["warnings"][0], warning);
    reopened.add(&capture)?;
    let (entries, _) = package::capture(&capture)?;
    reopened.import(entries, vec![], vec![evidence.clone()], &BTreeMap::new())?;
    assert_eq!(fs::read_to_string(&catalog)?, expected);

    let (entries, _) = package::capture(&capture)?;
    let mut conflicting = evidence;
    conflicting["dependencies"][0]["sha256"] = json!("0".repeat(64));
    let err = reopened
        .import(entries, vec![], vec![conflicting], &BTreeMap::new())
        .unwrap_err();
    assert!(err.to_string().contains("different evidence"));
    assert_eq!(reopened.index_bytes()?, expected.as_bytes());
    assert_eq!(fs::read_to_string(catalog)?, expected);
    Ok(())
}

#[test]
fn index_orders_choices_and_snapshots_as_utf16_and_skips_empty_warnings() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut store = Registry::open(&dir.path().join("registry"))?;
    for key in ["\u{e000}", "🚀"] {
        store.index.choices.insert(key.into(), HASH.into());
        store
            .index
            .evidence
            .push(json!({"definitionHash":HASH,"sourceSnapshot":key,"dependencies":[]}));
    }
    store.index.warnings.insert(HASH.into(), vec![]);
    let bytes = String::from_utf8(store.index_bytes()?)?;
    assert!(bytes.contains(r#""choices":{"\uD83D\uDE80":"#));
    assert!(
        bytes.contains(r#""sourceSnapshot":"\uD83D\uDE80","dependencies":[]},{"definitionHash""#)
    );
    assert!(!bytes.contains("warnings"));
    Ok(())
}

#[test]
fn invalid_selection_does_not_publish_staged_entries() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let capture = capture(dir.path());
    let root = dir.path().join("registry");
    let mut store = Registry::open(&root)?;
    let (entries, _) = package::capture(&capture)?;
    let choices = BTreeMap::from([("Other".into(), HASH.into())]);
    assert!(store.import(entries, vec![], vec![], &choices).is_err());
    assert!(store.entries.is_empty());
    assert!(!root.exists());
    Ok(())
}

#[test]
fn nullable_warnings_reopen_and_invalid_simulation_warnings_are_rejected() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let capture = capture(dir.path());
    let root = dir.path().join("registry");
    let mut store = Registry::open(&root)?;
    store.add(&capture)?;
    let catalog = root.join("catalog.json");
    let mut index: Value = serde_json::from_slice(&fs::read(&catalog)?)?;
    index["warnings"] = Value::Null;
    fs::write(&catalog, index.to_string())?;
    assert_eq!(Registry::open(&root)?.index_bytes()?, store.index_bytes()?);
    index["warnings"][HASH] = json!([{
        "path": "Pump", "message": "Unsupported warning", "severity": 1,
        "code": "unknown", "containedType": TOKEN
    }]);
    fs::write(catalog, index.to_string())?;
    assert_eq!(
        Registry::open(&root).err().unwrap().to_string(),
        "Invalid faceplate registry warning."
    );
    Ok(())
}

#[test]
fn missing_capture_and_invalid_selection_leave_the_registry_absent() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().join("registry");
    let missing = dir.path().join("absent");
    let mut store = Registry::open(&root)?;
    assert_eq!(
        store.add(&missing).unwrap_err().to_string(),
        format!("Could not find a part of the path '{}'.", missing.display())
    );
    assert_eq!(
        store.select(TOKEN, HASH).unwrap_err().to_string(),
        "Faceplate selection does not name an entry in the registry."
    );
    assert!(!root.exists());
    Ok(())
}

#[test]
fn failed_first_file_in_a_new_graphics_directory_does_not_block_retry() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let capture = capture(dir.path());
    let root = dir.path().join("registry");
    let mut store = Registry::open(&root)?;
    let (mut entries, _) = package::capture(&capture)?;
    // The path passes the portable path policy but exceeds the filesystem's
    // component limit only after the parent directories have been created.
    let path = format!("graphics/new/nested/{}.png", "a".repeat(300));
    entries[0].files.insert(path, vec![1]);
    assert!(
        store
            .import(entries, vec![], vec![], &BTreeMap::new())
            .is_err()
    );
    assert!(!root.join(".registry-transaction").exists());
    assert_eq!(store.add(&capture)?["added"], 1);
    Ok(())
}

#[test]
fn publication_rejects_an_unsafe_staged_path_before_writing_files() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let capture = capture(dir.path());
    let root = dir.path().join("registry");
    let mut store = Registry::open(&root)?;
    let (mut entries, _) = package::capture(&capture)?;
    entries[0].files.insert("../other".into(), vec![1]);
    assert!(
        store
            .import(entries, vec![], vec![], &BTreeMap::new())
            .is_err()
    );
    assert!(store.entries.is_empty());
    assert!(!root.exists());
    Ok(())
}

#[cfg(windows)]
#[test]
fn failed_catalog_replacement_preserves_the_old_registry_and_removes_new_folders() -> Result<()> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;

    let dir = tempfile::tempdir()?;
    let capture = capture(dir.path());
    let root = dir.path().join("registry");
    let mut store = Registry::open(&root)?;
    store.add(&capture)?;
    store.select(TOKEN, HASH)?;
    let before = store.index_bytes()?;
    let catalog = root.join("catalog.json");
    let _hold = fs::File::options()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(&catalog)?;
    store.select(TOKEN, HASH)?;
    fs::write(
        capture.join("DemoValve/v1.0/graphics/symbol.png"),
        [4, 5, 6],
    )?;
    assert!(store.add(&capture).is_err());
    assert_eq!(store.index_bytes()?, before);
    assert_eq!(fs::read(catalog)?, before);
    assert_eq!(fs::read_dir(root.join("entries"))?.count(), 1);
    assert!(!root.join(".registry-transaction").exists());
    Ok(())
}

#[test]
fn reports_missing_graphics_but_rejects_escaping_paths_and_invalid_definitions() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let capture = capture(dir.path());
    let path = dir.path().join("registry");
    let mut store = Registry::open(&path)?;
    let name = capture.join("DemoValve/v1.0/DemoValve.json");
    for invalid in [
        DEFINITION.replace("graphics/symbol.png", "graphics/../../symbol.png"),
        DEFINITION.replace(r#""left": 7"#, r#""left":7,"left":8"#),
        DEFINITION.replace(r#""left": 7"#, r#""elementId": 1.5"#),
    ] {
        fs::write(&name, invalid)?;
        let result = store.add(&capture)?;
        assert_eq!(result["added"], 0);
        assert_eq!(result["diagnostics"].as_array().unwrap().len(), 1);
        assert!(!path.exists());
    }
    fs::write(&name, DEFINITION)?;
    fs::remove_file(capture.join("DemoValve/v1.0/graphics/symbol.png"))?;
    let result = store.add(&capture)?;
    assert_eq!(result["added"], 1);
    assert_eq!(result["diagnostics"].as_array().unwrap().len(), 1);
    assert_eq!(
        store.list()["entries"][0]["missingGraphics"],
        json!(["graphics/symbol.png"])
    );
    Ok(())
}

#[test]
fn rejects_duplicate_choices_in_published_and_legacy_catalogs() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("registry");
    let mut store = Registry::open(&path)?;
    store.add(&capture(dir.path()))?;
    let duplicate = format!(r#"{{"{TOKEN}":"{HASH}","\u0044emoValve_V_1_0":"{HASH}"}}"#);
    let index = path.join("catalog.json");
    let raw = fs::read_to_string(&index)?;
    fs::write(
        &index,
        raw.replace(r#""choices":{}"#, &format!(r#""choices":{duplicate}"#)),
    )?;
    assert!(Registry::open(&path).is_err());
    fs::remove_file(index)?;
    fs::write(path.join("choices.json"), duplicate)?;
    assert!(Registry::open(&path).is_err());
    fs::write(
        path.join("choices.json"),
        format!(r#"{{"{TOKEN}":"{HASH}"}}"#),
    )?;
    assert_eq!(Registry::open(&path)?.index.choices[TOKEN], HASH);
    Ok(())
}

#[test]
fn concurrent_migration_retries_the_catalog_after_legacy_loading_fails() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let capture = capture(dir.path());
    let root = dir.path().join("registry");
    let mut store = Registry::open(&root)?;
    store.add(&capture)?;
    store.select(TOKEN, HASH)?;
    // Model an initial catalog miss followed by first publication while this
    // reader was enumerating legacy folders and choices.
    fs::write(root.join("choices.json"), "incomplete")?;
    let reopened = Registry::read_legacy_or_migrated(&root, true)?;
    assert_eq!(reopened.index_bytes()?, store.index_bytes()?);
    fs::remove_file(root.join("catalog.json"))?;
    assert!(Registry::open(&root).is_err());
    Ok(())
}

#[test]
fn recovers_an_interrupted_publication_and_keeps_choices() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let capture = capture(dir.path());
    let path = dir.path().join("registry");
    let mut store = Registry::open(&path)?;
    store.add(&capture)?;
    store.select(TOKEN, HASH)?;
    let mut other = Registry::open(&dir.path().join("other"))?;
    fs::write(
        capture.join("DemoValve/v1.0/graphics/symbol.png"),
        [4, 5, 6],
    )?;
    other.add(&capture)?;
    let second = other.entries.keys().next().unwrap();
    fs::rename(
        other.root.join("entries").join(second),
        path.join("entries").join(second),
    )?;
    let journal = path.join(".registry-transaction");
    fs::create_dir(&journal)?;
    fs::write(journal.join("created.json"), json!([second]).to_string())?;
    let mut reopened = Registry::open(&path)?;
    assert_eq!(reopened.entries.len(), 1);
    assert_eq!(reopened.add(&capture)?["added"], 1);
    assert!(!journal.exists());
    assert!(matches!(
        reopened.resolve(TOKEN)?,
        Resolution::Resolved { .. }
    ));
    Ok(())
}

#[test]
fn a_forged_journal_cannot_delete_unrelated_files_inside_a_hash_directory() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let capture = capture(dir.path());
    let root = dir.path().join("registry");
    let mut store = Registry::open(&root)?;
    store.add(&capture)?;
    let hash = "0".repeat(64);
    let orphan = root.join("entries").join(&hash);
    let stage = root.join(".registry-transaction");
    fs::create_dir(&orphan)?;
    fs::create_dir(&stage)?;
    fs::write(orphan.join("notes.txt"), "keep")?;
    fs::write(stage.join("created.json"), json!([hash]).to_string())?;
    assert!(store.select(TOKEN, &hash).is_err());
    assert_eq!(fs::read_to_string(orphan.join("notes.txt"))?, "keep");
    assert!(stage.join("created.json").exists());
    Ok(())
}

#[test]
fn recovery_checks_payload_and_exact_tree_in_both_entry_locations() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let capture = capture(dir.path());
    let root = dir.path().join("registry");
    let mut store = Registry::open(&root)?;
    let mut other = Registry::open(&dir.path().join("other"))?;
    other.add(&capture)?;
    fs::create_dir_all(root.join("entries"))?;
    fs::write(root.join("catalog.json"), store.index_bytes()?)?;
    let stage = root.join(".registry-transaction");
    fs::create_dir(&stage)?;
    fs::write(stage.join("created.json"), json!([HASH]).to_string())?;
    let orphan = root.join("entries").join(HASH);
    fs::rename(other.root.join("entries").join(HASH), &orphan)?;
    let extra = orphan.join("graphics/notes.txt");
    fs::write(&extra, "keep")?;
    assert!(store.add(&capture).is_err());
    assert_eq!(fs::read_to_string(&extra)?, "keep");
    fs::remove_file(extra)?;
    fs::write(orphan.join("graphics/symbol.png"), [0])?;
    assert!(store.add(&capture).is_err());
    assert!(orphan.exists());
    fs::write(orphan.join("graphics/symbol.png"), [1, 2, 3])?;
    let trash = stage.join(HASH);
    fs::rename(&orphan, &trash)?;
    fs::write(trash.join("notes.txt"), "keep")?;
    assert!(store.add(&capture).is_err());
    assert_eq!(fs::read_to_string(trash.join("notes.txt"))?, "keep");
    fs::remove_file(trash.join("notes.txt"))?;
    assert_eq!(store.add(&capture)?["added"], 1);
    assert!(!stage.exists());
    Ok(())
}

#[cfg(windows)]
#[test]
fn a_locked_graphic_keeps_the_entire_rollback_package_for_retry() -> Result<()> {
    use std::os::windows::fs::OpenOptionsExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;

    let dir = tempfile::tempdir()?;
    let capture = capture(dir.path());
    let root = dir.path().join("registry");
    let mut store = Registry::open(&root)?;
    let mut other = Registry::open(&dir.path().join("other"))?;
    other.add(&capture)?;
    let stage = root.join(".registry-transaction");
    fs::create_dir_all(&stage)?;
    let package = stage.join(HASH);
    fs::rename(other.root.join("entries").join(HASH), &package)?;
    fs::write(stage.join("created.json"), json!([HASH]).to_string())?;
    let hold = fs::File::options()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .open(package.join("graphics/symbol.png"))?;
    assert!(store.add(&capture).is_err());
    assert!(package.join("definition.json").exists());
    assert!(package.join("entry.json").exists());
    assert!(stage.join("created.json").exists());
    drop(hold);
    assert_eq!(store.add(&capture)?["added"], 1);
    assert!(!stage.exists());
    Ok(())
}

#[test]
fn rejects_unrelated_or_unsafe_journals_without_deleting_them() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let capture = capture(dir.path());
    let path = dir.path().join("registry");
    let mut store = Registry::open(&path)?;
    let stage = path.join(".registry-transaction");
    fs::create_dir_all(&stage)?;
    let foreign = stage.join("unrelated.txt");
    fs::write(&foreign, "retain")?;
    assert!(store.add(&capture).is_err());
    assert_eq!(fs::read_to_string(&foreign)?, "retain");
    fs::remove_file(foreign)?;
    fs::write(stage.join("created.json"), r#"["../outside"]"#)?;
    assert!(store.add(&capture).is_err());
    assert!(!path.join("catalog.json").exists());
    Ok(())
}

#[cfg(unix)]
#[test]
fn rejects_linked_graphics_and_registry_paths() -> Result<()> {
    use std::os::unix::fs::symlink;
    let dir = tempfile::tempdir()?;
    let capture = capture(dir.path());
    let path = dir.path().join("registry");
    let mut store = Registry::open(&path)?;
    let symbol = capture.join("DemoValve/v1.0/graphics/symbol.png");
    fs::remove_file(&symbol)?;
    symlink("unused.png", symbol)?;
    assert_eq!(store.add(&capture)?["added"], 0);
    symlink(&capture, &path)?;
    assert!(Registry::open(&path).is_err());
    Ok(())
}

#[test]
fn registry_writers_recheck_ancestor_links_after_the_initial_open() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let capture = capture(dir.path());
    let target = dir.path().join("workspace");
    let ancestor = dir.path().join("parent");
    let path = ancestor.join("registry");
    let mut store = Registry::open(&path)?;
    fs::create_dir(&target)?;
    #[cfg(unix)]
    std::os::unix::fs::symlink(&target, &ancestor)?;
    #[cfg(windows)]
    assert!(std::process::Command::new("pwsh")
        .args(["-NoProfile", "-NonInteractive", "-Command"])
        .arg("New-Item -ItemType Junction -Path $env:LINK -Target $env:DEST -ErrorAction Stop | Out-Null")
        .env("LINK", &ancestor)
        .env("DEST", &target)
        .output()?.status.success());
    assert!(store.add(&capture).is_err());
    assert!(!target.join("registry").exists());
    fs::create_dir(target.join("registry"))?;
    assert!(store.select(TOKEN, HASH).is_err());
    assert_eq!(fs::read_dir(target.join("registry"))?.count(), 0);
    Ok(())
}

#[test]
fn desktop_capture_review_is_read_only_until_confirmed_and_covers_all_imported_bytes() -> Result<()>
{
    let dir = tempfile::tempdir()?;
    let root = dir.path().canonicalize()?;
    let source = capture(&root);
    let path = root.join("registry");
    let mut store = Registry::open_external(&path)?;
    let review = store.review_capture(&source)?;
    assert!(!path.exists());
    assert_eq!(review.source(), source);
    assert_eq!(review.candidates().len(), 1);
    let candidate = &review.candidates()[0];
    assert_eq!(candidate["contentHash"], HASH);
    assert_eq!(candidate["decodedXml"], true);
    assert_eq!(candidate["graphics"], 1);
    assert!(review.diagnostics().is_empty());

    // Decoded XML and source provenance are excluded from the semantic hash,
    // but changing either invalidates this exact review.
    let folder = source.join("DemoValve/v1.0");
    fs::write(folder.join("DemoValve.xml"), "<Updated/>")?;
    assert!(store.add_reviewed(&review).is_err());
    let latest = store.review_capture(&source)?;
    fs::write(
        folder.join("DemoValve.json"),
        DEFINITION.replace("capture-a", "capture-b"),
    )?;
    assert!(store.add_reviewed(&latest).is_err());
    assert!(!path.join("catalog.json").exists());
    let approved = store.review_capture(&source)?;
    assert_eq!(store.add_reviewed(&approved)?["added"], 1);
    assert_eq!(
        fs::read_to_string(path.join("entries").join(HASH).join("decoded.xml"))?,
        "<Updated/>"
    );
    assert!(store.add_reviewed(&approved).is_err());
    let existing = store.review_capture(&source)?;
    assert_eq!(existing.candidates()[0]["existing"], true);
    assert!(store.add_reviewed(&existing).is_err());
    Ok(())
}

#[test]
fn reviewed_registration_selection_and_embedding_reject_concurrent_changes() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().canonicalize()?;
    let source = capture(&root);
    let path = root.join("registry");
    let mut current = Registry::open_external(&path)?;
    current.add(&source)?;
    fs::write(source.join("DemoValve/v1.0/graphics/symbol.png"), [3, 2, 1])?;
    let review = current.review_capture(&source)?;
    assert_eq!(review.candidates()[0]["conflict"], true);
    let other = review.candidates()[0]["contentHash"].as_str().unwrap();
    current.add_reviewed(&review)?;
    let mut stale = Registry::open_external(&path)?;
    fs::write(source.join("DemoValve/v1.0/graphics/symbol.png"), [5, 6, 7])?;
    let pending = stale.review_capture(&source)?;
    current.select_reviewed(TOKEN, HASH)?;
    assert!(stale.select_reviewed(TOKEN, other).is_err());
    assert!(stale.add_reviewed(&pending).is_err());
    assert!(
        stale
            .with_current(|| -> Result<()> { panic!("stale project callback") })
            .is_err()
    );
    let reopened = Registry::open_external(&path)?;
    assert_eq!(reopened.preference(TOKEN), Some(HASH));
    assert_eq!(reopened.entries.len(), 2);
    assert_eq!(reopened.with_current(|| Ok(5))?, 5);
    Ok(())
}

#[test]
fn desktop_uses_a_dedicated_folder_outside_projects_and_captures() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().canonicalize()?;
    let source = capture(&root);
    let nested = source.join("registry");
    let store = Registry::open_external(&nested)?;
    assert!(store.review_capture(&source).is_err());
    assert!(!nested.exists());
    assert!(Registry::open_external(&source).is_err());
    // A canonical path on Windows has a verbatim prefix. PathBuf::join
    // normalizes parent segments on that prefix before the API sees them.
    let mut raw = source.clone().into_os_string();
    raw.push(std::path::MAIN_SEPARATOR_STR);
    raw.push("..");
    raw.push(std::path::MAIN_SEPARATOR_STR);
    raw.push("registry");
    for path in [Path::new(&raw), Path::new("capture/../registry")] {
        let error = Registry::open_external(path)
            .err()
            .context("Accepted parent traversal")?;
        assert!(error.to_string().contains("parent traversal"), "{error:#}");
    }
    let project = root.join("Panel.deifinu");
    fs::create_dir(&project)?;
    fs::write(project.join("bundle.json"), "{}")?;
    assert!(Registry::open_external(&project.join("lib")).is_err());
    assert!(!project.join("lib").exists());

    let destination = root.join("target");
    let mut store = Registry::open_external(&destination)?;
    let preview = store.review_capture(&source)?;
    fs::create_dir(&destination)?;
    fs::write(destination.join("private"), "value")?;
    assert!(store.add_reviewed(&preview).is_err());
    assert!(!destination.join(".registry.lock").exists());
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&destination, root.join("alias"))?;
        assert!(Registry::open_external(&root.join("alias/reg")).is_err());
        assert!(store.review_capture(&root.join("alias/reg")).is_err());
    }
    Ok(())
}
