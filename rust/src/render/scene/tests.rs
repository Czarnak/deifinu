use super::*;
use serde_json::json;
use std::path::Path;

fn simulation<'a>(document: &'a Document, tags: &'a BTreeMap<String, Value>) -> Simulation<'a> {
    Simulation {
        document,
        tags,
        language: "en-US",
        alternate: false,
        wireframe: false,
    }
}

fn child(id: &str, path: &str) -> Step {
    Step {
        item_id: id.into(),
        target_path: path.into(),
    }
}

fn screen(name: &str, w: usize, h: usize, items: Value) -> Value {
    json!({"name":name,"sourcePath":format!("Device/Screens/{name}.screen.hmi.yml"),
        "width":w,"height":h,"root":{"id":"root","visible":true,"properties":{"BackColor":"White"},"children":items}})
}

fn pixel(image: &Pixmap, x: usize, y: usize) -> &[u8] {
    &image.data()[4 * (y * image.width() as usize + x)..][..3]
}

#[test]
fn demo_places_each_handler_in_its_owning_screen_or_faceplate() {
    let doc = Document::open(Path::new("../examples/script-demo.deifinu")).unwrap();
    let scene = simulation(&doc, &doc.start)
        .scene(&doc.screens[0], &Overlays::default())
        .unwrap();
    assert!(scene.problems.is_empty(), "{:?}", scene.problems);
    assert_eq!(scene.screens.get(&vec![]), Some(&0));
    let host = scene.hit(110., 406.).unwrap();
    assert_eq!(host.address.id, "switch-display");
    assert_eq!(host.address.route[0].item_id, "controls-window");
    assert_eq!(host.local(110., 406.), (86., 40.));
    let root = scene.find(host.parent.as_ref().unwrap()).unwrap();
    assert_eq!(root.parent.as_ref().unwrap().id, "controls-window");
    assert_eq!(scene.hit(24.5, 4.5).unwrap().address.id, "toggle-left");
    for (x, id) in [(110., "toggle-left"), (330., "toggle-right")] {
        let button = scene.hit(x, 20.).unwrap();
        assert_eq!(button.kind, "HmiButton");
        assert_eq!(button.address.id, "1");
        assert_eq!(button.address.route[0].item_id, id);
        assert!(button.operable);
        assert_eq!(button.local(x, 20.), (86., 16.));
        assert_eq!(
            scene
                .find(button.parent.as_ref().unwrap())
                .unwrap()
                .parent
                .as_ref()
                .unwrap()
                .id,
            id
        );
    }
}

#[test]
fn clipped_rotated_windows_draw_their_own_overlays_and_receive_local_pointer_coordinates() {
    let main = screen(
        "Main",
        260,
        150,
        json!([
            {"id":"left","objectType":"HmiScreenWindow","properties":{"Left":10,"Top":10,"Width":100,"Height":100,"Screen":"Child","RotationAngle":90}},
            {"id":"right","objectType":"HmiScreenWindow","properties":{"Left":150,"Top":10,"Width":100,"Height":100,"Screen":"Child"}}
        ]),
    );
    let panel = screen(
        "Child",
        100,
        50,
        json!([
            {"id":"button","name":"Panel","objectType":"HmiRectangle","properties":{"Width":120,"Height":80,"BackColor":"Lime"}}
        ]),
    );
    let left = vec![child("left", text(&panel["sourcePath"]))];
    let mut edit = panel.clone();
    edit["root"]["children"][0]["properties"]["BackColor"] = json!("Red");
    let doc = Document {
        screens: vec![main, panel],
        ..Default::default()
    };
    let overlays = Overlays {
        screens: BTreeMap::from([(left.clone(), edit)]),
        ..Default::default()
    };
    let sim = simulation(&doc, &doc.start);
    let scene = sim.scene(&doc.screens[0], &overlays).unwrap();
    assert_eq!(scene.screens.len(), 3);
    let button = scene.hit(75., 20.).unwrap();
    assert_eq!(button.address.route, left);
    let (x, y) = button.local(75., 20.);
    assert!((x - 10.).abs() < 1e-8 && (y - 35.).abs() < 1e-8);
    assert_eq!(scene.hit(50., 30.).unwrap().address.id, "left");
    assert!(scene.hit(75., 118.).is_none());
    assert_eq!(
        scene.hit(166., 20.).unwrap().address.route[0].item_id,
        "right"
    );
    let image = sim.render_scene(&scene).unwrap();
    assert_eq!(pixel(&image, 75, 20), [255, 0, 0]);
    assert_eq!(pixel(&image, 166, 20), [0, 255, 0]);
    for (x, y) in [(50, 30), (75, 118), (166, 80)] {
        assert_eq!(pixel(&image, x, y), [255, 255, 255]);
    }
    assert_eq!(
        doc.screens[1]["root"]["children"][0]["properties"]["BackColor"],
        "Lime"
    );
}

