use super::*;
use crate::{bundle::Document, vci::Workspace};

const SAVED: &str = "../tests/fixtures/producer-rdf/project/IM/HMI/I/1/Saved";
const OUTER: &str = "faceplates/faceplate_17.rdf";

fn registered(saved: &Path) -> Result<(tempfile::TempDir, crate::registry::Registry)> {
    let dir = tempfile::tempdir()?;
    let mut registry =
        crate::registry::Registry::open_external(&dir.path().canonicalize()?.join("store"))?;
    let review = registry.review_saved(saved, &[])?;
    assert!(review.diagnostics().is_empty());
    registry.add_reviewed(&review)?;
    Ok((dir, registry))
}

fn workspace() -> Result<(tempfile::TempDir, Workspace)> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().canonicalize()?;
    fs::create_dir_all(root.join("Demo/Panel/Screens"))?;
    fs::write(root.join("Demo/Panel/Screens/Overview.screen.hmi.yml"),"#Version: 2.0
Screens:
  Overview:
    ObjectType: HmiScreen
    Width: 480
    Height: 120
    Layers:
      Main:
        ObjectType: HmiLayerPart
        Items:
          A: { ObjectType: HmiFaceplateContainer, ContainedType: Outer_V_1_0, Width: 240, Height: 120 }
          B: { ObjectType: HmiFaceplateContainer, ContainedType: Outer_V_2_0, Left: 240, Width: 240, Height: 120 }
")?;
    Ok((dir, Workspace::read(&root)?))
}

// Walk the published links from each placement through its exact version to
// the shared child. This exercises the bundle independently of hit testing.
fn assert_trigger_links(doc: &Document, expected: [(&str, &str); 2]) {
    let items = array(&doc.screens[0]["root"]["children"][0]["children"]);
    assert_eq!(items.len(), 2);
    assert_ne!(items[0]["id"], items[1]["id"]);
    let entries = array(&doc.manifest["contents"]["faceplates"]);
    for (name, token) in expected {
        let item = items.iter().find(|item| item["name"] == name).unwrap();
        assert_eq!(item["faceplateType"], token);
        let link = &item["faceplate"];
        assert_eq!(link["status"], "resolved");
        let outer = entries
            .iter()
            .find(|entry| entry["path"] == link["path"])
            .unwrap();
        assert_eq!(outer["contentHash"], link["contentHash"]);
        assert_eq!(
            doc.definitions[outer["path"].as_str().unwrap()]["compiledName"],
            token
        );
        let child = &outer["children"][0];
        assert_eq!(child["itemId"], "5");
        let inner = &doc.definitions[child["path"].as_str().unwrap()];
        assert_eq!(inner["compiledName"], "Inner_V_1_1");
        assert_eq!(inner["screenItems"][0]["properties"]["Name"], "Trigger");
    }
}

