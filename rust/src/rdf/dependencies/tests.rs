use super::*;

fn check(doc: &Document, catalog: &Value, system_id: u32) -> anyhow::Result<()> {
    validate(doc, catalog, system_id, proof::Evidence::default(), vec![]).map(|_| ())
}

const VIEW: &str = "Panel/Screens/View.screen.hmi.yml";
const TARGET: &str = "Panel/Screens/Target.screen.hmi.yml";

fn view(properties: Value) -> (Document, Value) {
    let source = json!({"Screens":{"View":{"ObjectType":"HmiScreen","Width":640,"Height":360,
        "Layers":{"Main":{"ObjectType":"HmiLayerPart","Items":{"Item":properties}}}}}});
    let screen = crate::projection::project(VIEW, &source).unwrap();
    let doc = Document {
        screens: vec![screen],
        ..Default::default()
    };
    (doc, json!({"screens":[{"name":"View","path":VIEW}]}))
}

fn gaps(doc: &Document, catalog: &Value) -> Vec<Value> {
    let error = check(doc, catalog, 1).unwrap_err();
    error.downcast::<Incomplete>().unwrap().0
}

#[test]
fn list_validation_includes_retained_items_and_layers_outside_the_view_tree() {
    let field = json!({"ObjectType":"HmiSymbolicIOField","ResourceList":"list-17"});
    let (mut doc, catalog) = view(json!({"Layers":{"Extra":{"Items":{"Field":field}}}}));
    doc.screens[0]["root"]["properties"]["Items"] = json!({"Direct":field,"Broken":42});
    let issues = gaps(&doc, &catalog);
    assert_eq!(issues.len(), 3);
    for location in ["View/Direct", "View/Main/Item/Extra/Field"] {
        assert!(
            issues
                .iter()
                .any(|issue| issue["code"] == "required-text-list"
                    && text(&issue["message"]).starts_with(location))
        );
    }
    assert!(
        issues
            .iter()
            .any(|issue| issue["code"] == "unverified-dependency")
    );
}

#[test]
fn excluded_targets_and_catalog_diagnostics_block_only_compiled_selection() {
    let (mut doc, mut catalog) = view(json!({"ObjectType":"HmiScreenWindow","Screen":"Target"}));
    catalog["screens"][0]["dependencies"] = json!([{"path":TARGET,"reason":"Screen window"}]);
    catalog["screens"][0]["diagnostics"] = json!(["Pop-up target is computed or unsupported."]);
    let issues = gaps(&doc, &catalog);
    assert_eq!(issues.len(), 2);
    assert!(issues.iter().all(|d| d["code"] == "required-screen"));
    assert_eq!(
        issues[1]["message"],
        format!("Screen window requires '{TARGET}'.")
    );
    doc.screens
        .push(json!({"name":"Target","sourcePath":TARGET}));
    catalog["screens"][0]["diagnostics"] = json!([]);
    catalog["screens"]
        .as_array_mut()
        .unwrap()
        .push(json!({"name":"Target","path":TARGET}));
    check(&doc, &catalog, 1).unwrap();
}

#[test]
fn every_bound_converter_output_is_required_and_unused_converters_are_irrelevant() {
    let (mut doc, catalog) = view(
        json!({"ObjectType":"HmiGraphicView","Graphic":"GraphicCollection.static",
        "Dynamics":{"Graphic":{"ObjectType":"HmiTagDynamic","ValueConverter":"Choice"}}}),
    );
    doc.graphics
        .insert("static".into(), "graphics/static.png".into());
    doc.screens[0]["root"]["properties"]["ValueConverters"] = json!({
        "Unused":{"Default":"GraphicCollection.ignored"},
        "Choice":{"Default AS Ref":"GraphicCollection.default","Entries":{"First":{
            "Value AS Ref":{"graphic":"GraphicCollection.row"},
            "AlternateValue AS Ref":"GraphicCollection.alternate"}}}
    });
    let missing = gaps(&doc, &catalog);
    assert_eq!(missing.len(), 3);
    for (issue, name) in missing.iter().zip(["alternate", "default", "row"]) {
        assert_eq!(issue["code"], "required-graphic");
        assert_eq!(
            issue["message"],
            format!(
                "View/Main/Item: Graphic 'GraphicCollection.{name}' is unavailable or ambiguous."
            )
        );
    }
    let failure = Incomplete(missing);
    assert!(failure.to_string().starts_with("The selected screens have unavailable compiled dependencies. View/Main/Item: Graphic 'GraphicCollection.alternate'"));
}

