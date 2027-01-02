use super::*;

const SOURCE: &str = "#Version: 2.0
#DirectExport

Screens:
  Pump:
    ObjectType: HmiScreen
    Height: 240
    Width: 400
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Center:
            ObjectType: HmiCircle
            CenterX: 30
            CenterY: 40
            Radius: 10
          Button:
            ObjectType: HmiButton
            Left: 50 # retain position comment
            Top: 10
            Width: 30
            Height: 60
      Layer_2:
        ObjectType: HmiLayerPart
";

fn request(mut files: Value, operations: Value) -> Value {
    if files.get("source").is_none() {
        files["source"] = json!(SOURCE);
    }
    files["batch"] = json!({"screen":"Pump","operations":operations});
    edit(&files).unwrap()
}
fn success(files: Value, ops: Value) -> Value {
    let v = request(files, ops);
    assert_eq!(v["diagnostics"], json!([]), "{v}");
    v
}
fn blocked(files: Value, ops: Value, code: &str) {
    let before = files
        .get("source")
        .and_then(Value::as_str)
        .unwrap_or(SOURCE);
    let v = request(files.clone(), ops);
    assert_eq!(v["diagnostics"][0]["code"], code, "{v}");
    assert_eq!(v["source"], before);
    for key in &FILES[1..] {
        assert_eq!(v.get(*key), files.get(*key));
    }
}
fn screen(v: &Value) -> Value {
    yaml::parse(text(&v["source"])).unwrap()["Screens"]["Pump"].clone()
}
fn items(v: &Value) -> Value {
    screen(v)["Layers"]["Layer_0"]["Items"].clone()
}

#[test]
fn scalar_batch_reindexes_flow_keys_after_inserting_a_missing_coordinate() {
    let source = SOURCE.replace(
        "          Center:",
        "          Box: { ObjectType: HmiRectangle, Visible: true, Width: 20, Height: 20 }\n          Center:",
    );
    let result = success(
        json!({"source":source}),
        json!([
            {"op":"moveItemBy","item":"Box","dx":5,"dy":0},
            {"op":"setTypedProperty","item":"Box","path":["Visible"],"value":false}
        ]),
    );
    assert_eq!(
        result["source"],
        source.replace(
            "Box: { ObjectType: HmiRectangle, Visible: true",
            "Box: { Left: 5, ObjectType: HmiRectangle, Visible: false"
        )
    );
}

#[test]
fn scalar_batch_diagnostics_distinguish_missing_locked_and_read_only_targets() {
    let result = request(
        json!({}),
        json!([
            {"op":"moveItem","item":"Button","left":40},
            {"op":"moveItem","item":"Missing","left":10}
        ]),
    );
    assert_eq!(result["source"], SOURCE);
    assert_eq!(
        result["diagnostics"],
        json!([{
            "code":"item_not_found","severity":"error","screen":"Pump","item":"Missing",
            "message":"No object with this name exists in the requested screen or layer."
        }])
    );
    let result = request(
        json!({"source":SOURCE.replace("HmiButton","HmiClock")}),
        json!([{"op":"moveItem","item":"Button","left":40}]),
    );
    assert_eq!(
        result["diagnostics"][0]["message"],
        "This object type is read-only in the editor."
    );
    let result = request(
        json!({}),
        json!([
            {"op":"setProperty","item":"Button","property":"ObjectType","value":"HmiCircle"}
        ]),
    );
    assert_eq!(
        result["diagnostics"][0]["message"],
        "This property identifies the object and cannot be changed here."
    );
}

#[test]
fn scalar_batch_skips_malformed_and_non_string_keys_without_weakening_structural_edits() {
    let source = SOURCE.replace(
        "          Center:",
        "          Broken: 7\n          Center:",
    );
    let movement = json!([{"op":"moveItem","item":"Button","left":40}]);
    success(json!({"source":source}), movement.clone());
    blocked(
        json!({"source":source}),
        json!([{"op":"moveItemBy","item":"Button","dx":-10,"dy":0}]),
        "invalid_item",
    );
    for (from, to, target) in [("Button:", "true:", "true"), ("Layer_0:", "123:", "Button")] {
        let source = SOURCE.replace(from, to);
        let operations = json!([{"op":"moveItem","item":target,"left":40}]);
        blocked(
            json!({"source":source}),
            operations.clone(),
            "item_not_found",
        );
        let quoted = SOURCE.replace(from, &format!("'{}':", to.trim_end_matches(':')));
        success(json!({"source":quoted}), operations);
    }
    let source = SOURCE.replace("Pump:", "123:");
    let result =
        edit(&json!({"source":source,"batch":{"screen":"123","operations":movement}})).unwrap();
    assert_eq!(result["diagnostics"][0]["code"], "screen_not_found");
    assert!(result["diagnostics"][0].get("item").is_none());
}