#[test]
fn pairs_versioned_graphs_with_shared_child_and_scoped_event_code() -> Result<()> {
    let (_dir, workspace) = workspace()?;
    let saved = Saved::open(&Path::new(SAVED).canonicalize()?)?;
    let (_store, registry) = registered(&Path::new(SAVED).canonicalize()?)?;
    let reopened = crate::registry::Registry::open(registry.root())?;
    // Managed producer's child fingerprint for the synthetic Inner_V_1_1.
    // Self-consistency alone would not detect a change of serialization.
    let dependencies: Vec<_> = reopened
        .evidence()
        .iter()
        .flat_map(|record| array(&record["dependencies"]))
        .collect();
    assert_eq!(dependencies.len(), 2);
    for dependency in dependencies {
        assert_eq!(dependency["reference"]["name"], "Inner_V_1_1");
        assert_eq!(
            dependency["sha256"],
            "776db20438ed927f5aceb3c41ca0a1ba27960f61b983e5e3ec7ad63753ac69fe"
        );
    }
    let bundle = workspace.build_with_registry(&[], &[], Some(&reopened))?;
    let (bundle, _) = saved.pair(&workspace, bundle, true)?;
    let report: Value = serde_json::from_slice(&bundle.files["reports/inventory.json"])?;
    assert_eq!(report["faceplates"]["resolved"], 2, "{report}");
    assert_eq!(report["faceplates"]["missing"], 0);
    assert!(!report.to_string().contains("faceplate-missing"));
    let doc = Document::from_files(bundle.files)?;
    assert_eq!(doc.manifest["schemaVersion"], "0.6");
    assert_eq!(doc.definitions.len(), 3);
    for entry in array(&doc.manifest["contents"]["faceplates"]) {
        let path = entry["path"].as_str().unwrap();
        assert_eq!(
            entry["contentHash"],
            crate::registry::content_hash(&doc.files[path], &Files::new())?
        );
        let definition = &doc.definitions[path];
        let item = &definition["screenItems"][0];
        let event = &item["events"][0];
        let code = event["script"].as_str().unwrap();
        assert!(!code.contains('\r'));
        assert!(code.contains("Faceplate.RaiseEvent"));
        assert_eq!(definition["scriptModules"][0]["scripts"]["code"], code);
        if definition["type"] == "Outer" {
            assert_eq!(entry["children"][0]["itemId"], "5");
            assert_eq!(entry["children"][0]["containedType"], "Inner_V_1_1");
            assert_eq!(event["eventName"], "Pulse");
            assert_eq!(
                definition["interfaceEvents"][0]["params"][0]["name"],
                "Code"
            );
        } else {
            assert_eq!(item["properties"]["Name"], "Trigger");
            assert_eq!(event["eventId"], "Tapped");
        }
    }
    assert_trigger_links(&doc, [("A", "Outer_V_1_0"), ("B", "Outer_V_2_0")]);
    Ok(())
}

#[test]
fn live_capture_requires_registry_approval_for_nested_definitions() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().canonicalize()?;
    let project = root.join("Project.ap21");
    fs::write(&project, "synthetic project")?;
    let saved = root.join("IM/HMI/I/1/Saved");
    for folder in ["general", "graphics", "faceplates"] {
        fs::create_dir_all(saved.join(folder))?;
        for entry in fs::read_dir(Path::new(SAVED).join(folder))? {
            let entry = entry?;
            fs::copy(entry.path(), saved.join(folder).join(entry.file_name()))?;
        }
    }
    let manifest = fs::read_to_string(Path::new(SAVED).join(MANIFEST))?;
    fs::write(
        saved.join(MANIFEST),
        manifest.replace("ESProjectName=\"Fixture\"", "ESProjectName=\"Project\""),
    )?;

    // The exported screens exist only in memory, separate from the compile.
    let fixture = Path::new("../tests/fixtures/producer-rdf");
    let source = fs::read(fixture.join("faceplate-screen.hmi.yml"))?;
    let module = "Overview.screen.VirtualEventModule.hmi.js";
    let files = Files::from([
        (
            "Demo/Panel/Screens/Overview.screen.hmi.yml".into(),
            source.clone(),
        ),
        (
            format!("Demo/Panel/Screens/{module}"),
            fs::read(fixture.join(module))?,
        ),
    ]);
    let mut workspace = Workspace::from_capture(root, files)?;
    workspace.match_live_saved(
        crate::rdf::Saved::for_live(&project, "Panel")?,
        "Demo",
        "Panel",
    )?;
    assert!(!workspace.from_folder());
    let error = workspace
        .build(&[], &[])
        .err()
        .context("Unreviewed Saved capture unexpectedly bundled.")?;
    assert!(
        error
            .downcast_ref::<Incomplete>()
            .unwrap()
            .0
            .iter()
            .any(|issue| issue["code"] == "required-faceplate")
    );
    Ok(())
}