#[test]
fn dynamic_window_names_must_be_unique_in_the_whole_device_even_if_only_one_is_selected() {
    let (mut doc, mut catalog) = view(json!({"ObjectType":"HmiScreenWindow","Dynamics":{
        "slot":{"Property":".Screen","ObjectType":"HmiFlashingDynamic","Value":"Target"}}}));
    doc.screens
        .push(json!({"name":"Target","sourcePath":TARGET}));
    catalog["screens"].as_array_mut().unwrap().extend([
        json!({"name":"Target","path":TARGET}),
        json!({"name":"Target","path":"Other/Screens/Other.screen.hmi.yml"}),
    ]);
    check(&doc, &catalog, 1).unwrap();
    catalog["screens"]
        .as_array_mut()
        .unwrap()
        .push(json!({"name":"Target","path":"Panel/Screens/Subfolder/Duplicate.screen.hmi.yml"}));
    assert_eq!(gaps(&doc, &catalog)[0]["code"], "required-screen");
}

#[test]
fn unbounded_and_malformed_targets_fail_even_if_hidden() {
    let (doc, catalog) = view(json!({"ObjectType":"HmiGraphicView","Visible":false,
        "AlternateGraphic":{"name":"bad"},"Dynamics":{"Graphic":{"ObjectType":"HmiScriptDynamic"}}}));
    let issues = gaps(&doc, &catalog);
    assert_eq!(issues.len(), 2);
    assert!(issues.iter().all(|d| d["code"] == "unverified-dependency"));
}

#[test]
fn list_lookup_checks_the_right_kind_all_rows_and_default_including_qualified_references() {
    let (mut doc, catalog) = view(
        json!({"ObjectType":"HmiSymbolicIOField","ResourceList":"Missing",
        "Dynamics":{"Graphic":{"ObjectType":"HmiResourceListDynamic",
            "ResourceList":{"objectId":"453","elementId":18}}}}),
    );
    doc.lists = json!({"graphicLists":{"Signals":{"objectId":453,"id":18,
        "entries":[{"value":1,"graphic":"Present"},{"value":2,"graphic":"Missing"}],
        "default":{"graphic":"MissingDefault"}}}})
    .into();
    doc.graphics
        .insert("Present".into(), "graphics/image.png".into());
    let issues = gaps(&doc, &catalog);
    assert_eq!(issues.len(), 3);
    assert_eq!(issues[0]["code"], "required-graphic");
    assert_eq!(issues[1]["code"], "required-graphic");
    assert_eq!(issues[2]["code"], "required-text-list");
}

#[test]
fn nested_assets_and_script_targets_are_checked_relative_to_the_owning_package() {
    let (mut doc, catalog) =
        view(json!({"ObjectType":"HmiFaceplateContainer","ContainedType":"Outer"}));
    let outer = "faceplates/outer/definition.json";
    let inner = "faceplates/inner/definition.json";
    doc.manifest = json!({"contents":{"faceplates":[
        {"containedType":"Outer","path":outer,"files":["faceplates/outer/graphics/test.png"],
            "children":[{"containedType":"Inner","path":inner,"itemId":"1"}]},
        {"containedType":"Inner","path":inner,"files":[]}
    ]}});
    doc.definitions.insert(outer.into(), json!({}));
    doc.definitions.insert(inner.into(), json!({
        "screenItems":[{"type":"HmiGraphicView","properties":{"Graphic":{"graphic":"graphics/test.png"}}}],
        "scriptModules":[{"scripts":{"code":"HMIRuntime.UI.SysFct.ChangeScreen(\"Missing\", \"/\");"}}]
    }));
    let issues = gaps(&doc, &catalog);
    assert!(issues.iter().any(|d| d["code"] == "required-graphic"));
    assert!(issues.iter().any(|d| d["code"] == "required-screen"));
}