#[test]
fn scalar_batch_checks_exact_dynamic_properties_and_background_first() {
    let source = SOURCE.replace(
        "Left: 50",
        "Dynamics: { Track: { Property: .Left } }\n            Left: 50",
    );
    let operations = json!([{"op":"moveItem","item":"Button","left":40}]);
    success(json!({"source":source}), operations.clone());
    blocked(
        json!({"source":source.replace(".Left", "Left")}),
        operations,
        "dynamic_geometry",
    );
    let result = request(
        json!({}),
        json!([{"op":"setScreenProperties","width":0,"background":"invalid!"}]),
    );
    assert_eq!(
        result["diagnostics"][0]["code"],
        "invalid_screen_background"
    );
}

#[test]
fn scalar_batch_preflight_returns_the_bridge_request_location_and_no_partial_files() {
    let result = edit(
        &json!({"source":SOURCE,"textLibrary":"abc","fontLibrary":false,"batch":{"screen":"Pump"}}),
    )
    .unwrap();
    assert_eq!(
        result,
        json!({"source":SOURCE,"diagnostics":[{
            "severity":"error","code":"invalid_edit_request","message":"The optional font library must be a string."
        }]})
    );
    let result = edit(&json!({"source":SOURCE,"batch":{"screen":"Pump"}})).unwrap();
    assert!(result["diagnostics"][0].get("screen").is_none());
    let result = request(
        json!({}),
        json!([{"op":"setProperty","item":"Button","property":" ","value":1}]),
    );
    assert_eq!(
        result["diagnostics"],
        json!([{
            "severity":"error","code":"invalid_operation","message":"Operation 1 is invalid.",
            "screen":"Pump","item":"Button"
        }])
    );
}

#[test]
fn layer_order_copy_rename_and_delete_preserve_stacking() {
    let v = success(
        json!({}),
        json!([
            {"op":"createLayer","index":1},
            {"op":"setLayerVisibility","layer":"Layer_1","visible":false},
            {"op":"copyItem","item":"Button","name":"Other"},
            {"op":"orderItem","item":"Other","index":0},
            {"op":"renameItem","item":"Button","name":"Start"},
            {"op":"moveItemToLayer","item":"Start","toLayer":"Layer_1"},
            {"op":"deleteItem","item":"Center"}
        ]),
    );
    let layers = &screen(&v)["Layers"];
    assert_eq!(
        entries(layers).map(|(k, _)| k.as_str()).collect::<Vec<_>>(),
        ["Layer_0", "Layer_1", "Layer_2"]
    );
    assert_eq!(layers["Layer_1"]["Visible"], false);
    assert_eq!(
        layers["Layer_1"]["Items"]["Start"]["ObjectType"],
        "HmiButton"
    );
    assert_eq!(items(&v)["Other"]["Left"], 50);
    assert_eq!(entries(&items(&v)).count(), 1);
    let ordered = success(
        json!({}),
        json!([{"op":"orderItem","item":"Button","index":0}]),
    );
    assert_eq!(entries(&items(&ordered)).next().unwrap().0, "Button");
}

#[test]
fn grouping_requires_authored_points_without_changing_compiled_geometry() {
    let operations = json!([{"op":"groupItems","name":"Together","items":["Path","Button"]}]);
    for (kind, nested, flat, authored) in [
        (
            "HmiPolyline",
            "[[0, 0], [20, 20]]",
            "{ item: [0,0,20,20] }",
            "['0,0', '20,20']",
        ),
        (
            "HmiPolygon",
            "[[0, 0], [20, 20], [20, 0]]",
            "{ item: [0,0,20,20,20,0] }",
            "['0,0', '20,20', '20,0']",
        ),
    ] {
        let make_source = |points: &str| {
            SOURCE.replace(
                "Center:\n            ObjectType: HmiCircle\n            CenterX: 30\n            CenterY: 40\n            Radius: 10",
                &format!("Path:\n            ObjectType: {kind}\n            Points: {points}"),
            ).replace("HmiButton", "HmiRectangle")
        };
        for points in [nested, flat] {
            let source = make_source(points);
            let result = request(json!({"source":source}), operations.clone());
            assert_eq!(
                result["diagnostics"][0]["code"], "invalid_geometry",
                "{result}"
            );
            assert_eq!(
                result["diagnostics"][0]["message"],
                "Path has no usable geometry."
            );
            assert_eq!(result["source"], source);
            let path = &items(&result)["Path"];
            let (_, shape) = crate::projection::Transform::IDENTITY.place(path, kind);
            assert_eq!(shape.unwrap().width, 20.0);
        }
        let result = success(json!({"source":make_source(authored)}), operations.clone());
        assert_eq!(items(&result)["Together"]["Width"], 80);
    }
}