#[test]
fn corrupt_identity_flags_handler_and_cycles_block_capture_of_that_root() -> Result<()> {
    let (_dir, workspace) = workspace()?;
    let mut saved = Saved::open(&Path::new(SAVED).canonicalize()?)?;
    let original = saved.files[OUTER].clone();
    for (offset, byte) in [(0xd0, b'X'), (0xf4, 1), (0x127, 17), (0x171, 9)] {
        let mut bytes = original.clone();
        bytes[offset] = byte;
        saved.files.insert(OUTER.into(), bytes);
        let mut graph = Graph::new(source(&saved));
        assert!(graph.load("Outer_V_1_0", 0).is_err(), "offset {offset}");
        graph.load("Outer_V_2_0", 0)?;
        assert!(graph.packages["Outer_V_1_0"].is_none());
    }
    let mut bundle = workspace.build(&[], &[])?;
    let original = bundle.files.clone();
    let error = project(
        &saved.files,
        &saved.identity,
        &json!({}),
        None,
        &mut bundle,
        Instant::now(),
    )
    .unwrap_err();
    let gaps = &error.downcast_ref::<Incomplete>().unwrap().0;
    assert_eq!(gaps.len(), 2);
    assert!(gaps.iter().all(|gap| gap["code"] == "required-faceplate"
        && gap["path"] == "Demo/Panel/Screens/Overview.screen.hmi.yml"));
    assert_eq!(
        gaps[0]["message"],
        "Overview/Main/A: Faceplate 'Outer_V_1_0' is missing or ambiguous."
    );
    assert_eq!(
        gaps[1]["message"],
        "Overview/Main/B: Faceplate 'Outer_V_2_0' is missing or ambiguous."
    );
    assert_eq!(bundle.files, original);
    Ok(())
}

#[test]
fn explicit_capture_includes_only_roots_and_exact_transitive_dependencies() -> Result<()> {
    let saved = Saved::open(&Path::new(SAVED).canonicalize()?)?;
    let (files, warnings) = saved.capture(&["Outer_V_1_0".into()])?;
    assert!(warnings.is_empty(), "{warnings:?}");
    assert_eq!(
        files.keys().map(String::as_str).collect::<Vec<_>>(),
        ["Inner/v1.1/Inner.json", "Outer/v1.0/Outer.json"]
    );
    let (all, warnings) = saved.capture(&[])?;
    assert_eq!(all.len(), 3);
    assert!(warnings.is_empty());
    let (absent, warnings) = saved.capture(&["Outer".into()])?;
    assert!(absent.is_empty());
    assert_eq!(warnings[0]["code"], "rdf-faceplate-invalid");
    Ok(())
}

// A small, real RDF directory lets these tests exercise both catalog bounds
// and mapper behavior without exposing a constructor for unchecked readers.
fn rdf(records: &[(u32, u32, &[u8])]) -> Vec<u8> {
    let mut prefix = b"RDF\0\x15\x00\x02\x01\x0a\x09\x00\x00\x00\x03\x00\x00\x00".to_vec();
    let first = 41 + records.len() as u32 * 12;
    let mut data = Vec::new();
    let mut table = Vec::new();
    for &(kind, layout, bytes) in records {
        for word in [kind, 0, first + data.len() as u32] {
            table.extend(word.to_le_bytes());
        }
        for word in [layout, bytes.len() as u32, kind, 0] {
            data.extend(word.to_le_bytes());
        }
        data.extend_from_slice(bytes);
    }
    for word in [
        35,
        0x01010000 + first - 21,
        data.len() as u32,
        0,
        0,
        records.len() as u32,
    ] {
        prefix.extend(word.to_le_bytes());
    }
    prefix.extend(table);
    prefix.extend(data);
    prefix
}

fn reference(bytes: &mut Vec<u8>, system: u32, object: u32, element: u32) {
    bytes.push(7);
    for word in [system, object, element] {
        bytes.extend(word.to_le_bytes());
    }
}

fn source(saved: &Saved) -> Source<'_> {
    Source {
        faceplates: faceplate_files(&saved.files),
        identity: &saved.identity,
        graphics: HashMap::new(),
        lists: ResourceLists::default(),
        texts: None,
        start: Instant::now(),
    }
}

fn empty<'a, 'b>(source: &'a Source<'b>) -> Capture<'a, 'b> {
    Capture {
        source,
        assets: Files::new(),
        children: Vec::new(),
        warnings: BTreeMap::new(),
        remaining: MIB,
    }
}

#[test]
fn list_dynamic_requires_the_selected_system() -> Result<()> {
    let mut saved = Saved::open(&Path::new(SAVED).canonicalize()?)?;
    saved.identity.system = 9;
    let source = source(&saved);
    let mut bindings = vec![1, 0, 0, 0, 14, 0, 0, 0, 12, 0, 0, 0, 0, 3];
    reference(&mut bindings, 1, 14, 5);
    let file = rdf(&[(275, 0x0b000010, &bindings), (293, 0x04000010, &[0; 4])]);
    let records = catalog::roots(&file, false, source.start)?;
    let error = empty(&source)
        .dynamics(&records, &mut HashMap::from([(14, json!({}))]), &json!({}))
        .unwrap_err();
    assert_eq!(error.to_string(), "Unexpected list system.");
    Ok(())
}