#[test]
fn nested_authorization_and_group_dynamics_block_click_through() {
    let main = screen(
        "Main",
        200,
        110,
        json!([
            {"id":"behind","objectType":"HmiButton","properties":{"Width":200,"Height":110}},
            {"id":"parent","objectType":"HmiGroup","properties":{"Width":50,"Height":50,"Top":10,"Authorization":"Operate",
                "Dynamics":{"Left":{"ObjectType":"HmiTagDynamic","Tag":"X"}}},
                "children":[{"id":"window","objectType":"HmiScreenWindow","properties":{"Width":50,"Height":50,"Screen":"Child"}}]}
        ]),
    );
    let panel = screen(
        "Child",
        25,
        25,
        json!([
            {"id":"button","objectType":"HmiButton","properties":{"Left":5,"Top":5,"Width":15,"Height":15}}
        ]),
    );
    let doc = Document {
        screens: vec![main, panel],
        start: BTreeMap::from([("X".into(), json!(100))]),
        ..Default::default()
    };
    let scene = simulation(&doc, &doc.start)
        .scene(&doc.screens[0], &Overlays::default())
        .unwrap();
    assert_eq!(scene.screens.len(), 1);
    let blocked = scene.hit(125., 35.).unwrap();
    assert_eq!(blocked.address.id, "button");
    assert!(!blocked.operable);
    assert_eq!(blocked.bounds, [110., 20., 30., 30.]);
    assert_eq!(blocked.local(125., 35.), (12.5, 12.5));
    assert_eq!(scene.hit(25., 35.).unwrap().address.id, "behind");
}

#[test]
fn screen_resolution_rejects_cross_device_ambiguous_and_recursive_targets() {
    let screen_ref = |source: &str| json!({"sourcePath":source,"name":"Target"});
    let main = screen(
        "Main",
        100,
        100,
        json!([
            {"id":"cycle","objectType":"HmiScreenWindow","properties":{"Screen":"Main","Width":20,"Height":10}}
        ]),
    );
    let mut doc = Document {
        screens: vec![
            main,
            screen_ref("Device/Screens/Target.screen.hmi.yml"),
            screen_ref("Device/Screens/Sub/Target.screen.hmi.yml"),
            screen_ref("Other/Screens/Target.screen.hmi.yml"),
        ],
        ..Default::default()
    };
    assert_eq!(resolve_screen(&doc, 0, "Target"), Some(1));
    assert_eq!(
        resolve_screen(&doc, 0, "Device\\Screens\\Sub\\Target.screen.hmi.yml"),
        Some(2)
    );
    assert_eq!(
        resolve_screen(&doc, 0, "Other/Screens/Target.screen.hmi.yml"),
        None
    );
    doc.screens
        .push(screen_ref("Device/Screens/Target.screen.hmi.yml"));
    assert_eq!(resolve_screen(&doc, 0, "Target"), None);
    assert_eq!(
        resolve_screen(&doc, 0, "Device/Screens/Target.screen.hmi.yml"),
        None
    );
    let scene = simulation(&doc, &doc.start)
        .scene(&doc.screens[0], &Overlays::default())
        .unwrap();
    assert_eq!(scene.problems.len(), 1);
    assert!(!scene.hit(1., 1.).unwrap().operable);
    assert_eq!(scene.screens.len(), 1);
}

