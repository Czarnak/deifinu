use super::*;
use deifinu::hash::sha256_hex;
use serde_json::json;

#[test]
fn cache_identity_uses_binary_writer_lengths_and_utf16_order() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("worker");
    fs::create_dir_all(root.join("support"))?;
    let long = format!("support/{}.dll", "Ż".repeat(62));
    let files = [
        ("support/\u{e000}.dll", "bmp"),
        ("support/😀.dll", "supplementary"),
        (long.as_str(), "nested"),
        (EXE, "worker"),
    ];
    let mut records = vec![];
    for (path, text) in files {
        fs::write(root.join(path), text)?;
        records.push(json!({"path":path,"sha256":sha256_hex(text.as_bytes())}));
    }
    let mut inventory = Inventory::read(&root, false)?;
    // Independent byte vector includes a two-byte UTF-8 length prefix, and
    // a surrogate pair that sorts before U+E000 under StringComparer.Ordinal.
    assert_eq!(
        inventory.key,
        "c12b4d313a4ff3fd77b274eb3a03d8b48490f33a1a4c1dcd8b3749fc8247c947"
    );
    for (entry, (path, text)) in inventory.entries.iter_mut().zip(files.into_iter().rev()) {
        assert_eq!(entry.path, path);
        assert_eq!(entry.hash, sha256_hex(text.as_bytes()));
        assert_eq!(entry.file.stream_position()?, 0);
    }
    let lock = temp.path().join("worker.lock");
    fs::write(
        &lock,
        format!(
            "\u{feff}{}",
            json!({"workerVersion":"test","files":records})
        ),
    )?;
    inventory.verify_lock(&lock)?;
    assert!(inventory.matches(&Inventory::read(&root, true)?));
    fs::write(root.join("support/extra.dll"), b"new")?;
    assert!(inventory.verify_membership(&root).is_err());
    let changed = Inventory::read(&root, false)?;
    assert!(!inventory.matches(&changed));
    assert_eq!(
        changed.verify_lock(&lock).unwrap_err().to_string(),
        MISMATCH
    );
    Ok(())
}

#[test]
fn manifest_requires_the_exact_executable_and_unambiguous_lowercase_file_hashes() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("worker");
    let lock = temp.path().join("worker.lock");
    fs::create_dir(&root)?;
    assert!(Inventory::read(&root, false).is_err());
    fs::write(root.join(EXE), b"worker")?;
    let inventory = Inventory::read(&root, false)?;
    assert!(inventory.verify_lock(&lock).is_err());
    let hash = sha256_hex(b"worker");
    let exe = json!({"path":EXE,"sha256":hash});
    for (files, message) in [
        (json!([{"path":EXE}]), INVALID_ENTRY),
        (
            json!([{"path":"deifinu.worker.exe","sha256":hash}]),
            "The worker file set is missing 'Deifinu.Worker.exe'.",
        ),
        (
            json!([{"path":EXE,"sha256":hash.to_ascii_uppercase()}]),
            INVALID_FILE,
        ),
        (json!([{"path":EXE,"sha256":"0".repeat(64)}]), MISMATCH),
        (
            json!([exe,{"path":"deifinu.worker.exe","sha256":hash}]),
            INVALID_FILE,
        ),
        (
            json!([exe,{"path":"Ä.dll","sha256":hash},{"path":"ä.dll","sha256":hash}]),
            INVALID_FILE,
        ),
    ] {
        fs::write(
            &lock,
            json!({"workerVersion":"1","files":files}).to_string(),
        )?;
        assert_eq!(
            inventory.verify_lock(&lock).unwrap_err().to_string(),
            message
        );
    }
    for path in ["a//b", "a/./b", "../b", "a\\b", "b:ads", "/a"] {
        fs::write(
            &lock,
            json!({"workerVersion":"1","files":[exe,{"path":path,"sha256":hash}]}).to_string(),
        )?;
        assert_eq!(
            inventory.verify_lock(&lock).unwrap_err().to_string(),
            INVALID_FILE
        );
    }
    fs::write(
        &lock,
        json!({"workerVersion":"   ","files":[exe]}).to_string(),
    )?;
    assert_eq!(
        inventory.verify_lock(&lock).unwrap_err().to_string(),
        INVALID_MANIFEST
    );
    Ok(())
}

#[test]
fn manifest_requires_json_objects_with_actual_string_fields() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("worker");
    let lock = temp.path().join("worker.lock");
    fs::create_dir(&root)?;
    fs::write(root.join(EXE), b"worker")?;
    let inventory = Inventory::read(&root, false)?;
    let hash = sha256_hex(b"worker");
    let exe = json!({"path":EXE,"sha256":hash});
    // Build the malformed inputs as raw text. Serializing nested Value
    // wrappers can interpret the reserved RawValue name in the test itself.
    let wrapper = |s: &str| {
        format!(
            r#"{{"$serde_json::private::RawValue":{}}}"#,
            json!(json!(s).to_string())
        )
    };
    for (manifest, message) in [
        (
            format!(r#"{{"workerVersion":{},"files":[{exe}]}}"#, wrapper("1")),
            INVALID_MANIFEST,
        ),
        (json!(["1", [exe]]).to_string(), INVALID_MANIFEST),
        (
            json!({"workerVersion":"1","files":[[EXE,hash]]}).to_string(),
            INVALID_ENTRY,
        ),
        (
            format!(
                r#"{{"workerVersion":"1","files":[{{"path":{},"sha256":"{hash}"}}]}}"#,
                wrapper(EXE)
            ),
            INVALID_ENTRY,
        ),
        (
            format!(
                r#"{{"workerVersion":"1","files":[{{"path":"{EXE}","sha256":{}}}]}}"#,
                wrapper(&hash)
            ),
            INVALID_ENTRY,
        ),
    ] {
        fs::write(&lock, &manifest)?;
        let error = inventory.verify_lock(&lock).unwrap_err();
        assert_eq!(error.to_string(), message, "{manifest}: {error:#}");
    }
    Ok(())
}

#[test]
fn pinned_source_blocks_writes_and_renames_and_cache_rejects_hardlinks() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("worker");
    let support = root.join("support");
    fs::create_dir_all(&support)?;
    fs::write(root.join(EXE), b"worker")?;
    let file = support.join("helper.dll");
    fs::write(&file, b"old")?;
    let alias = temp.path().join("outside.dll");
    fs::hard_link(&file, &alias)?;
    let inventory = Inventory::read(&root, false)?;
    assert!(Inventory::read(&root, true).is_err());
    assert!(fs::write(&alias, b"new").is_err());
    assert!(fs::rename(&file, support.join("replacement.dll")).is_err());
    assert!(fs::rename(&support, root.join("moved")).is_err());
    drop(inventory);
    assert_eq!(fs::read(&alias)?, b"old");
    fs::write(&file, b"new")?;
    fs::rename(&support, root.join("moved"))?;
    Ok(())
}