#[test]
fn scoped_tag_bindings_and_single_bit_converter_preserve_exact_values() -> Result<()> {
    let saved = Saved::open(&Path::new(SAVED).canonicalize()?)?;
    let source = source(&saved);
    // One bidirectional Opacity binding, local tag 31 and converter 12.
    let mut bindings = vec![1, 0, 0, 0, 14, 0, 0, 0, 12, 0, 0, 0, 0, 1, 1];
    reference(&mut bindings, u32::MAX, 31, 1);
    bindings.extend([1, 1, 1]);
    reference(&mut bindings, u32::MAX, 12, 0);
    let mut converter = vec![
        1, 0, 0, 0, 12, 0, 0, 0, 5, 4, 255, 255, 255, 255, 1, 0, 0, 0,
    ];
    let mut row = vec![3, 4, 8, 0, 0, 0, 1, 4, 0, 0, 0, 0, 1];
    row.extend((1u64 << 63).to_le_bytes());
    row.extend((1u64 << 63).to_le_bytes());
    converter.extend((row.len() as u32 + 4).to_le_bytes());
    converter.extend(row);
    converter.push(0);
    let process = |bindings: &[u8], converter: &[u8]| -> Result<Value> {
        let file = rdf(&[(275, 0x0b000010, bindings), (293, 0x04000010, converter)]);
        let records = catalog::roots(&file, false, source.start)?;
        let mut capture = empty(&source);
        let mut elements = HashMap::from([(14, json!({}))]);
        capture.dynamics(
            &records,
            &mut elements,
            &json!({"localTags":[{"objectId":31,"name":"LocalTag"}]}),
        )?;
        assert_eq!(capture.warnings.len(), 2);
        Ok(elements.remove(&14).unwrap())
    };
    let item = process(&bindings, &converter)?;
    let dynamic = &item["dynamics"]["Opacity"];
    assert_eq!(dynamic["tagDynamic"]["tag"]["name"], "LocalTag");
    assert_eq!(dynamic["tagDynamic"]["direction"], "biDirectional");
    assert_eq!(dynamic["tagDynamic"]["twoWay"], false);
    let row = &dynamic["valueConverter"]["mappingTable"]["mappingEntry"];
    assert_eq!(row["condition"], "9223372036854775808");
    assert_eq!(row["relevant"], row["condition"]);
    for (offset, byte) in [(8, 100), (16, 1), (24, 2), (28, 0), (30, 2)] {
        let mut invalid = bindings.clone();
        invalid[offset] = byte;
        assert!(process(&invalid, &converter).is_err(), "offset {offset}");
    }
    converter[18] = 3; // size prefix cannot include even its own length.
    assert!(process(&bindings, &converter).is_err());
    Ok(())
}

#[test]
fn authorization_never_resolves_to_coincident_image_id() -> Result<()> {
    let saved = Saved::open(&Path::new(SAVED).canonicalize()?)?;
    let mut source = source(&saved);
    let mut payload = Vec::new();
    reference(
        &mut payload,
        saved.identity.system,
        saved.identity.collection.unwrap(),
        7,
    );
    source.graphics.insert(7, ("png", &[1, 2, 3]));
    let file = rdf(&[(274, 0x06000010, &payload)]);
    let records = catalog::roots(&file, false, source.start)?;
    let mut capture = empty(&source);
    let auth = capture.value(&mut records[0].payload(), 26, 100)?;
    assert_eq!(auth["$type"], "ChromID");
    assert!(capture.assets.is_empty());
    assert!(capture.warnings.contains_key("rdf-authorization"));
    let graphic = capture.value(&mut records[0].payload(), 26, 242)?;
    assert_eq!(graphic["graphic"], "graphics/graphic_7.png");
    assert_eq!(capture.assets["graphics/graphic_7.png"], [1, 2, 3]);
    capture.remaining = 0;
    assert!(capture.value(&mut records[0].payload(), 26, 242).is_err());
    Ok(())
}

