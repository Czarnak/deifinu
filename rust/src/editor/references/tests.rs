use super::*;
use std::fs;

fn project() -> Result<(tempfile::TempDir, Project, Screen, Changes)> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?.join("Refs.deifinu");
    create(&root, None)?;
    let mut manifest: Value = serde_json::from_slice(&fs::read(root.join(MANIFEST))?)?;
    let lists = json!({
        "graphicLists": {"Pumps":{"mode":"bit"}, "list-7":{"id":7,"mode":"value"}},
        "textLists": {"States":{"mode":"value"}}
    });
    fs::create_dir(root.join("lists"))?;
    fs::write(root.join("lists/index.json"), serde_json::to_vec(&lists)?)?;
    manifest["contents"]["lists"] = json!("lists/index.json");
    fs::write(root.join(MANIFEST), serde_json::to_vec(&manifest)?)?;
    let project = Project::open(&root)?;
    let screen = Screen {
        name: "Test".into(),
        source_path: "Station/Panel/Screens/Test.screen.hmi.yml".into(),
        view_path: "screens/Test.json".into(),
        draft: true,
    };
    let mut pending = Changes::new();
    for (path, data) in [
        (
            "Station/Panel/HMI tags/Test.hmi.yml",
            "#Version: 2.0
TagTables:
  Controls:
    SimpleTags:
      Motor01: { DataType: Bool }
      Témoin: { DataType: Bool }
      Counter: { DataType: DInt }
      Pressure: { DataType: Real }
      Unknown: {}
      Repeated: { DataType: Bool }
  Other:
    SimpleTags: { repeated: { DataType: Bool } }
",
        ),
        (
            "Other/HMI tags/Other.hmi.yml",
            "#Version: 2.0\nTagTables: { Other: { SimpleTags: { Foreign: { DataType: Bool } } } }",
        ),
        (
            "Station/Panel/Scripts/Renamed.hmi.yml",
            "#Version: 2.0\nScriptModules: { Renamed: { ScriptFile: Renamed.hmi.js } }",
        ),
        (
            "Station/Panel/Scripts/Renamed.hmi.js",
            "export function read() {}",
        ),
    ] {
        pending.insert(format!("source/{path}"), Some(data.as_bytes().to_vec()));
    }
    manifest["contents"]["resources"] = json!(pending.keys().collect::<Vec<_>>());
    pending.insert(MANIFEST.into(), Some(serde_json::to_vec(&manifest)?));
    Ok((temp, project, screen, pending))
}

#[test]
fn only_requested_references_load_device_inventory_or_indexes() -> Result<()> {
    let (_temp, initial, screen, mut pending) = project()?;
    let root = initial.root();
    fs::write(root.join("lists/index.json"), b"[]")?;
    let project = Project::open(root)?;
    let batch = json!({"operations":[
        {"op":"setProperty","item":"Start","property":"Width","value":40},
        {"op":"addItem","type":"HmiRectangle","name":"Panel"},
        {"op":"setEvent","item":"Start","action":{"kind":"script","script":"return;"}}
    ]});
    let table = "source/Station/Panel/HMI tags/Test.hmi.yml";
    let bytes = pending.insert(table.into(), None).unwrap();
    assert!(
        project
            .check_cli_references(&screen, &batch, &Value::Null, &pending)?
            .is_empty()
    );

    let tag = json!({"operations":[
        {"op":"bindTag","item":"Start","property":"ProcessValue","tag":"Counter"}
    ]});
    assert!(
        project
            .check_cli_references(&screen, &tag, &Value::Null, &pending)
            .is_err()
    );
    pending.insert(table.into(), bytes);
    assert!(
        project
            .check_cli_references(&screen, &tag, &Value::Null, &pending)?
            .is_empty()
    );
    let binding = json!({"operations":[
        {"op":"setItemBinding","item":"Start","property":"Text",
         "binding":{"kind":"textList","tag":"Foreign","list":"States"}}
    ]});
    let issues = project.check_cli_references(&screen, &binding, &Value::Null, &pending)?;
    assert_eq!(issues[0]["code"], "tag_not_found");
    let list = json!({"operations":[
        {"op":"setProperty","item":"Start","property":"ResourceList","value":"@Default.States"}
    ]});
    assert!(
        project
            .check_cli_references(&screen, &list, &Value::Null, &pending)
            .is_err()
    );
    Ok(())
}