#[test]
fn navigation_gap_does_not_discard_unrelated_captured_definitions() -> anyhow::Result<()> {
    let path = std::path::Path::new("../tests/fixtures/producer-rdf/project/IM/HMI/I/1/Saved");
    let mut saved = crate::rdf::Saved::open(&path.canonicalize()?)?;
    let clean = saved.capture_with_evidence(&[])?;
    let bytes = saved.files.get_mut("faceplates/faceplate_19.rdf").unwrap();
    let original = br#"Faceplate.RaiseEvent("Pulse", {Code: String(Code)});"#;
    let navigation = br#"HMIRuntime.UI.SysFct.ChangeScreen("Detail", "/");"#;
    let at = bytes
        .windows(original.len())
        .position(|s| s == original)
        .unwrap();
    bytes[at..at + original.len()].fill(b' ');
    bytes[at..at + navigation.len()].copy_from_slice(navigation);

    let mixed = saved.capture_with_evidence(&[])?;
    assert_eq!(mixed.definitions, clean.definitions);
    assert_eq!(mixed.evidence, clean.evidence[..2]);
    assert_eq!(
        mixed.diagnostics,
        [json!({
            "path":"Outer_V_2_0","code":"required-screen","containedType":"Outer_V_2_0","severity":0,
            "message":"Outer_V_2_0: Screen target 'Detail' is not uniquely included."
        })]
    );
    Ok(())
}

#[test]
fn capture_keeps_first_encounter_order_but_fingerprints_use_sorted_scope() {
    check_dependency_order("Z", "A");
    // The UTF-16 surrogate pair sorts before the private-use character,
    // even though their UTF-8 bytes would sort in the opposite order.
    check_dependency_order("\u{e000}", "\u{1f600}");
}

fn check_dependency_order(later: &str, earlier: &str) {
    let mut doc = Document {
        manifest: json!({"contents":{"faceplates":[
            {"containedType":"Root","path":"r","contentHash":"r",
                "children":[{"containedType":"Parent","itemId":"1"}]},
            {"containedType":"Parent","path":"p","contentHash":"p","children":[
                {"containedType":later,"itemId":"1"},
                {"containedType":earlier,"itemId":"2"},
                {"containedType":later,"itemId":"3"}
            ]},
            {"containedType":earlier,"path":"a","contentHash":"a"},
            {"containedType":later,"path":"z","contentHash":"z"}
        ]}}),
        ..Document::default()
    };
    for path in ["r", "p", "a", "z"] {
        doc.definitions.insert(path.into(), json!({}));
    }

    let capture = capture_evidence(&doc, 1, "saved-a").unwrap();
    assert!(capture.gaps.is_empty());
    let items = array(&capture.records[1]["dependencies"]);
    assert_eq!(items.len(), 2);
    assert_eq!(items[0]["reference"]["name"], later);
    assert_eq!(items[1]["reference"]["name"], earlier);

    // FaceplateDependencyCatalog sorts the fingerprint scope independently.
    let child = |name: &str, item: &Value| {
        json!({
            "Reference":{"Kind":3,"Name":name,"ObjectId":null,"ElementId":null},
            "Sha256":item["sha256"]
        })
    };
    let bytes = crate::wire::bytes(&json!({
        "FingerprintVersion":1,"ContentHash":"p",
        "scope":[child(earlier, &items[1]), child(later, &items[0])]
    }))
    .unwrap();
    assert_eq!(
        capture.records[0]["dependencies"][0]["sha256"],
        crate::hash::sha256_hex(&bytes)
    );
}