#[test]
fn grouping_uses_parent_coordinates_and_restores_child_positions() {
    let v = success(
        json!({}),
        json!([{"op":"groupItems","name":"Together","items":["Button","Center"]}]),
    );
    let group = &items(&v)["Together"];
    assert_eq!(group["Left"], 20);
    assert_eq!(group["Top"], 10);
    assert_eq!(group["Width"], 60);
    assert_eq!(group["Height"], 60);
    assert_eq!(group["Items"]["Center"]["CenterX"], 10);
    let v = success(
        v,
        json!([{"op":"moveItemBy","item":"Together","dx":3,"dy":7},{"op":"ungroupItem","item":"Together"}]),
    );
    assert_eq!(items(&v)["Center"]["CenterX"], 33);
    assert_eq!(items(&v)["Button"]["Top"], 17);
}

#[test]
fn layers_and_screen_properties_are_transactional_and_preserve_unedited_text() {
    let v = success(
        json!({}),
        json!([{"op":"setScreenProperties","background":"#1199bb","height":500},
        {"op":"setProperty","item":"Button","property":"Top","value":35}]),
    );
    assert_eq!(screen(&v)["BackColor"], "0xFF1199BB");
    assert!(text(&v["source"]).contains("Left: 50 # retain position comment"));
    blocked(
        json!({}),
        json!([{"op":"createLayer","index":3},{"op":"setScreenProperties","height":0}]),
        "invalid_screen_size",
    );
    blocked(
        json!({}),
        json!([{"op":"deleteItem","item":"Center"},{"op":"addItem","name":"BUTTON","type":"HmiRectangle"}]),
        "duplicate_item",
    );
    blocked(
        json!({}),
        json!([{"op":"addItem","name":"A/B","type":"HmiRectangle"}]),
        "invalid_tia_name",
    );
    blocked(
        json!({}),
        json!([{"op":"deleteItem","item":"Button"},{"op":"unsupported"}]),
        "invalid_operation",
    );
}

#[test]
fn creation_uses_measured_defaults_and_control_parts() {
    let v = success(
        json!({"projectLanguages":["pl-PL","en-US"]}),
        json!([
            {"op":"addItem","type":"HmiIOField","name":"Entry"},
            {"op":"addItem","type":"HmiSlider","name":"Level","set":{"ProcessValue":32}},
            {"op":"addItem","type":"HmiPolygon","name":"Triangle"},
            {"op":"addItem","type":"HmiCheckBoxGroup","name":"Check"},
            {"op":"setItemTexts","item":"Check","selectionItem":"SelectionItems_0","values":{"pl-PL":"Gotowe"}}
        ]),
    );
    let all = items(&v);
    assert_eq!(all["Entry"]["Width"], 160);
    assert_eq!(
        all["Entry"]["Thresholds"]["Normal_1"]["Color"],
        "0xFF249196"
    );
    assert_eq!(all["Level"]["ProcessValue"], "32");
    assert_eq!(all["Triangle"]["Points"], json!(["0,0", "96,0", "96,48"]));
    let lib = yaml::parse(text(&v["textLibrary"])).unwrap();
    assert_eq!(
        lib["TextLibraries"]["TextLibrary"]["Entries"]["Text_4"]["Text"],
        json!(["Gotowe", "Text 1"])
    );
}