#[test]
fn nested_aliases_require_an_exact_local_and_qualified_owner() -> Result<()> {
    let saved = Saved::open(&Path::new(SAVED).canonicalize()?)?;
    let source = source(&saved);
    let mut capture = empty(&source);
    let mut elements = HashMap::from([
        (
            5,
            json!({"type":"HmiFaceplateContainer","properties":{"ContainedType":"Inner_V_1_1"}}),
        ),
        (6, json!({"type":"HmiDynamicPropertyPart","property":52})),
        (
            7,
            json!({"type":"HmiTagInterfacePart","property":0,"propertyName":"Valve","properties":{"Tag":{"objectId":31}}}),
        ),
    ]);
    let owners = HashMap::from([(6, 5), (7, 6)]);
    let definition = json!({"localTags":[{"objectId":31,"name":"Local"}]});
    assert!(capture.aliases(&mut elements, &owners, &json!({})).is_err());
    elements.get_mut(&6).unwrap()["dynamics"] =
        json!({"Valve":{"dynamicType":"PropertyLinkDynamic"}});
    assert!(
        capture
            .aliases(&mut elements, &owners, &definition)
            .is_err()
    );
    elements.get_mut(&6).unwrap()["dynamics"] = Value::Null;
    capture.aliases(&mut elements, &owners, &definition)?;
    assert_eq!(
        elements[&5]["properties"][".CustomProperties"][".Valve"]["Tag"],
        "Local"
    );
    assert!(
        capture
            .aliases(&mut elements, &owners, &definition)
            .is_err()
    );
    Ok(())
}

#[test]
fn compiled_pair_rejects_missing_graphics_in_already_materialized_roots() -> Result<()> {
    let (workspace_dir, _) = workspace()?;
    let screens = workspace_dir.path().join("Demo/Panel/Screens");
    let overview = screens.join("Overview.screen.hmi.yml");
    let template = fs::read_to_string(&overview)?;
    let saved = Saved::open(&Path::new(SAVED).canonicalize()?)?;
    for nested in [false, true] {
        // The first encounter determines the owner on each screen. Later
        // placements of that same definition must not duplicate diagnostics.
        let screen = if nested {
            template.replace("Outer_V_1_0", "Outer_V_2_0")
        } else {
            template.replace("Outer_V_2_0", "Outer_V_1_0")
        };
        fs::write(&overview, &screen)?;
        fs::write(
            screens.join("Page.screen.hmi.yml"),
            screen.replace("Overview:", "Page:"),
        )?;
        let workspace = Workspace::read(&workspace_dir.path().canonicalize()?)?;
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        let capture = root.join("capture");
        let first = capture.join("Outer/v1.0");
        let second = capture.join("Outer/v2.0");
        fs::create_dir_all(&first)?;
        fs::create_dir_all(&second)?;
        // The capture scanner sees both references outside the properties object.
        fs::write(
            first.join("Outer.json"),
            serde_json::to_vec(&json!({
                "type":"Outer","version":"1.0","compiledName":"Outer_V_1_0",
                "screenItems":[
                    {"Graphic":{"graphic":"graphics/symbol.png"},"left":7},
                    {"Graphic":{"graphic":"graphics/alarm.png"},"left":8}
                ]
            }))?,
        )?;
        let items = if nested {
            json!([{"type":"HmiFaceplateContainer","elementId":5,
                "properties":{"ContainedType":"Outer_V_1_0"}}])
        } else {
            json!([])
        };
        fs::write(
            second.join("Outer.json"),
            serde_json::to_vec(&json!({
                "type":"Outer","version":"2.0","compiledName":"Outer_V_2_0","screenItems":items
            }))?,
        )?;
        let mut registry = crate::registry::Registry::open(&root.join("store"))?;
        assert_eq!(registry.add(&capture)?["added"], 2);
        let bundle = workspace.build_with_registry(&[], &[], Some(&registry))?;
        let report: Value = serde_json::from_slice(&bundle.files["reports/inventory.json"])?;
        assert_eq!(report["faceplates"]["resolved"], 4);
        assert_eq!(
            report["faceplates"]["missingGraphics"],
            if nested { 0 } else { 2 }
        );
        let error = saved
            .pair(&workspace, bundle, true)
            .err()
            .context("Compiled pair published a faceplate with a missing graphic.")?;
        let gaps = &error.downcast_ref::<Incomplete>().unwrap().0;
        let owner = if nested {
            "Outer_V_2_0/5/Outer_V_1_0"
        } else {
            "Outer_V_1_0"
        };
        let graphics: Vec<_> = gaps
            .iter()
            .filter(|issue| issue["code"] == "required-graphic")
            .collect();
        assert_eq!(graphics.len(), 4, "{gaps:?}");
        for screen in ["Overview", "Page"] {
            for asset in ["alarm", "symbol"] {
                let expected = format!(
                    "{screen}/Main/A/{owner}: Faceplate asset 'graphics/{asset}.png' is unavailable."
                );
                let path = format!("Demo/Panel/Screens/{screen}.screen.hmi.yml");
                assert!(
                    graphics
                        .iter()
                        .any(|issue| issue["path"] == path && issue["message"] == expected),
                    "{gaps:?}"
                );
            }
        }
    }
    Ok(())
}

