use super::*;
use deifinu::{batch, editor};

fn inventory() -> (Document, Value) {
    let mut doc = Document::default();
    let screen = json!({"sourcePath":"Line/Panel/Screens/Main.screen.hmi.yml"});
    doc.libraries.insert("source/Line/Panel/HMI tags/Main.hmi.yml".into(),json!({
        "TagTables":{"Main":{
            "SimpleTags":{
                "Running":{"DataType":"Bool"},"AlarmId":{"DataType":"UDInt"},"Pressure":{"DataType":"Real"},
                "Alias":{"DataType":"Int"},"alias":{"DataType":"Bool"},"Samples.1":{"DataType":"Int"}
            },
            "StructureTags":{"Pump":{"DataType":"Struct",".Speed":{"DataType":"DInt"}}},
            "ArrayTags":{"Samples":{"DataType":"Array","Members":{"0":{"DataType":"Int"},"1":{"DataType":"Int"}}}}
        }}
    }));
    doc.libraries.insert("source/Line/Other/HMI tags/A.hmi.yml".into(),json!({
        "TagTables":{"Other":{"SimpleTags":{"AlarmId":{"DataType":"String"},"Remote":{"DataType":"Bool"}}}}
    }));
    doc.manifest = json!({"contents":{"lists":"lists.json"}});
    doc.files.insert("lists.json".into(),serde_json::to_vec(&json!({
        "textLists":{"AlarmText":{"mode":"value"},"Bits":{"mode":"bit"},"list-2":{"id":2,"mode":"value"},
                     "list-30-4":{"objectId":30,"id":4,"mode":"bit"},"Bad.Name":{"mode":"value"}},
        "graphicLists":{"AlarmIcons":{"mode":"bit-number"}}
    })).unwrap());
    (doc, screen)
}

#[test]
fn captured_tag_choices_are_unambiguous_scoped_and_type_compatible() {
    let (doc, screen) = inventory();
    let options = Choices::new(&doc, Some(&screen), "textList");
    let names = |mode, key| {
        options
            .tags
            .iter()
            .filter(|t| t.usable(mode, key))
            .map(|t| t.name.as_str())
            .collect::<Vec<_>>()
    };
    // The exported spelling Samples.1 is ambiguous. Samples[1] is unique.
    assert_eq!(names("tag", "IsAlternateState"), ["Running"]);
    assert_eq!(
        names("range", "BackColor"),
        [
            "AlarmId",
            "Pressure",
            "Pump.Speed",
            "Samples[0]",
            "Samples[1]"
        ]
    );
    assert_eq!(
        names("bit", "Visible"),
        [
            "AlarmId",
            "Pump.Speed",
            "Running",
            "Samples[0]",
            "Samples[1]"
        ]
    );
    assert_eq!(options.tags[0].range_input(), Some("LReal"));
    assert_eq!(options.tags[2].range_input(), Some("DInt"));
    assert_eq!(options.lists_for(Some(&options.tags[0])).count(), 2);
    let lists = options
        .lists_for(Some(&options.tags[1]))
        .collect::<Vec<_>>();
    assert_eq!(lists.len(), 1);
    assert_eq!(lists[0].0, "@Default.AlarmText");
    assert!(Choices::new(&doc, None, "textList").tags.is_empty());
    assert!(modes("HmiSlider", "ProcessValue", "value").is_empty());
}

#[test]
fn named_lists_keep_distinct_native_shapes() -> Result<()> {
    // Mirrors web/test/itemBindings.test.ts for existing text and graphic lists.
    let (doc, screen) = inventory();
    let mut operations = vec![];
    for (item, ty, key, mode) in [
        ("Text", "HmiSymbolicIOField", "ProcessValue", "textList"),
        ("Picture", "HmiGraphicView", "Graphic", "graphicList"),
    ] {
        let target = json!({"name":item,"objectType":ty});
        assert!(available(&target, key, "").contains(&mode));
        let choices = Choices::new(&doc, Some(&screen), mode);
        let tag = &choices.tags[0];
        let mut op = start(&target, key, mode);
        choose_tag(&mut op["binding"], mode, tag);
        op["binding"]["list"] = json!(choices.lists_for(Some(tag)).next().unwrap().0);
        operations.push(op);
    }
    let source = "#Version: 2.0\nScreens:\n  Main:\n    ObjectType: HmiScreen\n    Layers:\n      Layer_0:\n        ObjectType: HmiLayerPart\n        Items:\n          Text:\n            ObjectType: HmiSymbolicIOField\n          Picture:\n            ObjectType: HmiGraphicView\n";
    let result = deifinu::edits::edit_screen(
        &json!({"source":source,"batch":{"screen":"Main","operations":operations}}),
    )?;
    assert_eq!(result["diagnostics"], json!([]));
    let yaml = deifinu::edits::read_source(text(&result["source"]))?;
    let items = &yaml["Screens"]["Main"]["Layers"]["Layer_0"]["Items"];
    assert_eq!(items["Text"]["ResourceList"], "@Default.AlarmText");
    assert_eq!(
        items["Text"]["Dynamics"]["ProcessValue"]["ObjectType"],
        "HmiTagDynamic"
    );
    let graphic = &items["Picture"]["Dynamics"]["Graphic"];
    assert_eq!(graphic["ResourceList"], "@Default.AlarmIcons");
    assert_eq!(graphic["ObjectType"], "HmiResourceListDynamic");
    Ok(())
}

