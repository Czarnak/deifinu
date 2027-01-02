use super::diff::diff_lines;
use super::*;
use std::fs;

fn project() -> Result<(tempfile::TempDir, PathBuf, Value)> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?.join("Inventory.deifinu");
    create(&root, None)?;
    let manifest = serde_json::from_slice(&fs::read(root.join(MANIFEST))?)?;
    Ok((temp, root, manifest))
}

fn write(root: &Path, path: &str, data: impl AsRef<[u8]>) -> Result<()> {
    let target = root.join(path);
    fs::create_dir_all(target.parent().unwrap())?;
    fs::write(target, data)?;
    Ok(())
}

#[test]
fn inspection_preserves_source_and_declaration_order_and_literal_scalars() -> Result<()> {
    let (_temp, root, mut manifest) = project()?;
    let first = "source/Panel/HMI tags/\u{10000}.hmi.yml";
    let last = "source/Panel/HMI tags/\u{e000}.hmi.yml";
    let module = "source/Panel/Scripts/MÉlange.HMI.JS";
    let script = "source/Panel/Scripts/mélange.hmi.yml";
    let source = "#Version: 2.0
TagTables:
  Zoo:
    StructureTags:
      Tank:
        Members:
          Z: { DataType: Bool, InitialValue: TRUE }
          A: { DataType: Real }
        .A: { DataType: Int, InitialValue: null }
        .M: { DataType: DInt }
    ArrayTags:
      Pumps:
        ObjectType: HmiArrayTag
        .2: {}
        .10: {}
  Alpha: {}
ScriptModules: { Hidden: {} }
";
    let mut utf16 = vec![0xff, 0xfe];
    utf16.extend(source.encode_utf16().flat_map(u16::to_le_bytes));
    write(&root, first, utf16)?;
    write(
        &root,
        last,
        b"\xef\xbb\xbf#Version: 2.0\nTagTables: { Last: {} }\n",
    )?;
    write(&root, module, b"export function run() {}")?;
    write(
        &root,
        script,
        "#Version: 2.0\nScriptModules: { Z: { ScriptFile: TRUE }, A: { ScriptFile: [] } }",
    )?;
    let mut resources = vec![last, module, first, script];
    for (name, data) in [
        (
            "source/Panel/HMI tags/Bad.hmi.yml",
            "#Version: 2.0\nTagTables: [",
        ),
        (
            "source/Panel/HMI tags/Old.hmi.yml",
            "#Version: 1.0\nTagTables: { Old: {} }",
        ),
        (
            "source/Panel/Screens/A.screen.TextLibrary.hmi.yml",
            "#Version: 2.0\nTagTables: { Hidden: {} }",
        ),
    ] {
        write(&root, name, data)?;
        resources.push(name);
    }
    write(
        &root,
        "source/Panel/HMI tags/Unlisted.hmi.yml",
        "#Version: 2.0\nTagTables: { Unlisted: {} }",
    )?;
    manifest["contents"]["resources"] = json!(resources);
    write(&root, MANIFEST, serde_json::to_vec(&manifest)?)?;
    let project = Project::open(&root)?;
    let tables = project.inspect(None, Some("tags"))?;
    let names = |rows: &Value| {
        array(rows)
            .iter()
            .map(|row| row["name"].clone())
            .collect::<Vec<_>>()
    };
    assert_eq!(names(&tables["tagTables"]), ["Zoo", "Alpha", "Last"]);
    let tags = &tables["tagTables"][0]["tags"];
    assert_eq!(
        names(tags),
        [
            "Tank",
            "Tank.Z",
            "Tank.A",
            "Tank.M",
            "Pumps",
            "Pumps[2]",
            "Pumps[10]"
        ]
    );
    assert_eq!(tags[1]["startValue"], "TRUE");
    assert_eq!(tags[2]["startValue"], "null");
    assert_eq!(tags[2]["dataType"], "Int");
    assert_eq!(tags[5]["exportName"], "Pumps.2");
    let modules = project.inspect(None, Some("scripts"))?;
    assert_eq!(names(&modules["scripts"]), ["Z", "A"]);
    assert_eq!(
        modules["scripts"][0]["modulePath"],
        &module["source/".len()..]
    );
    assert_eq!(modules["scripts"][0]["scriptFile"], "TRUE");
    assert!(modules["scripts"][1]["scriptFile"].is_null());
    Ok(())
}

#[test]
fn pending_manifest_and_sources_keep_typed_structure_documents_and_device_scope() -> Result<()> {
    let (_temp, root, mut manifest) = project()?;
    let path = "source/Anläggning/HMI tags/T.hmi.yml";
    let other = "source/Other/HMI tags/T.hmi.yml";
    manifest["contents"]["resources"] = json!([path, other]);
    let bytes = b"#Version: 2.0\nTagTables: { Main: { Flags: 0, ReadOnly: FALSE } }";
    let pending = Changes::from([
        (MANIFEST.into(), Some(serde_json::to_vec(&manifest)?)),
        (path.into(), Some(bytes.to_vec())),
        (other.into(), Some(bytes.to_vec())),
    ]);
    let screen = Screen {
        source_path: "ANLÄGGNING/Screens/One.screen.hmi.yml".into(),
        view_path: "screens/One.json".into(),
        name: "One".into(),
        draft: true,
    };
    let mut documents = BTreeMap::new();
    let project = Project::open(&root)?;
    let (tables, _) = project.resource_inventory(Some(&screen), &pending, Some(&mut documents))?;
    assert_eq!(tables.len(), 1);
    assert_eq!(tables[0]["devicePath"], "Anläggning");
    assert_eq!(documents[path]["TagTables"]["Main"]["Flags"], 0);
    assert_eq!(documents[path]["TagTables"]["Main"]["ReadOnly"], false);
    assert_eq!(documents.len(), 2);
    let mut pending = pending;
    pending.insert(path.to_owned(), None);
    let error = project
        .resource_inventory(Some(&screen), &pending, None)
        .unwrap_err();
    assert_eq!(
        error.to_string(),
        format!("Resource '{path}' is marked for removal.")
    );
    manifest["contents"]["resources"] = json!([other]);
    pending.insert(MANIFEST.into(), Some(serde_json::to_vec(&manifest)?));
    let (tables, _) = project.resource_inventory(None, &pending, None)?;
    assert_eq!(tables.len(), 1);
    assert_eq!(tables[0]["devicePath"], "Other");
    Ok(())
}

