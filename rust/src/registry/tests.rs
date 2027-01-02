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
