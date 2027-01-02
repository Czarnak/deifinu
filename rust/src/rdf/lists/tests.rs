use super::*;
use crate::bundle::ResourceLists;

const SAVED: &str = "../tests/fixtures/producer-rdf/project/IM/HMI/I/1/Saved";
const PAGE: &str = "general/textLibrary_2_1033.rdf";

fn fixture() -> Result<BTreeMap<String, Vec<u8>>> {
    [IDENTIFICATION, TEXT_FILE, GRAPHIC_FILE, PAGE]
        .into_iter()
        .map(|path| Ok((path.to_owned(), fs::read(Path::new(SAVED).join(path))?)))
        .collect()
}

fn run(files: &BTreeMap<String, Vec<u8>>, images: &Value) -> Result<(Value, Vec<ListWarning>)> {
    let start = Instant::now();
    let identity = identity::identify(&files[IDENTIFICATION], start)?;
    let mut warnings = Vec::new();
    let value = project(files, &identity, images, start, &mut warnings)?.context("No lists")?;
    Ok((value, warnings))
}

#[test]
fn saved_fixture_produces_schema_valid_named_lists() -> Result<()> {
    let files = fixture()?;
    let (value, warnings) = run(&files, &json!({"graphics":[{"id":7,"name":"Marker"}]}))?;
    assert!(warnings.is_empty());
    assert_eq!(
        value,
        json!({"schemaVersion":"0.4",
            "textLists":{"Mode":{"objectId":473,"id":12,"mode":"value","entries":[{"value":1,"text":{"en-US":"Automatic"}}]}},
            "graphicLists":{"Signals":{"objectId":453,"id":18,"mode":"value","entries":[{"value":1,"graphic":"Marker"}]}}
        })
    );
    let common: Value =
        serde_json::from_str(include_str!("../../../../schema/common.schema.json"))?;
    let schema: Value = serde_json::from_str(include_str!("../../../../schema/lists.schema.json"))?;
    let common_id = common["$id"].as_str().unwrap().to_owned();
    let registry = jsonschema::Registry::new()
        .add(common_id, jsonschema::Resource::from_contents(common))?
        .prepare()?;
    let validator = jsonschema::options()
        .offline()
        .with_registry(&registry)
        .build(&schema)
        .unwrap();
    assert!(validator.is_valid(&value));
    let lookup = ResourceLists::from(value);
    assert_eq!(
        lookup.resolve(&json!("@Default.Mode"), false, &json!(1), "en-US"),
        Some(json!("Automatic"))
    );
    assert_eq!(
        lookup.resolve(
            &json!({"objectId":453,"elementId":18}),
            true,
            &json!(1),
            "en-US"
        ),
        Some(json!("Marker"))
    );
    let identity = identity::identify(&files[IDENTIFICATION], Instant::now())?;
    assert!(
        project(
            &BTreeMap::new(),
            &identity,
            &Value::Null,
            Instant::now(),
            &mut vec![]
        )?
        .is_none()
    );
    Ok(())
}

#[test]
fn missing_neutral_library_preserves_list_diagnostic_in_probe_and_bundle() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let saved = temp.path().join("I/1/Saved");
    for (name, bytes) in fixture()? {
        let file = saved.join(name);
        fs::create_dir_all(file.parent().unwrap())?;
        fs::write(file, bytes)?;
    }
    let message = "Compiled list 453:18 has an unavailable entry or default.";
    let report = probe(&saved)?;
    assert_eq!((report.text_lists, report.graphic_lists), (1, 0));
    assert_eq!(
        report.warning_codes,
        ["graphic-library-unavailable", "list-resource-unavailable"]
    );
    assert_eq!(report.warnings[1], message);

    let root = temp.path().join("workspace");
    fs::create_dir_all(root.join("Panel/Screens"))?;
    fs::copy(
        "../tests/fixtures/producer-rdf/plain-screen.hmi.yml",
        root.join("Panel/Screens/Overview.screen.hmi.yml"),
    )?;
    let ws = crate::vci::Workspace::read(&root)?;
    let device = Saved::open_compiled(&saved)?;
    let (bundle, graphics) = device.pair(&ws, ws.build(&[], &[])?, true)?;
    assert_eq!(
        graphics["lists"],
        json!({"textLists":1,"graphicLists":0,"diagnostics":1})
    );
    let inventory: Value = serde_json::from_slice(&bundle.files["reports/inventory.json"])?;
    let issues: Vec<_> = crate::bundle::array(&inventory["diagnostics"])
        .iter()
        .filter(|issue| issue["path"] == "lists/index.json")
        .cloned()
        .collect();
    assert_eq!(
        issues,
        [json!({
            "code":"list-resource-unavailable","path":"lists/index.json","message":message
        })]
    );
    Ok(())
}