#[test]
fn shared_child_gaps_are_reported_for_each_root_in_capture_order() {
    let mut doc = Document {
        manifest: json!({"contents":{"faceplates":[
            {"containedType":"Parent","path":"p","contentHash":"p",
                "children":[{"containedType":"Child","itemId":"1"}]},
            {"containedType":"Child","path":"c","contentHash":"c"},
            {"containedType":"Good","path":"g","contentHash":"g"}
        ]}}),
        ..Document::default()
    };
    doc.definitions.insert("p".into(), json!({}));
    doc.definitions.insert("g".into(), json!({}));
    doc.definitions.insert("c".into(), json!({
        "screenItems":[{"type":"HmiSymbolicIOField","properties":{"ResourceList":"Missing"}}],
        "scriptModules":[{"scripts":{"code":"HMIRuntime.UI.SysFct.ChangeScreen(\"Detail\", \"/\");"}}]
    }));

    let capture = capture_evidence(&doc, 1, "saved-a").unwrap();
    assert_eq!(
        capture.records,
        [json!({"definitionHash":"g","sourceSnapshot":"saved-a","dependencies":[]})]
    );
    let gaps: Vec<_> = capture
        .gaps
        .iter()
        .map(|(path, code, message)| (path.as_str(), code.as_str(), message.as_str()))
        .collect();
    assert_eq!(
        gaps,
        [
            (
                "Parent",
                "required-faceplate-dependency",
                "A Faceplate dependency is unavailable or ambiguous."
            ),
            (
                "Parent",
                "required-screen",
                "Parent/1/Child: Screen target 'Detail' is not uniquely included."
            ),
            (
                "Child",
                "required-faceplate-dependency",
                "A TextList dependency is unavailable or ambiguous."
            ),
            (
                "Child",
                "required-screen",
                "Child: Screen target 'Detail' is not uniquely included."
            ),
        ]
    );
}

#[test]
fn an_external_graphic_requires_exact_evidence_for_the_current_definition() {
    let (mut doc, catalog) =
        view(json!({"ObjectType":"HmiFaceplateContainer","ContainedType":"Badge"}));
    let path = "faceplates/badge/definition.json";
    let hash = "b".repeat(64);
    doc.manifest = json!({"contents":{"graphics":"graphics/index.json","faceplates":[
        {"containedType":"Badge","path":path,"contentHash":hash}
    ]}});
    doc.definitions.insert(
        path.into(),
        json!({"screenItems":[
            {"properties":{"Graphic":"GraphicCollection.Marker"}}
        ]}),
    );
    doc.graphics
        .insert("Marker".into(), "graphics/image.png".into());
    doc.files.insert(
        "graphics/index.json".into(),
        serde_json::to_vec(&json!({
            "graphics":[{"file":"graphics/image.png","format":"png","sha256":"a".repeat(64)}]
        }))
        .unwrap(),
    );
    assert_eq!(
        gaps(&doc, &catalog)[0]["code"],
        "faceplate-dependency-recapture"
    );
    let bytes = format!(
        r#"{{"FingerprintVersion":1,"Format":"png","Sha256":"{}"}}"#,
        "a".repeat(64)
    );
    let mut evidence = json!({"definitionHash":hash, "sourceSnapshot":"Synthetic", "dependencies":[
        {"reference":{"kind":2,"name":"Marker"},"sha256":crate::hash::sha256_hex(bytes.as_bytes())}
    ]});
    super::check(
        &mut doc,
        &catalog,
        1,
        std::slice::from_ref(&evidence),
        "Synthetic",
        None,
        vec![],
    )
    .unwrap();
    evidence["dependencies"][0]["sha256"] = json!("c".repeat(64));
    assert!(
        super::check(
            &mut doc,
            &catalog,
            1,
            &[evidence],
            "Synthetic",
            None,
            vec![]
        )
        .is_err()
    );
}

#[test]
fn plan_gaps_merge_with_resource_issues_and_keep_full_locations() {
    let (mut doc, catalog) = view(
        json!({"ObjectType":"HmiFaceplateContainer","ContainedType":"Badge","Graphic":"GraphicCollection.Missing"}),
    );
    let gap = json!({"code":"required-faceplate","path":VIEW,"message":"View/Main/Item: Faceplate 'Badge' is missing or ambiguous."});
    let error = super::check(
        &mut doc,
        &catalog,
        1,
        &[],
        "saved-a",
        None,
        vec![gap.clone()],
    )
    .unwrap_err();
    let issues = error.downcast::<Incomplete>().unwrap().0;
    assert_eq!(issues.len(), 2);
    assert_eq!(issues[0], gap);
    assert_eq!(issues[1]["code"], "required-graphic");
}