#[test]
fn localization_copies_shared_entries_and_tracks_font_changes() {
    let first = success(
        json!({}),
        json!([
            {"op":"setItemTexts","item":"Button","languages":["pl-PL","en-US"],"defaultLanguage":"en-US","values":{"pl-PL":"Włącz","en-US":"Run"}},
            {"op":"setItemFonts","item":"Button","values":{"pl-PL":{"family":"Arial","size":20},"en-US":{"family":"Arial","size":16}}},
            {"op":"copyItem","item":"Button","name":"Other"},
            {"op":"setText","item":"Other","language":"en-US","text":"Stop"},
            {"op":"setItemFonts","item":"Button","values":{"pl-PL":{"italic":true}}}
        ]),
    );
    assert_eq!(first["localizedLanguages"], json!(["pl-PL", "en-US"]));
    let texts = yaml::parse(text(&first["textLibrary"])).unwrap();
    let entries = &texts["TextLibraries"]["TextLibrary"]["Entries"];
    assert_eq!(entries["Text_1"]["Text"], json!(["Włącz", "Run"]));
    assert_eq!(entries["Text_2"]["Text"], json!(["Włącz", "Stop"]));
    let fonts = yaml::parse(text(&first["fontLibrary"])).unwrap();
    assert_eq!(
        fonts["FontDescLibraries"]["FontLibrary"]["Entries"]["Font_2"]["FontDescription"],
        json!(["Arial;20;1;0;0;400", "Arial;16;0;0;0;400"])
    );
    let same = success(
        first.clone(),
        json!([{"op":"setItemFonts","item":"Button","values":{"pl-PL":{"italic":true}}}]),
    );
    assert_eq!(same["source"], first["source"]);
    assert_eq!(same["fontLibrary"], first["fontLibrary"]);
    blocked(
        first,
        json!([{"op":"setItemTexts","item":"Button","values":{"de-DE":"Los"}}]),
        "unknown_localized_language",
    );
}

#[test]
fn converters_retarget_without_mutating_previous_definitions() {
    let ops = json!([{"op":"setItemBinding","item":"Button","property":"Visible","binding":{"kind":"bit","tag":"Flags","bit":3,"off":false,"on":true,"fallback":false}},
        {"op":"setItemBinding","item":"Button","property":"BackColor","binding":{"kind":"range","tag":"Rate","inputType":"DInt","fallback":"#000000","rows":[{"from":1,"to":5,"value":"#ffffff"}]}}]);
    let first = success(json!({}), ops.clone());
    let converters = &screen(&first)["ValueConverters"];
    assert_eq!(
        converters["ValueConverter"]["Entries"]["Entry_1"]["ConditionPattern"],
        "b1XXX"
    );
    assert_eq!(
        converters["ValueConverter_1"]["Entries"]["Entry_0"]["Value AS Color"],
        "0xFFFFFFFF"
    );
    let same = success(first.clone(), ops);
    assert_eq!(first["source"], same["source"]);
    let second = success(
        first,
        json!([{"op":"bindTag","item":"Button","property":"Visible","tag":"Other"}]),
    );
    assert_eq!(
        items(&second)["Button"]["Dynamics"]["Visible"]["Tag"],
        "Other"
    );
    blocked(
        second,
        json!([{"op":"setItemBinding","item":"Button","property":"BackColor","binding":{"kind":"range","tag":"Rate","inputType":"DInt","fallback":"#000000","rows":[{"from":1,"to":3,"value":"#ffffff"},{"from":3,"to":5,"value":"#222222"}]}}]),
        "overlapping_binding_ranges",
    );
}

#[test]
fn faceplate_assignment_produces_a_host_verification_record() {
    let v = success(
        json!({}),
        json!([
            {"op":"addItem","name":"Motor","type":"HmiFaceplateContainer","set":{"ContainedType":"Motor_V_1_0","Width":150,"Height":60}},
            {"op":"setFaceplateInterface","item":"Motor","interfaceName":"Speed","assignment":{"kind":"simple","dataType":"Int","value":4,"tag":"Reading"}}
        ]),
    );
    assert_eq!(v["faceplateBindings"][0]["layer"], "Layer_0");
    assert_eq!(
        items(&v)["Motor"][".CustomProperties"][".Speed"]["Dynamics"]["Speed"]["Tag"],
        "Reading"
    );
    blocked(
        v,
        json!([{"op":"setFaceplateInterface","item":"Motor","interfaceName":"Speed","assignment":{"kind":"simple","dataType":"Bool","value":true}}]),
        "faceplate_interface_type_mismatch",
    );
}