#[test]
fn plain_and_pasted_tag_names_need_only_exist_but_typed_uses_require_one_match() -> Result<()> {
    let (_temp, project, screen, pending) = project()?;
    let batch = json!({"operations":[
        {"op":"bindTag","item":"Plain","property":"ProcessValue","tag":"REPEATED"},
        {"op":"bindTag","item":"Missing","property":"ProcessValue","tag":"Foreign"},
        {"op":"bindTag","item":"Toggle","property":"IsAlternateState","tag":"Repeated"},
        {"op":"setItemBinding","item":"Typed","property":"Visible","binding":{"kind":"tag","tag":"Repeated"}},
        {"op":"setEvent","item":"Event","action":{"kind":"setTag","tag":"Repeated"}},
        {"op":"pasteItems"},
        {"op":"duplicateSeries"}
    ]});
    let result = json!({
        "pastedTags":[
            {"item":"Pasted","tag":"Repeated"},
            {"item":"PastedMissing","tag":"Foreign"},
            {"item":"PastedToggle","property":"IsAlternateState","tag":"Repeated"},
            {"item":"PastedCounter","property":"IsAlternateState","tag":"Counter"}
        ],
        "seriesTags":[{"item":"Series","property":"Visible","tag":"Repeated"}]
    });
    let issues = project.check_cli_references(&screen, &batch, &result, &pending)?;
    let rejected: Vec<_> = issues
        .iter()
        .map(|issue| (field(issue, "item"), field(issue, "code")))
        .collect();
    assert_eq!(
        rejected,
        [
            ("Missing", "tag_not_found"),
            ("Toggle", "tag_not_found"),
            ("Typed", "tag_not_found"),
            ("Event", "tag_not_found"),
            ("PastedMissing", "tag_not_found"),
            ("PastedToggle", "tag_not_found"),
            ("PastedCounter", "tag_type_incompatible"),
            ("Series", "tag_not_found"),
        ]
    );
    assert_eq!(issues[4]["property"], "Tag");
    Ok(())
}

#[test]
fn series_checks_exact_unique_tag_names_and_deduplicates_diagnostics() -> Result<()> {
    let (_temp, project, screen, pending) = project()?;
    let operation = json!({"operations":[{"op":"duplicateSeries"}]});
    let references = json!({"seriesTags":[
        {"item":"Start","property":"Visible","tag":"Motor01"},
        {"item":"Start01","property":"Visible","tag":"motor01"},
        {"item":"Start01","property":"Visible","tag":"motor01"},
        {"item":"Start02","property":"Visible","tag":"Repeated"},
        {"item":"Start03","property":"Visible","tag":"Counter"},
        {"item":"Start04","property":"Visible","tag":"Unknown"}
    ]});
    let issues = project.check_cli_references(&screen, &operation, &references, &pending)?;
    assert_eq!(issues.len(), 4);
    assert_eq!(
        issues[0],
        json!({
            "severity":"error","code":"tag_not_found",
            "message":"The screen's device needs a unique captured match for this exact tag name.",
            "screen":"Test","item":"Start01","property":"Visible","value":"motor01",
            "suggestion":"Choose a captured tag from project inspect --kind tags."
        })
    );
    assert_eq!(issues[1]["value"], "Repeated");
    assert_eq!(
        issues[2]["message"],
        "The captured DInt tag is incompatible with this binding."
    );
    assert_eq!(
        issues[3]["message"],
        "The captured tag has no type information for this binding."
    );
    Ok(())
}