#[test]
fn no_replacement_for_indirect_scripted_or_ambiguous_properties() {
    let mut item = json!({"objectType":"HmiRectangle","properties":{"Dynamics":{"A":{
        "Property":"Visible","ObjectType":"HmiTagDynamic","Indirect":true,"Tag":"Pump"
    }}}});
    assert!(available(&item, "Visible", "boolean").is_empty());
    item["properties"]["Dynamics"]["A"]["Indirect"] = json!("False");
    assert_eq!(
        available(&item, "Visible", "boolean"),
        ["retarget", "tag", "bit"]
    );
    item["properties"]["Dynamics"]["B"] =
        json!({"ObjectType":"HmiScriptDynamic","Property":"Visible"});
    assert!(available(&item, "Visible", "boolean").is_empty());
    item["properties"]["Dynamics"]
        .as_object_mut()
        .unwrap()
        .remove("A");
    assert!(available(&item, "Visible", "boolean").is_empty());
    let mut rows = json!([{"from":4,"to":7},{"from":0,"to":4}]);
    assert!(bounds(array(&rows), true).is_none());
    rows[1]["to"] = json!(3.5);
    assert!(bounds(array(&rows), true).is_none());
    assert_eq!(bounds(array(&rows), false), Some(7.));
    assert_eq!(rows[0]["from"], 4);
}

fn save(project: &Project, op: Value) -> Result<Project> {
    let plan = batch::apply(project, &json!({"screen":"Main","operations":[op]}))?;
    assert!(plan.success(), "{:?}", plan.diagnostics);
    project.save(plan.changes)
}

#[test]
fn checked_color_and_boolean_bindings_roundtrip_and_retarget_without_losing_converter() -> Result<()>
{
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?.join("Bindings.deifinu");
    editor::create(&root, None)?;
    let table = "source/HMI tags/Main.hmi.yml";
    let mut project = Project::open(&root)?;
    for op in [
        json!({"op":"createScreen","name":"Main","width":800,"height":480}),
        json!({"op":"addItem","type":"HmiRectangle","name":"Target"}),
        json!({"op":"createTagTable","path":table}),
        json!({"op":"upsertInternalTags","path":table,"rows":[{"name":"Flags","dataType":"DInt"},{"name":"Other","dataType":"DInt"},{"name":"Measure","dataType":"Real"}]}),
    ] {
        project = save(&project, op)?;
    }
    let doc = Document::from_project(&project)?;
    let target = nodes(&doc.screens[0])[0];
    let mut range = start(target, "BackColor", "range");
    let choices = Choices::new(&doc, doc.screens.first(), "range");
    let measure = choices.tags.iter().find(|t| t.name == "Measure").unwrap();
    choose_tag(&mut range["binding"], "range", measure);
    assert_eq!(range["binding"]["inputType"], "LReal");
    range["binding"]["rows"] = json!([{"from":1.25,"to":5.5,"value":"#00aa00"}]);
    let project = save(&project, range)?;
    let mut bit = start(target, "Visible", "bit");
    choose_tag(&mut bit["binding"], "bit", &choices.tags[0]);
    bit["binding"]["bit"] = json!(32);
    let plan = batch::apply(&project, &json!({"screen":"Main","operations":[bit]}))?;
    assert!(!plan.success() && plan.changes.is_empty());
    bit["binding"]["bit"] = json!(31);
    let project = save(&project, bit)?;
    let doc = Document::from_project(&project)?;
    let screen = &doc.screens[0];
    let target = nodes(screen)[0];
    let converter = &dynamic(target, "Visible").unwrap()["ValueConverter"];
    let defs = &screen["root"]["properties"]["ValueConverters"];
    assert_eq!(
        defs[text(converter)]["Entries"]["Entry_1"]["ConditionPattern"],
        format!("b1{}", "X".repeat(31))
    );
    let range_key = &dynamic(target, "BackColor").unwrap()["ValueConverter"];
    assert_eq!(
        defs[text(range_key)]["Entries"]["Entry_0"]["Value AS Color"],
        "0xFF00AA00"
    );
    let mut op = start(target, "Visible", "retarget");
    op["tag"] = json!("Other");
    let project = save(&project, op)?;
    let doc = Document::from_project(&project)?;
    let updated = dynamic(nodes(&doc.screens[0])[0], "Visible").unwrap();
    assert_eq!(updated["Tag"], "Other");
    assert_eq!(&updated["ValueConverter"], converter);
    Ok(())
}