#[test]
fn event_and_property_scripts_are_append_only_and_preserve_exact_reapplication() {
    let ops = json!([
        {"op":"setEvent","item":"Button","event":"Tapped","action":{"kind":"script","script":"Probe.start();","imports":[{"alias":"Probe","module":"Controls"}]}},
        {"op":"addItem","type":"HmiRectangle","name":"Light"},
        {"op":"setPropertyScript","item":"Light","property":"Visible","script":"return true;"}
    ]);
    let v = success(json!({"sourceStem":"Captured"}), ops.clone());
    assert!(text(&v["eventModule"]).contains("import * as Probe from \"Controls\";"));
    assert!(
        text(&v["eventModule"])
            .contains("export async function Deifinu_Tapped_1(item, x, y, modifiers, trigger)")
    );
    assert!(
        text(&v["triggerModule"])
            .contains("export function Deifinu_Visible_Trigger_1(item, triggerDataSet)")
    );
    assert_eq!(
        screen(&v)["ScriptModules"]["VirtualEventModule"]["ScriptFile"],
        "Captured.screen.VirtualEventModule.hmi.js"
    );
    let mut again = v.clone();
    again["sourceStem"] = json!("Captured");
    let same = success(again.clone(), json!([ops[0], ops[2]]));
    assert_eq!(v, same);
    blocked(
        again.clone(),
        json!([{"op":"setEvent","event":"KeyDown","item":"Button","action":{"kind":"existing","functionName":"Deifinu_Tapped_1"}}]),
        "incompatible_event_signature",
    );
    blocked(
        again.clone(),
        json!([{"op":"setPropertyScript","item":"Light","property":"Visible","script":"return 7; }\nexport function Extra() {"}]),
        "invalid_property_script",
    );
    let changed = success(
        again,
        json!([{"op":"setEvent","event":"Tapped","item":"Button","action":{"kind":"setTag","tag":"Running","value":true}}]),
    );
    assert!(text(&changed["eventModule"]).starts_with(text(&v["eventModule"])));
    assert!(
        text(&changed["eventModule"])
            .contains("HMIRuntime.Tags.SysFct.SetTagValue(\"Running\", true);")
    );
    let mut changed = changed;
    changed["sourceStem"] = json!("Captured");
    let removed = success(
        changed.clone(),
        json!([{"op":"setEvent","event":"Tapped","item":"Button","action":null}]),
    );
    assert_eq!(removed["eventModule"], changed["eventModule"]);
    assert!(items(&removed)["Button"].get("EventHandlers").is_none());
}

#[test]
fn structural_operations_check_both_modules_and_static_aliases() {
    let op = json!([{"op":"deleteItem","item":"Button"}]);
    for source in [
        "return Screen.Items('Button');",
        "return Screen.Items.Item('Button');",
        "return this.Items.Item('Button');",
        r#"return Screen.Items("Butt\u006fn");"#,
        "const name = 'Button'; return Screen?.Items(name);",
        "const alias=Screen; return alias['Items'](\u{60}Button\u{60});",
        "const { Items } = Screen; return Items('Button');",
    ] {
        let v = json!({"triggerModule":format!("export function Read() {{ {source} }}")});
        blocked(v.clone(), op.clone(), "item_reference_found");
        success(v, json!([{"op":"deleteItem","item":"Center"}]));
    }
    blocked(
        json!({"eventModule":"export function Read(x=Screen.Items('Button')) {var Screen;}"}),
        op.clone(),
        "item_reference_found",
    );
    blocked(
        json!({"eventModule":"export function Read(key) {return Screen.Items(key);}"}),
        op.clone(),
        "uncertain_item_reference",
    );
    success(
        json!({"eventModule":"function f(Screen) { Screen.Items('Button'); } // Screen.Items('Button')"}),
        op,
    );
}

#[test]
fn generated_handler_names_reserve_escaped_javascript_identifiers() {
    let mut before = success(
        json!({}),
        json!([
            {"op":"addItem","type":"HmiRectangle","name":"Indicator"},
            {"op":"setPropertyScript","item":"Indicator","property":"Visible","script":"return false;"}
        ]),
    );
    before["triggerModule"] = json!(format!(
        "{}const \\u0044eifinu_Visible_Trigger_2 = 1;\n",
        text(&before["triggerModule"])
    ));
    let next = success(
        before,
        json!([{"op":"setPropertyScript","item":"Indicator","property":"Visible","script":"return true;"}]),
    );
    assert_eq!(
        items(&next)["Indicator"]["Dynamics"]["Visible"]["Script"],
        "VirtualTriggerModule.Deifinu_Visible_Trigger_3"
    );
}