#[test]
fn compiled_children_use_verified_links_scoped_local_tags_and_named_interface_values() {
    const OUTER: &str = "faceplates/Panel/1.0/definition.json";
    const INNER: &str = "faceplates/Label/1.0/definition.json";
    let main = screen(
        "Main",
        100,
        100,
        json!([
            {"id":"panel","objectType":"HmiFaceplateContainer","faceplate":{"status":"resolved","path":OUTER},
              "properties":{"ContainedType":"Panel_V_1_0","Width":100,"Height":100,".CustomProperties":{".Caption":{"Value":"hello"}}}}
        ]),
    );
    let outer = json!({"compiledName":"Panel_V_1_0",
        "faceplate":{"elementId":0,"properties":{"Width":100,"Height":100},"parts":[{"type":"HmiDynamicPropertyPart","property":52,"elementId":9}]},
        "interface":[{"name":"Caption","dataType":"String"}],
        "screenItems":[{"type":"HmiFaceplateContainer","elementId":3,"properties":{"ContainedType":"Label_V_1_0","Width":100,"Height":50},
        "parts":[{"type":"HmiDynamicPropertyPart","property":52,"dynamics":{"Text":{"dynamicType":"PropertyLinkDynamic",
            "flags":1,"optionalName":{"name":"Text"},"propertyLinkDynamic":{"sourceScreenItemElemtId":9,
            "sourcePropertyId":"_NAMED_PROPERTY_","flags":1,"optionalName":{"name":"Caption"}}}}}]}]});
    let inner = json!({"type":"Label","version":"1.0","compiledName":"Label_V_1_0",
        "faceplate":{"elementId":0,"properties":{"Width":100,"Height":50}},
        "interface":[{"name":"Text","dataType":"String","defaultValue":"fallback"}],
        "localTags":[{"name":"Internal","objectId":7,"dataType":"Int","startValue":"1"}],
        "screenItems":[{"type":"HmiGroup","elementId":6,"properties":{"Left":5,"ContainedItems":{"item":[4]}}},
            {"type":"HmiTextBox","elementId":4,"properties":{"Name":"Label","Width":30,"Height":20},
            "dynamics":{"Text":{"dynamicType":"PropertyLinkDynamic","propertyLinkDynamic":{"optionalName":{"name":"Text"}}},
                "Left":{"dynamicType":"TagDynamic","tagDynamic":{"tag":{"idRef":{"systemId":4294967295u64,"objectId":7,"elementId":1}}}}}}]});
    let record = json!({"itemId":"3","containedType":"Label_V_1_0","type":"Label","version":"1.0","path":INNER,"contentHash":"a".repeat(64)});
    let mut doc = Document {
        screens: vec![main],
        definitions: BTreeMap::from([(OUTER.into(), outer), (INNER.into(), inner)]),
        manifest: json!({"contents":{"faceplates":[{"path":OUTER,"children":[record]},record]}}),
        start: BTreeMap::from([("Internal".into(), json!(29))]),
        ..Default::default()
    };
    let route = vec![child("panel", OUTER), child("3", INNER)];
    let address = Address {
        route: route.clone(),
        id: "4".into(),
    };
    let sim = simulation(&doc, &doc.start);
    let first = sim.scene(&doc.screens[0], &Overlays::default()).unwrap();
    let label = first.find(&address).unwrap();
    assert_eq!(label.properties["Text"], "hello");
    assert_eq!(label.bounds, [6., 0., 30., 20.]);
    let overlay = Overlays {
        locals: BTreeMap::from([(
            route.clone(),
            BTreeMap::from([("Internal".into(), json!(22))]),
        )]),
        properties: BTreeMap::from([(address.clone(), json!({"Text":"updated"}))]),
        ..Default::default()
    };
    let scene = sim.scene(&doc.screens[0], &overlay).unwrap();
    let label = scene.hit(30., 10.).unwrap();
    assert_eq!(label.address, address);
    assert_eq!(label.properties["Text"], "updated");
    assert_eq!(label.bounds, [27., 0., 30., 20.]);
    let values = plate_values(&doc, &doc.screens[0], &route, &doc.start, &overlay).unwrap();
    assert_eq!(values.properties["Text"], "hello");
    assert_eq!(values.tags["Internal"], 22);
    doc.manifest["contents"]["faceplates"][0]["children"][0]["contentHash"] = json!("b".repeat(64));
    let scene = simulation(&doc, &doc.start)
        .scene(&doc.screens[0], &overlay)
        .unwrap();
    assert!(scene.find(&address).is_none());
    assert!(!scene.hit(30., 10.).unwrap().operable);
}