#[test]
fn compiled_roots_embed_in_depth_first_order_and_obey_all_child_pins() -> Result<()> {
    let (_dir, workspace) = workspace()?;
    let path = Path::new(SAVED).canonicalize()?;
    let saved = Saved::open(&path)?;
    let dir = tempfile::tempdir()?;
    let mut registry =
        crate::registry::Registry::open_external(&dir.path().canonicalize()?.join("store"))?;
    let review = registry.review_saved(&path, &[])?;
    assert!(review.diagnostics().is_empty());
    registry.add_reviewed(&review)?;
    let build = || workspace.build_with_registry(&[], &[], Some(&registry));
    let mut before = build()?;
    let original: Value = serde_json::from_slice(&before.files["bundle.json"])?;
    let roots = array(&original["contents"]["faceplates"]);
    assert_eq!(roots.len(), 2);
    project(
        &Files::new(),
        &saved.identity,
        &Value::Null,
        None,
        &mut before,
        Instant::now(),
    )?;
    let doc = Document::from_files(before.files)?;
    assert_eq!(doc.manifest["schemaVersion"], "0.6");
    assert_eq!(doc.definitions.len(), 3);
    let entries = array(&doc.manifest["contents"]["faceplates"]);
    assert_eq!(entries.len(), 3);
    for (index, name) in ["Outer_V_1_0", "Inner_V_1_1", "Outer_V_2_0"]
        .iter()
        .enumerate()
    {
        let entry = &entries[index];
        let hash = entry["contentHash"].as_str().unwrap();
        let expected = format!("faceplates/{:04}/{hash}/definition.json", index + 1);
        assert_eq!(entry["containedType"], *name);
        assert_eq!(entry["path"], expected);
        assert!(doc.files.contains_key(&expected));
    }
    let placements = array(&doc.screens[0]["root"]["children"][0]["children"]);
    for (index, linked) in [&entries[0], &entries[2]].into_iter().enumerate() {
        assert_eq!(linked["contentHash"], roots[index]["contentHash"]);
        assert_eq!(placements[index]["faceplate"]["path"], linked["path"]);
        assert_eq!(linked["children"][0]["path"], entries[1]["path"]);
        assert_eq!(
            linked["children"][0]["contentHash"],
            entries[1]["contentHash"]
        );
    }
    assert!(!doc.files.contains_key(roots[1]["path"].as_str().unwrap()));
    for pin in [None, Some("e".repeat(64))] {
        let mut candidate = build()?;
        candidate.registry_pins.insert("Inner_V_1_1".into(), pin);
        let error = project(
            &saved.files,
            &saved.identity,
            &Value::Null,
            None,
            &mut candidate,
            Instant::now(),
        )
        .unwrap_err();
        let gaps = &error.downcast_ref::<Incomplete>().unwrap().0;
        for location in ["Overview/Main/A:", "Overview/Main/B:"] {
            for code in ["required-faceplate", "required-faceplate-link"] {
                assert!(
                    gaps.iter().any(|issue| issue["code"] == code
                        && issue["message"].as_str().unwrap().starts_with(location)),
                    "{gaps:?}"
                );
            }
        }
        let staged: Value = serde_json::from_slice(&candidate.files["bundle.json"])?;
        assert_eq!(array(&staged["contents"]["faceplates"]), roots);
    }
    Ok(())
}

mod interfaces;
