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