#[test]
fn bindings_check_tags_before_named_lists_and_respect_mode_and_bit_width() -> Result<()> {
    let (_temp, project, screen, pending) = project()?;
    let bind = |binding: Value| json!({"op":"setItemBinding","item":"Button","property":"BackColor","binding":binding});
    let batch = json!({"operations":[
        bind(json!({"kind":"graphicList","tag":"Foreign","list":"Missing"})),
        bind(json!({"kind":"graphicList","tag":"Counter","list":"@Default.list-7"})),
        bind(json!({"kind":"textList","tag":"Counter","list":"Pumps"})),
        bind(json!({"kind":"graphicList","tag":"Pressure","list":"Pumps"})),
        bind(json!({"kind":"textList","tag":"Pressure","list":"@Default.States"})),
        bind(json!({"kind":"bit","tag":"Counter","bit":31})),
        bind(json!({"kind":"bit","tag":"Counter","bit":32})),
        bind(json!({"kind":"range","tag":"Pressure","inputType":"DInt"})),
        bind(json!({"kind":"range","tag":"Pressure","inputType":"Real"})),
        bind(json!({"kind":"tag","tag":"TÉMOIN"}))
    ]});
    let issues = project.check_cli_references(&screen, &batch, &Value::Null, &pending)?;
    assert_eq!(issues.len(), 6, "{issues:?}");
    assert_eq!(issues[0]["code"], "tag_not_found");
    assert_eq!(
        issues[0]["message"],
        "This tag was not captured for the screen's device."
    );
    assert_eq!(
        issues[1]["message"],
        "This graphic list was not captured for the project."
    );
    assert_eq!(
        issues[2]["message"],
        "This text list was not captured for the project."
    );
    assert_eq!(
        issues[2]["suggestion"],
        "Choose a captured list from project inspect --kind lists."
    );
    assert!(
        issues[3..]
            .iter()
            .all(|issue| issue["code"] == "tag_type_incompatible")
    );
    Ok(())
}

#[test]
fn event_imports_use_staged_aliases_and_report_missing_resource_kinds() -> Result<()> {
    let (_temp, project, screen, pending) = project()?;
    let batch = json!({"operations":[
        {"op":"setEvent","item":"Button","action":{"kind":"script","imports":[
            {"alias":"current","module":"Old"},{"alias":"absent","module":"Missing"}
        ]}},
        {"op":"setEvent","item":"Button","action":{"kind":"changeScreen","screen":"Other"}},
        {"op":"setEvent","item":"Button","action":{"kind":"setTag","tag":"Foreign"}},
        {"op":"setTypedProperty","item":"Image","path":["Graphic"],"value":"GraphicCollection.Badge"},
        {"op":"addItem","name":"Placed","set":{"ContainedType":"Absent_V_1_0"}},
        {"op":"setProperty","item":"Display","property":"ResourceList","value":"@Default.States"}
    ]});
    let result = json!({"eventImports":{"current":"Renamed"}});
    let issues = project.check_cli_references(&screen, &batch, &result, &pending)?;
    assert_eq!(issues.len(), 5, "{issues:?}");
    assert_eq!(
        issues[0]["message"],
        "Choose a unique global script named 'Missing' on the screen's device."
    );
    assert_eq!(issues[1]["property"], "screen");
    assert_eq!(
        issues[1]["message"],
        "This screen was not captured for the project."
    );
    assert_eq!(issues[2]["property"], "tag");
    assert_eq!(
        issues[3]["message"],
        "This graphic has no unique retained image file in the project."
    );
    assert_eq!(issues[4]["item"], "Placed");
    assert_eq!(
        issues[4]["suggestion"],
        "Choose an existing resource from project inspect."
    );
    Ok(())
}

#[test]
fn cli_refuses_structured_interfaces_before_looking_up_the_definition() -> Result<()> {
    let (_temp, project, screen, pending) = project()?;
    let operation = json!({"operations":[{"op":"setFaceplateInterface"}]});
    let reference = json!({"item":"Placed","interfaceName":"State","bindingKind":"structureTag",
        "faceplateType":"Unknown_V_1_0","tag":"Control"});
    let result = json!({"faceplateBindings":[reference,reference,
        {"item":"Placed","interfaceName":"Rate","bindingKind":"tag","faceplateType":"Unknown_V_1_0"}
    ]});
    let issues = project.check_cli_references(&screen, &operation, &result, &pending)?;
    assert_eq!(issues.len(), 2);
    assert_eq!(issues[0]["code"], "faceplate_structure_unverified");
    assert_eq!(issues[0]["value"], "State");
    assert_eq!(
        issues[0]["suggestion"],
        "Connect this structured interface in TIA Portal."
    );
    assert_eq!(issues[1]["code"], "faceplate_not_found");
    assert_eq!(
        issues[1]["message"],
        "This faceplate has no unique captured definition with a matching type."
    );
    Ok(())
}