#[test]
fn graphic_lists_require_unique_keys_and_the_exact_device_collection() -> Result<()> {
    let mut files = fixture()?;
    files.remove(TEXT_FILE);
    let graphics = json!({"graphics":[{"id":7}]});
    let (value, _) = run(&files, &graphics)?;
    assert_eq!(
        value["graphicLists"]["Signals"]["entries"][0]["graphic"],
        "graphic-7"
    );
    for images in [
        json!({"graphics":[{"id":9}]}),
        json!({"graphics":[{"id":7},{"id":6,"name":"graphic-7"}]}),
        json!({"graphics":[{"id":7},{"id":7,"name":"other"}]}),
        json!({"graphics":[{"id":7}],"diagnostics":[{"name":"graphic-7","code":"graphic-name-conflict","id":9}]}),
    ] {
        let (value, warnings) = run(&files, &images)?;
        assert_eq!(value["graphicLists"], json!({}));
        assert_eq!(warnings.len(), 1);
        assert_eq!(warnings[0].code, "list-resource-unavailable");
    }
    files.get_mut(GRAPHIC_FILE).unwrap()[82] = 9; // Foreign resource collection.
    let (value, warnings) = run(&files, &graphics)?;
    assert_eq!(value["graphicLists"], json!({}));
    assert_eq!(warnings[0].code, "list-image-collection");
    Ok(())
}

fn translated(files: &mut BTreeMap<String, Vec<u8>>, locale: u32, text: &str) {
    let mut data = files[PAGE].clone();
    for offset in [77, 97] {
        data[offset..offset + 4].copy_from_slice(&locale.to_le_bytes());
    }
    data[115..124].copy_from_slice(text.as_bytes());
    files.insert(format!("general/textLibrary_2_{locale}.rdf"), data);
}

#[test]
fn unknown_lcid_is_omitted_from_lists_but_blocks_faceplate_resolution() -> Result<()> {
    let mut files = fixture()?;
    translated(&mut files, 1045, "Grubość");
    let pages = texts(&files, Instant::now())?;
    let localized = json!({"en-US":"Automatic","pl-PL":"Grubość"});
    assert_eq!(pages.get(2, 42), Some(&localized));
    assert!(pages.get(3, 42).is_none());
    translated(&mut files, 65535, "Uncertain");
    assert!(texts(&files, Instant::now())?.get(2, 42).is_none());
    assert_eq!(
        run(&files, &Value::Null)?.0["textLists"]["Mode"]["entries"][0]["text"],
        localized
    );
    files.insert(
        "general/textLibrary_02_1033.rdf".into(),
        files[PAGE].clone(),
    );
    assert_eq!(run(&files, &Value::Null)?.0["textLists"], json!({}));
    Ok(())
}

#[test]
fn translation_page_identity_and_metadata_are_mandatory() -> Result<()> {
    for offset in [45, 77, 85, 101, 108, 115, 124] {
        let mut files = fixture()?;
        files.get_mut(PAGE).unwrap()[offset] = 255;
        assert!(texts(&files, Instant::now())?.get(2, 42).is_none());
        assert_eq!(run(&files, &Value::Null)?.0["textLists"], json!({}));
    }
    Ok(())
}