#[test]
fn lists_keep_index_order_and_reject_a_non_object_index() -> Result<()> {
    let (_temp, root, mut manifest) = project()?;
    let path = "lists/index.json";
    manifest["contents"]["lists"] = json!(path);
    write(&root, MANIFEST, serde_json::to_vec(&manifest)?)?;
    write(
        &root,
        path,
        br#"{"graphicLists":{"G":{"id":3}},"textLists":{"Z":{"id":1},"":{"id":2},"skip":42}}"#,
    )?;
    let project = Project::open(&root)?;
    let lists = project.inspect(None, Some("lists"))?;
    assert_eq!(
        lists["lists"],
        json!([
            {"name":"Z","kind":"text","id":1,"mode":null},
            {"name":"","kind":"text","id":2,"mode":null},
            {"name":"G","kind":"graphic","id":3,"mode":null}
        ])
    );
    write(&root, path, b"[]")?;
    let project = Project::open(&root)?;
    assert_eq!(
        project
            .inspect(None, Some("lists"))
            .unwrap_err()
            .to_string(),
        "Expected an object in the project lists index."
    );
    assert!(project.inspect(None, Some("screens")).is_ok());
    fs::File::create(root.join(path))?.set_len(MAX_JSON as u64 + 1)?;
    let project = Project::open(&root)?;
    assert_eq!(
        project
            .inspect(None, Some("lists"))
            .unwrap_err()
            .to_string(),
        "The project lists index exceeds the 16 MiB file limit."
    );
    Ok(())
}

#[test]
fn diff_uses_current_spelling_and_utf16_order_and_rechecks_the_baseline() -> Result<()> {
    let (_temp, root, mut manifest) = project()?;
    let old = "source/Étage.HMI.YML";
    let new = "source/étage.hmi.yml";
    let removed = "source/Removed.hmi.js";
    let first = "source/\u{10000}.hmi.js";
    let last = "source/\u{e000}.hmi.js";
    manifest["contents"]["sources"] = json!([last, new, first]);
    write(&root, MANIFEST, serde_json::to_vec(&manifest)?)?;
    for path in [first, last, new] {
        write(&root, path, b"\xef\xbb\xbfhead\r\nnew\n")?;
    }
    let original = b"head\nold\n";
    let mut baseline = Vec::new();
    for path in [old, removed] {
        write(&root, &format!("{BASELINE}{path}"), original)?;
        baseline.push(json!({"path":path,"hash":crate::hash::sha256_hex(original)}));
    }
    write(
        &root,
        METADATA,
        serde_json::to_vec(&json!({"version":1,"baseline":baseline}))?,
    )?;
    let project = Project::open(&root)?;
    let diff = project.diff(None)?;
    assert_eq!(
        diff.iter()
            .map(|row| row["path"].as_str().unwrap())
            .collect::<Vec<_>>(),
        [removed, new, first, last]
    );
    assert_eq!(diff[0]["status"], "removed");
    assert!(diff[0]["afterHash"].is_null());
    assert_eq!(diff[1]["status"], "modified");
    assert_eq!(
        diff[1]["lines"],
        json!({"firstLine":2,"before":["old"],"after":["new"],"truncated":false})
    );
    assert_eq!(diff[2]["status"], "added");
    assert!(diff[2]["lines"].is_null());
    write(&root, &format!("{BASELINE}{old}"), b"modified")?;
    let error = Project::open(&root)?.diff(None).unwrap_err();
    assert_eq!(error_code(&error), "baseline_changed");
    Ok(())
}

#[test]
fn diff_normalizes_all_managed_line_breaks_and_clips_utf16_units_per_side() {
    let before = "a\r\nb\rc\u{c}d\u{85}e\u{2028}f\u{2029}old\ntail";
    let after = "a\nb\nc\nd\ne\nf\nnew\ntail";
    assert_eq!(
        diff_lines(before, after),
        json!({
            "firstLine":7, "before":["old"], "after":["new"], "truncated":false
        })
    );
    let full = "😀".repeat(200);
    let changed = diff_lines(&full, &format!("{full}z"));
    assert_eq!(changed["after"][0], full);
    assert_eq!(changed["truncated"], true);
    let split = format!("{}😀", "x".repeat(399));
    let changed = diff_lines("", &split);
    assert_eq!(changed["after"][0], format!("{}�", "x".repeat(399)));
    assert_eq!(changed["truncated"], true);
    let hundred = vec!["a"; 100].join("\n");
    assert_eq!(diff_lines(&hundred, "b")["truncated"], false);
    let changed = diff_lines("b", &format!("{hundred}\nc"));
    assert_eq!(array(&changed["after"]).len(), 100);
    assert_eq!(changed["truncated"], true);
}