#[test]
fn hit_testing_uses_painted_shapes_and_transformed_line_segments() {
    let root = screen(
        "Shape",
        120,
        120,
        json!([
            {"id":"back","objectType":"HmiRectangle","properties":{"Width":120,"Height":120}},
            {"id":"circle","objectType":"HmiCircle","properties":{"CenterX":30,"CenterY":30,"Radius":20}},
            {"id":"triangle","objectType":"HmiPolygon","properties":{"Left":60,"Top":10,"Points":{"item":[0,0,40,0,0,40]}}},
            {"id":"beam","objectType":"HmiLine","properties":{"Top":80,"Left":30,"X2":40,"LineWidth":4,"RotationAngle":90}}
        ]),
    );
    let doc = Document::default();
    let scene = simulation(&doc, &doc.start)
        .scene(&root, &Overlays::default())
        .unwrap();
    let hit = |x, y| scene.hit(x, y).unwrap().address.id.as_str();
    assert_eq!(hit(30., 30.), "circle");
    assert_eq!(hit(11., 11.), "back");
    assert_eq!(hit(70., 20.), "triangle");
    assert_eq!(hit(97., 47.), "back");
    assert_eq!(hit(51., 68.), "beam");
    assert_eq!(hit(33., 80.), "back");
}

#[test]
fn alias_defaults_never_fall_back_to_a_private_or_unrelated_device_value() {
    let def = json!({"faceplate":{"elementId":0},
        "interface":[{"name":"Run","localTagName":"Alias","defaultValue":{"tag":"DeviceFlag"}}],
        "localTags":[{"name":"Alias","dataType":"Bool","startValue":"1"},{"name":"Private","dataType":"ULInt","startValue":"18446744073709551615"}]
    });
    let upstream = BTreeMap::from([
        ("Alias".into(), json!(true)),
        ("DeviceFlag".into(), json!(false)),
        ("Other".into(), json!(true)),
    ]);
    let values = plate::scope(&def, &Value::Null, &upstream, None, None, true).unwrap();
    assert_eq!(values.properties["Run"], false);
    assert_eq!(values.tags["Alias"], false);
    assert_eq!(values.tags["Private"], "18446744073709551615");
    let explicit = json!({"properties":{"CustomProperties":{"Run":{"Tag":"Other"}}}});
    let values = plate::scope(&def, &explicit, &upstream, None, None, true).unwrap();
    assert_eq!(values.properties["Run"], true);
    assert_eq!(values.tags["Alias"], true);
    let absent = plate::scope(&def, &explicit, &BTreeMap::default(), None, None, true).unwrap();
    assert!(!absent.properties.contains_key("Run"));
    assert!(!absent.tags.contains_key("Alias"));
}

#[test]
fn protected_compiled_groups_and_cycles_are_not_script_targets() {
    let def = json!({"faceplate":{"elementId":0},"screenItems":[
        {"type":"HmiGroup","elementId":1,"properties":{"ContainedItems":{"item":[2]}},"parts":[{"properties":{"Authorization":"Operate"}}]},
        {"type":"HmiButton","elementId":2,"properties":{"Name":"Protected"}},
        {"type":"HmiButton","elementId":3,"properties":{"Name":"Public"}},
        {"type":"HmiGroup","elementId":4,"properties":{"ContainedItems":{"item":[5]}}},
        {"type":"HmiGroup","elementId":5,"properties":{"ContainedItems":{"item":[4]}}}
    ]});
    assert_eq!(
        blocked_plate_items(&def),
        BTreeSet::from(["1".into(), "2".into(), "4".into(), "5".into()])
    );
    assert!(plate_restricted(&def, &def["screenItems"][1]));
    assert!(!plate_restricted(&def, &def["screenItems"][2]));
}

#[test]
fn empty_screen_windows_are_available_for_later_navigation() {
    let root = screen(
        "Main",
        100,
        100,
        json!([
            {"id":"blank","objectType":"HmiScreenWindow","properties":{"Screen":"","Width":100,"Height":50}},
            {"id":"blocked","objectType":"HmiScreenWindow","properties":{"Top":50,"Width":100,"Height":50,"Authorization":"Operate"}}
        ]),
    );
    let doc = Document {
        screens: vec![root],
        ..Default::default()
    };
    let scene = simulation(&doc, &doc.start)
        .scene(&doc.screens[0], &Overlays::default())
        .unwrap();
    assert!(scene.problems.is_empty());
    assert_eq!(scene.screens.len(), 1);
    assert!(scene.hit(10., 10.).unwrap().operable);
    assert!(!scene.hit(10., 60.).unwrap().operable);
}