// Assemble small synthetic libraries around the producer's container header.
fn words(values: &[u32]) -> Vec<u8> {
    values.iter().flat_map(|v| v.to_le_bytes()).collect()
}
fn library(example: &[u8], roots: &[(u32, Vec<Vec<u8>>)]) -> Vec<u8> {
    let mut index = words(&[roots.len() as u32]);
    let offset = 41 + 12 * roots.len() as u32;
    let mut data = vec![];
    for (owner, rows) in roots {
        index.extend(words(&[TEXT, *owner, offset + data.len() as u32]));
        let mut table = words(&[rows.len() as u32]);
        for row in rows {
            assert!(row.len() < 128);
            table.push(row.len() as u8);
            table.extend(row);
        }
        data.extend(words(&[
            0x02180014,
            table.len() as u32,
            TEXT,
            *owner,
            METADATA,
        ]));
        data.extend(table);
    }
    let mut output = example[..21].to_vec();
    output.extend(words(&[
        0x01010000 + 16 + index.len() as u32,
        data.len() as u32,
        0,
        0,
    ]));
    output.extend(index);
    output.extend(data);
    output
}
fn list(id: u32, mode: u8, entries: &[(u8, u32, &[i32])]) -> Vec<u8> {
    let mut data = words(&[id, 2]);
    data.extend([0, 0, 0, 0, 0, mode, 0, 0, 0]);
    let mut slots = words(&[entries.len() as u32]);
    for &(flag, resource, values) in entries {
        slots.extend(words(&[1]));
        slots.push(flag);
        slots.extend(words(&[resource]));
        slots.extend(values.iter().flat_map(|v| v.to_le_bytes()));
        slots.push(0);
    }
    data.extend(words(&[slots.len() as u32]));
    data.extend(slots);
    data
}

#[test]
fn signed_ranges_defaults_and_bit_modes_are_preserved_exactly() -> Result<()> {
    let mut files = fixture()?;
    files.remove(GRAPHIC_FILE);
    let rows = vec![
        list(
            7,
            0,
            &[(1, 42, &[-3, -3, -1]), (128, 42, &[]), (0, 42, &[-8])],
        ),
        list(8, 1, &[(0, 42, &[0])]),
        list(9, 2, &[(0, 42, &[1])]),
        list(10, 0, &[(1, 42, &[1, 2, 3])]), // Unknown alternate bound.
        list(11, 2, &[(1, 42, &[2, 2, 3])]), // No range semantics for bit lists.
        list(12, 0, &[(0, 42, &[1]), (128, 99, &[])]), // Missing default translation.
        list(13, 0, &[(128, 42, &[]), (128, 42, &[])]),
        list(14, 0, &[(1, 42, &[3, 3, 1])]),
        list(15, 9, &[]),
    ];
    files.insert(TEXT_FILE.into(), library(&files[TEXT_FILE], &[(10, rows)]));
    let (value, warnings) = run(&files, &Value::Null)?;
    let lists = &value["textLists"];
    assert_eq!(lists.as_object().unwrap().len(), 3);
    assert_eq!(
        lists["list-7"]["entries"][0],
        json!({"from":-3,"to":-1,"text":{"en-US":"Automatic"}})
    );
    assert_eq!(lists["list-7"]["entries"][1]["value"], -8);
    assert_eq!(
        lists["list-7"]["default"],
        json!({"text":{"en-US":"Automatic"}})
    );
    assert_eq!(lists["list-8"]["mode"], "bit-number");
    assert_eq!(lists["list-9"]["mode"], "bit");
    assert_eq!(warnings.len(), 1);
    let lookup = ResourceLists::from(value);
    for (id, input) in [(7, -3), (7, -1), (7, 80), (8, 1), (9, 1)] {
        assert_eq!(
            lookup.resolve(&json!(id), false, &json!(input), "en-US"),
            Some(json!("Automatic"))
        );
    }
    Ok(())
}

#[test]
fn failed_candidates_participate_in_name_and_id_conflicts() -> Result<()> {
    let mut files = fixture()?;
    files.remove(GRAPHIC_FILE);
    let start = Instant::now();
    let mut identity = identity::identify(&files[IDENTIFICATION], start)?;
    identity
        .elements
        .insert(20, HashMap::from([(12, "Mode".into())]));
    let row = list(12, 0, &[(0, 42, &[1])]);
    let damaged = list(12, 0, &[(0, 99, &[1])]);
    for (other, shared) in [
        (vec![damaged], true),
        (vec![row.clone(), row.clone()], true),
        (vec![list(u32::MAX, 0, &[])], false),
        (vec![vec![0]], false),
    ] {
        let encoded = library(&files[TEXT_FILE], &[(473, vec![row.clone()]), (20, other)]);
        files.insert(TEXT_FILE.into(), encoded);
        let mut warnings = vec![];
        let value = project(&files, &identity, &Value::Null, start, &mut warnings)?.unwrap();
        assert_eq!(value["textLists"].as_object().unwrap().len(), 1);
        assert_eq!(value["textLists"]["list-473-12"]["id"], 12);
        assert_eq!(value["blockedTextIds"], json!([12]));
        let lookup = ResourceLists::from(value);
        for alias in [
            json!(12),
            json!("@Default.Mode"),
            json!("list-12"),
            json!("list-20-12"),
        ] {
            assert!(lookup.resolve(&alias, false, &json!(1), "en-US").is_none());
        }
        assert_eq!(
            lookup.resolve(&json!("list-473-12"), false, &json!(1), "en-US"),
            Some(json!("Automatic"))
        );
        assert!(warnings.iter().any(|w| w.message.contains(if shared {
            "ambiguous"
        } else {
            "qualified"
        })));
    }
    Ok(())
}