#[test]
fn only_verified_faceplate_event_declarations_become_history_guards() -> Result<()> {
    let (_temp, project, screen, _pending) = project()?;
    let root = project.root();
    fs::create_dir_all(root.join("screens"))?;
    fs::write(root.join(&screen.view_path), br#"{"root":{}}"#)?;
    let mut manifest = project.manifest().clone();
    let mut entries = vec![];
    let mut operations = vec![];
    for (name, events) in [
        ("Unit", json!([])),
        ("Other", Value::Null),
        ("Unused", json!([])),
    ] {
        let token = format!("{name}_V_1_0");
        let path = format!("faceplates/{name}/definition.json");
        let definition = json!({"type":name,"version":"1.0","compiledName":token,
            "interface":[],"interfaceEvents":events});
        let bytes = serde_json::to_vec(&definition)?;
        let hash = crate::registry::content_hash(&bytes, &BTreeMap::new())?;
        fs::create_dir_all(root.join(format!("faceplates/{name}")))?;
        fs::write(root.join(&path), bytes)?;
        entries.push(json!({"type":name,"version":"1.0","containedType":token,"path":path,"contentHash":hash}));
        if name != "Unused" {
            operations.push(json!({"op":"addItem","type":"HmiFaceplateContainer","name":name,"set":{"ContainedType":token}}));
            operations.push(json!({"op":"setEvent","item":name,"event":"Changed"}));
        }
    }
    manifest["contents"]["faceplates"] = Value::Array(entries);
    fs::write(root.join(MANIFEST), serde_json::to_vec(&manifest)?)?;
    let mut verified = vec![];
    let events = Project::open(root)?.faceplate_events(&screen, &operations, &mut verified)?;
    assert_eq!(events, json!({"Unit_V_1_0":[]}));
    assert_eq!(verified, ["faceplates/Unit/definition.json"]);
    Ok(())
}

#[test]
fn scalar_interfaces_use_only_the_hashed_definition_and_declared_types() -> Result<()> {
    let (_temp, project, screen, pending) = project()?;
    let root = project.root();
    let mut definition = json!({
        "type":"Unit", "version":"1.0", "compiledName":"Unit_V_1_0",
        "interface":[
            {"name":"Rate","tagType":"ChromDataType_DInt, PLCTypes","tagPropertyType":"SimpleTag"},
            {"name":"Fixed","dataType":"Bool","isArray":null},
            {"name":"Invalid","dataType":"Bool","tagPropertyType":""}
        ]
    });
    let data = serde_json::to_vec(&definition)?;
    let hash = crate::registry::content_hash(&data, &BTreeMap::new())?;
    let path = "faceplates/Unit/definition.json";
    fs::create_dir_all(root.join("faceplates/Unit"))?;
    fs::write(root.join(path), data)?;
    let mut manifest = project.manifest().clone();
    manifest["contents"]["faceplates"] = json!([{
        "type":"Unit","version":"1.0","containedType":"Unit_V_1_0","path":path,
        "contentHash":hash.to_ascii_uppercase()
    }]);
    fs::write(root.join(MANIFEST), serde_json::to_vec(&manifest)?)?;
    let check = |bindings: Value| {
        Project::open(root)?.check_cli_references(
            &screen,
            &json!({"operations":[{"op":"setFaceplateInterface"}]}),
            &json!({"faceplateBindings":bindings}),
            &pending,
        )
    };
    let fixed = |port: &str| {
        json!({"item":"Placed","interfaceName":port,"bindingKind":"simple",
        "dataType":"Bool","faceplateType":"Unit_V_1_0"})
    };
    let rate = |tag: &str| {
        json!({"item":"Placed","interfaceName":"Rate","bindingKind":"tag",
        "tag":tag,"faceplateType":"Unit_V_1_0"})
    };
    let issues = check(json!([
        fixed("Fixed"),
        rate("Counter"),
        rate("Pressure"),
        fixed("Invalid"),
        fixed("Missing")
    ]))?;
    assert_eq!(issues.len(), 3, "{issues:?}");
    assert_eq!(issues[0]["code"], "tag_type_incompatible");
    assert_eq!(issues[1]["code"], "faceplate_interface_incompatible");
    assert_eq!(issues[2]["code"], "faceplate_interface_not_found");

    // A sibling file must not borrow the trusted definition's content hash.
    let sibling = "faceplates/Unit/alternate.json";
    definition["interface"][1]["name"] = json!("Unexpected");
    fs::write(root.join(sibling), serde_json::to_vec(&definition)?)?;
    manifest["contents"]["faceplates"][0]["path"] = json!(sibling);
    fs::write(root.join(MANIFEST), serde_json::to_vec(&manifest)?)?;
    let issues = check(json!([fixed("Unexpected")]))?;
    assert_eq!(issues[0]["code"], "faceplate_not_found");
    Ok(())
}
