use super::*;
use deifinu::hash::sha256_hex;
use serde_json::json;

fn record(path: &str, data: &[u8]) -> Value {
    json!({"path":path, "bytes":data.len(), "sha256":sha256_hex(data)})
}

#[test]
fn snapshots_verified_bytes_once_with_portable_paths() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    fs::create_dir_all(root.join("Station/Panel/Screens"))?;
    let path = "Station/Panel/Screens/Main.screen.hmi.yml";
    let bytes = b"\xef\xbb\xbfsource\r\n";
    fs::write(root.join(path), bytes)?;
    let mut entry = record(&path.replace('/', "\\"), bytes);
    entry["sha256"] = sha256_hex(bytes).to_uppercase().into();
    let files = read(root, "Station/Panel", &json!({"files":[entry]}))?;
    fs::write(root.join(path), "replacement")?;
    assert_eq!(files, BTreeMap::from([(path.to_owned(), bytes.to_vec())]));
    Ok(())
}

#[test]
fn reports_each_problem_in_manifest_order_then_ordinal_extras() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    fs::create_dir(root.join("HMI"))?;
    for path in ["HMI/changed", "HMI/size", "HMI/\u{e000}", "HMI/😀"] {
        fs::write(root.join(path), b"one")?;
    }
    let manifest = json!({"files":[
        record("HMI/size", b"four"), record("HMI/changed", b"two"),
        record("HMI/gone", b""), record("../other", b"")
    ]});
    assert_eq!(
        read(root, "HMI", &manifest).unwrap_err().to_string(),
        "The worker's export does not match its manifest: HMI/size: the size differs from the manifest. \
         HMI/changed: the content differs from the manifest. HMI/gone: the file is missing. \
         ../other: the path leaves the work folder. HMI/😀: the file is not in the manifest. \
         HMI/\u{e000}: the file is not in the manifest."
    );
    Ok(())
}

#[test]
fn refuses_duplicate_aliased_or_wrong_device_paths() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    fs::create_dir(root.join("HMI"))?;
    fs::write(root.join("HMI/a"), b"x")?;
    let entry = record("HMI/a", b"x");
    for (device, rows, path) in [
        ("HM", json!([entry]), "HMI/a"),
        ("HMI", json!([entry, record("HMI\\A", b"x")]), "HMI\\A"),
        ("HMI", json!([record("hmi/a", b"x")]), "hmi/a"),
    ] {
        assert_eq!(
            read(root, device, &json!({"files":rows}))
                .unwrap_err()
                .to_string(),
            format!("The worker's file '{path}' is outside the export device or listed twice.")
        );
    }
    for path in ["HMI/../HMI/a", "HMI/./a", "HMI//a"] {
        assert_eq!(
            read(root, "HMI", &json!({"files":[record(path, b"x")]}))
                .unwrap_err()
                .to_string(),
            format!("The worker's file '{path}' is outside the export device or listed twice.")
        );
    }
    for path in ["HMI/a.", "HMI/a:stream", "C:/HMI/a", "/HMI/a"] {
        assert!(read(root, "HMI", &json!({"files":[record(path, b"x")]})).is_err());
    }
    Ok(())
}

#[test]
fn requires_an_existing_work_folder_and_typed_file_records() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    let empty = json!({"files":[]});
    assert!(read(root, "HMI", &empty)?.is_empty());
    assert_eq!(
        read(&root.join("gone"), "HMI", &empty)
            .unwrap_err()
            .to_string(),
        "The worker's export does not match its manifest: The work folder is missing."
    );
    fs::create_dir(root.join("HMI"))?;
    fs::write(root.join("HMI/a"), b"")?;
    for manifest in [
        json!({}),
        json!({"files":{}}),
        json!({"files":[null]}),
        json!({"files":[{"path":"HMI/a","sha256":sha256_hex(b"")}]}),
        json!({"files":[{"path":"HMI/a","bytes":"0","sha256":sha256_hex(b"")}]}),
    ] {
        assert!(read(root, "HMI", &manifest).is_err());
    }
    Ok(())
}

#[test]
fn rejects_aliases_and_oversized_sources_before_reading_contents() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().join("work");
    fs::create_dir_all(root.join("HMI"))?;
    let outside = temp.path().join("outside");
    fs::write(&outside, b"x")?;
    let target = root.join("HMI/a");
    fs::hard_link(&outside, &target)?;
    assert!(read(&root, "HMI", &json!({"files":[record("HMI/a", b"x")]})).is_err());
    fs::remove_file(&target)?;
    File::create(&target)?.set_len(32 * 1024 * 1024 + 1)?;
    let mut entry = record("HMI/a", b"");
    entry["bytes"] = json!(32 * 1024 * 1024 + 1);
    assert!(
        read(&root, "HMI", &json!({"files":[entry]}))
            .unwrap_err()
            .to_string()
            .contains("32 MiB")
    );
    Ok(())
}

#[test]
fn keeps_the_checked_files_pinned_and_detects_new_siblings() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path();
    fs::create_dir(root.join("HMI"))?;
    fs::write(root.join("HMI/a"), b"one")?;
    let snapshot = Snapshot::open(root)?;
    assert!(fs::write(root.join("HMI/a"), b"two").is_err());
    assert!(fs::rename(root.join("HMI"), root.join("moved")).is_err());
    fs::write(root.join("HMI/b"), b"two")?;
    assert!(snapshot.verify_membership(root).is_err());
    Ok(())
}