#[test]
fn list_names_cannot_capture_numeric_or_prefixed_references() -> Result<()> {
    let mut files = fixture()?;
    files.remove(GRAPHIC_FILE);
    let start = Instant::now();
    let mut identity = identity::identify(&files[IDENTIFICATION], start)?;
    for name in ["@default.Mode", "987", "list-13", "list-5-7"] {
        identity
            .elements
            .get_mut(&473)
            .unwrap()
            .insert(12, name.to_owned());
        let mut warnings = vec![];
        let value = project(&files, &identity, &Value::Null, start, &mut warnings)?.unwrap();
        assert_eq!(value["textLists"]["list-12"]["id"], 12);
        assert_eq!(warnings.len(), 1);
        assert!(
            ResourceLists::from(value)
                .resolve(&json!(name), false, &json!(1), "en-US")
                .is_none()
        );
    }
    Ok(())
}

#[test]
fn malformed_catalog_preserves_the_other_library_and_reports_the_error() -> Result<()> {
    let images = json!({"graphics":[{"id":7,"name":"Marker"}]});
    for (broken, missing, retained) in [
        (TEXT_FILE, "textLists", "graphicLists"),
        (GRAPHIC_FILE, "graphicLists", "textLists"),
    ] {
        let mut files = fixture()?;
        files.insert(broken.to_owned(), b"unsupported list catalog".to_vec());
        let (value, warnings) = run(&files, &images)?;
        assert_eq!(warnings.len(), 1);
        assert_eq!(warnings[0].code, "list-catalog-invalid");
        assert_eq!(warnings[0].message, "RDF file signature is invalid.");
        assert_eq!(value[missing], json!({}));
        assert_eq!(value[retained].as_object().unwrap().len(), 1);
    }
    if let Some(expired) = Instant::now().checked_sub(Duration::from_secs(31)) {
        assert!(project_library(b"invalid", TEXT, expired, &mut vec![]).is_err());
    }
    Ok(())
}

#[test]
fn unsupported_root_layout_invalidates_the_entire_list_catalog() -> Result<()> {
    let mut files = fixture()?;
    let mut data = library(
        &files[TEXT_FILE],
        &[(47, vec![]), (473, vec![list(12, 0, &[(0, 42, &[1])])])],
    );
    files.insert(TEXT_FILE.into(), data.clone());
    assert_eq!(run(&files, &Value::Null)?.0["textLists"]["Mode"]["id"], 12);
    // Break the first root layout while preserving all framing and the second root.
    data[41 + 2 * 12 + 3] ^= 1;
    files.insert(TEXT_FILE.into(), data);
    let (value, warnings) = run(&files, &json!({"graphics":[{"id":7,"name":"Marker"}]}))?;
    assert_eq!(value["textLists"], json!({}));
    assert_eq!(warnings[0].code, "list-catalog-invalid");
    Ok(())
}

#[test]
fn rejects_malformed_catalog_bounds_or_exhausted_clock() -> Result<()> {
    let mut files = fixture()?;
    if let Some(expired) = Instant::now().checked_sub(Duration::from_secs(31)) {
        assert!(texts(&files, expired).is_err());
    }
    let raw = files[TEXT_FILE].clone();
    for n in 0..raw.len() {
        assert!(read(&raw[..n], TEXT, Instant::now()).is_err());
    }
    for offset in [86, 95, 99, 107, 116] {
        let data = files.get_mut(TEXT_FILE).unwrap();
        data.clone_from(&raw);
        data[offset] = 255;
        assert_eq!(run(&files, &Value::Null)?.0["textLists"], json!({}));
    }
    Ok(())
}