fn text_list(owner: u32, id: u32, text: &str) -> Value {
    json!({"objectId":owner,"id":id,"mode":"value","entries":[{"value":1,"text":{"en-US":text}}]})
}

fn source_plate() -> (Document, Value, Vec<Value>) {
    let (mut doc, catalog) =
        view(json!({"ObjectType":"HmiFaceplateContainer","ContainedType":"Badge"}));
    let path = "faceplates/badge/definition.json";
    doc.manifest = json!({"schemaVersion":"0.5","contents":{"faceplates":[
        {"containedType":"Badge","path":path,"contentHash":"b".repeat(64),"files":[]}
    ]}});
    doc.definitions.insert(
        path.into(),
        json!({"screenItems":[
            {"type":"HmiSymbolicIOField","properties":{"ResourceList":8}}
        ]}),
    );
    doc.lists = json!({"textLists":{"Statuses":text_list(12,8,"Open")}}).into();
    let capture = capture_evidence(&doc, 1, "saved-a").unwrap();
    assert!(capture.gaps.is_empty());
    let evidence = capture.records;
    assert_eq!(evidence[0]["dependencies"][0]["reference"]["elementId"], 8);
    (doc, catalog, evidence)
}

#[test]
fn a_unique_equivalent_list_changes_only_the_reference_in_the_bundle_manifest() {
    let (mut doc, catalog, evidence) = source_plate();
    let definitions = doc.definitions.clone();
    let lists = json!({"textLists":{"New statuses":text_list(15,20,"Open")}});
    doc.lists = lists.clone().into();
    super::check(
        &mut doc,
        &catalog,
        1,
        &evidence,
        "saved-b",
        Some(&lists),
        vec![],
    )
    .unwrap();
    let manifest: Value = serde_json::from_slice(&doc.files["bundle.json"]).unwrap();
    assert_eq!(manifest["schemaVersion"], "0.6");
    assert_eq!(
        manifest["contents"]["faceplates"][0]["listRemappings"],
        json!([
            {"kind":"text","source":{"elementId":8},"target":{"name":"New statuses"}}
        ])
    );
    assert_eq!(doc.definitions, definitions);
}

#[test]
fn an_unchanged_id_wins_over_an_equivalent_copy_without_a_schema_upgrade() {
    let (mut doc, catalog, evidence) = source_plate();
    let lists = json!({"textLists":{"Statuses":text_list(12,8,"Open"),"Duplicate":text_list(15,20,"Open")}});
    doc.lists = lists.clone().into();
    super::check(
        &mut doc,
        &catalog,
        1,
        &evidence,
        "saved-b",
        Some(&lists),
        vec![],
    )
    .unwrap();
    assert_eq!(doc.manifest["schemaVersion"], "0.5");
    assert!(
        doc.manifest["contents"]["faceplates"][0]
            .get("listRemappings")
            .is_none()
    );
}

#[test]
fn same_snapshot_conflicting_ids_and_incomplete_or_ambiguous_lists_require_recapture() {
    let renamed = json!({"textLists":{"New":text_list(15,20,"Open")}});
    for (snapshot, complete, lists) in [
        ("saved-a", true, renamed.clone()),
        ("saved-b", false, renamed),
        (
            "saved-b",
            true,
            json!({"textLists":{"New":text_list(15,20,"Open")},"blockedTextIds":[8]}),
        ),
        (
            "saved-b",
            true,
            json!({"textLists":{"Statuses":text_list(12,8,"Closed"),"New":text_list(15,20,"Open")}}),
        ),
        (
            "saved-b",
            true,
            json!({"textLists":{"Another":text_list(12,18,"Open"),"New":text_list(15,20,"Open")}}),
        ),
    ] {
        let (mut doc, catalog, evidence) = source_plate();
        doc.lists = lists.clone().into();
        let error = super::check(
            &mut doc,
            &catalog,
            1,
            &evidence,
            snapshot,
            complete.then_some(&lists),
            vec![],
        )
        .unwrap_err();
        assert_eq!(
            error.downcast::<Incomplete>().unwrap().0[0]["code"],
            "faceplate-dependency-recapture"
        );
        assert_eq!(doc.manifest["schemaVersion"], "0.5");
    }
}