#[test]
fn pasting_distinguishes_typed_keys_from_quoted_screen_and_layer_names() {
    let paste = |screen: &str, layer: &str| {
        let source = SOURCE
            .replace("Pump:", &format!("{screen}:"))
            .replace("Layer_0:", &format!("{layer}:"));
        json!([{
            "op":"pasteItems", "layer":"Layer_0",
            "clipboard":{"screen":"123", "source":source,
                "items":[{"layer":"true","item":"Button"}]}
        }])
    };
    blocked(
        json!({}),
        paste("123", "'true'"),
        "invalid_clipboard_screen",
    );
    blocked(json!({}), paste("'123'", "true"), "item_not_found");
    let result = success(json!({}), paste("'123'", "'true'"));
    assert_eq!(items(&result)["Button_Copy"]["ObjectType"], "HmiButton");

    let visibility = json!([{"op":"setLayerVisibility","layer":"123","visible":false}]);
    blocked(
        json!({"source":SOURCE.replace("Layer_2:", "123:")}),
        visibility.clone(),
        "layer_not_found",
    );
    success(
        json!({"source":SOURCE.replace("Layer_2:", "'123':")}),
        visibility,
    );
}

#[test]
fn pasting_validates_the_clipboard_item_names_before_copying() {
    let paste = |name: &str| {
        let source = SOURCE.replace("Center:", &format!("{name}:"));
        json!([{
            "op":"pasteItems", "layer":"Layer_0",
            "clipboard":{"screen":"Pump", "source":source,
                "items":[{"layer":"Layer_0","item":"Button"}]}
        }])
    };
    blocked(json!({}), paste("false"), "invalid_item");
    blocked(json!({}), paste("123"), "invalid_item");
    for key in ["'false'", "\"123\"", "123abc"] {
        let result = success(json!({}), paste(key));
        assert_eq!(items(&result)["Button_Copy"]["ObjectType"], "HmiButton");
    }
}

#[test]
fn pasting_an_older_font_library_preserves_its_metadata() {
    let source = SOURCE.replace(
        "Width: 30",
        "Width: 30\n            Font: FontLibrary.CaptionFont",
    );
    let font = "#Version: 2.0
FontDescLibraries:
  FontLibrary:
    Languages: [en-US, pl-PL]
    DefaultLanguage: en-US
    Entries:
      CaptionFont:
        ObjectType: HmiFont
        FontDescription: [\"Arial;26;0;0;0;700\", \"Arial;24;0;0;0;700\"]
";
    let operation = json!([{"op":"pasteItems","layer":"Layer_0","clipboard":{"screen":"Pump","source":source,"fontLibrary":font,
        "items":[{"layer":"Layer_0","item":"Button"}]}}]);
    let v = success(json!({}), operation.clone());
    let lib = &yaml::parse(text(&v["fontLibrary"])).unwrap()["FontDescLibraries"]["FontLibrary"];
    assert!(lib.get("ObjectType").is_none() && lib.get("Type").is_none());
    assert_eq!(items(&v)["Button_Copy"]["Font"], "FontLibrary.Font_1");
    assert_eq!(
        lib["Entries"]["Font_1"]["FontDescription"][1],
        "Arial;24;0;0;0;700"
    );
    blocked(
        json!({"fontLibrary":font.replace("pl-PL","fr-FR")}),
        operation,
        "incompatible_clipboard_languages",
    );
}

#[test]
fn structured_assignments_keep_other_ports_and_refuse_mixed_binding_layouts() {
    let source = "#Version: 2.0
Screens:
  Pump:
    ObjectType: HmiScreen
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          A:
            ObjectType: HmiFaceplateContainer
            ContainedType: Drive_V_1_0
            .CustomProperties:
              ObjectType: HmiFaceplateInterfacePropertyCollection
              .Color:
                ObjectType: HmiFaceplateSimpleProperty
                Value: 0xFFAABBCC # retain captured color
                DataType: Color
              .Cell: {ObjectType: HmiFaceplateStructureTagProperty, Tag: Previous}
";
    let operation = json!([{"op":"setFaceplateInterface","item":"A","interfaceName":"Cell","assignment":{"kind":"structureTag","tag":"Next"}}]);
    let v = success(json!({"source":source}), operation.clone());
    assert_eq!(items(&v)["A"][".CustomProperties"][".Cell"]["Tag"], "Next");
    assert!(text(&v["source"]).contains("0xFFAABBCC # retain captured color"));
    assert_eq!(v["faceplateBindings"][0]["bindingKind"], "structureTag");
    for extra in [
        ", Dynamics: {}",
        ", Indirect: True",
        ", Value: 1",
        ", Tag AS String: Alternate",
    ] {
        blocked(
            json!({"source":source.replace("Tag: Previous}",&format!("Tag: Previous{extra}}}"))}),
            operation.clone(),
            "unsupported_faceplate_interface",
        );
    }
}
