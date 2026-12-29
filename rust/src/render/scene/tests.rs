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
    assert_eq!(
        scene.edit_hit(110., 406.).unwrap().address.id,
        "controls-window"
    );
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
        assert_eq!(scene.edit_hit(x, 20.).unwrap().address.id, id);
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
    assert_eq!(scene.edit_hit(30., 10.).unwrap().address.id, "panel");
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
    let values = plate::scope(&def, &Value::Null, &upstream, None, None, None).unwrap();
    assert_eq!(values.properties["Run"], false);
    assert_eq!(values.tags["Alias"], false);
    assert_eq!(values.tags["Private"], "18446744073709551615");
    let explicit = json!({"properties":{"CustomProperties":{"Run":{"Tag":"Other"}}}});
    let values = plate::scope(&def, &explicit, &upstream, None, None, None).unwrap();
    assert_eq!(values.properties["Run"], true);
    assert_eq!(values.tags["Alias"], true);
    let absent = plate::scope(&def, &explicit, &BTreeMap::default(), None, None, None).unwrap();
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

#[test]
fn slider_uses_native_thumb_coordinates_even_through_a_rotated_scaled_window() {
    let host = screen(
        "Host",
        480,
        480,
        json!([
            {"id":"child","objectType":"HmiScreenWindow","properties":{"Left":40,"Top":40,"Width":400,"Height":400,"Screen":"Child","RotationAngle":90}}
        ]),
    );
    let panel = screen(
        "Child",
        200,
        200,
        json!([
            {"id":"horizontal","objectType":"HmiSlider","properties":{"Width":200,"Height":80,"ProcessValue":5,"ValuePosition":"RightOrBottom",
                "StraightScale":{"BeginValue":10,"EndValue":0,"Orientation":"Horizontal"}}},
            {"id":"vertical","objectType":"HmiSlider","properties":{"Width":80,"Top":90,"Height":100,"ProcessValue":0.5,
                "StraightScale":{"BeginValue":0.1,"EndValue":0.9,"DivisionCount":4}}},
            {"id":"disabled","objectType":"HmiSlider","properties":{"Width":80,"Left":100,"Top":90,"Height":100,"Enabled":false}}
        ]),
    );
    let doc = Document {
        screens: vec![host, panel],
        ..Default::default()
    };
    let scene = simulation(&doc, &doc.start)
        .scene(&doc.screens[0], &Overlays::default())
        .unwrap();
    let slider = |id: &str| scene.items.iter().find(|h| h.address.id == id).unwrap();
    let h = slider("horizontal");
    assert_eq!(h.native_size(), Some((200., 80.)));
    // The local horizontal center is 99. Grab four pixels to the right.
    let [a, b, _, d] = h.corners().unwrap();
    let root = |u: f64, v: f64| {
        (
            a.0 + (b.0 - a.0) * u / 200. + (d.0 - a.0) * v / 80.,
            a.1 + (b.1 - a.1) * u / 200. + (d.1 - a.1) * v / 80.,
        )
    };
    let (x, y) = root(103., 50.4);
    let offset = controls::slider_grab(h, x, y).unwrap();
    assert!((offset - 4.).abs() < 1e-8);
    assert_eq!(controls::slider_drag(h, x, y, offset), Some(5.));
    let (x, y) = root(-100., 50.4);
    assert_eq!(controls::slider_grab(h, x, y), None);
    assert_eq!(controls::slider_drag(h, x, y, offset), Some(10.));
    let (x, y) = root(220., 50.4);
    assert_eq!(controls::slider_drag(h, x, y, offset), Some(0.));
    assert_eq!(controls::slider_key(h, "ArrowRight"), Some(6.));
    assert_eq!(controls::slider_key(h, "Home"), Some(0.));
    assert_eq!(controls::slider_key(h, "End"), Some(10.));
    let v = slider("vertical");
    assert_eq!(controls::slider_key(v, "Up"), Some(0.7));
    assert_eq!(controls::slider_key(v, "Down"), Some(0.3));
    let [a, _, _, d] = v.corners().unwrap();
    let target = |ratio: f64| a.0 + (d.0 - a.0) * ratio;
    assert_eq!(
        controls::slider_drag(v, target(0.15), a.1 + 32., 0.),
        Some(0.9)
    );
    assert_eq!(
        controls::slider_drag(v, target(0.84), a.1 + 32., 0.),
        Some(0.1)
    );
    assert_eq!(controls::slider_key(slider("disabled"), "End"), None);
}

#[test]
fn checkboxes_share_render_order_with_hit_testing_and_keep_locale_after_overrides() {
    let main = screen(
        "Main",
        200,
        160,
        json!([
            {"id":"choices","objectType":"HmiCheckBoxGroup","properties":{"Left":10,"Top":5,"Width":160,"Height":90,
                "SelectionItemHeight":30,"SelectionItems":{
                    "b":{"ObjectType":"HmiSelectionItemPart","IsSelected":true,"Text":"TextLibrary.Label"},
                    "ignored":{"ObjectType":"Invalid"},
                    "a":{"ObjectType":"HmiSelectionItemPart","Text":{"en-US":"Second","pl-PL":"Drugi"}}
                }}}
        ]),
    );
    let mut doc = Document::default();
    doc.libraries.insert("source/Device/Screens/Main.screen.TextLibrary.hmi.yml".into(),json!({
        "TextLibraries":{"TextLibrary":{"Languages":["en-US","pl-PL"],"Entries":{"Label":{"Text":["First","Pierwszy"]}}}}
    }));
    let mut sim = simulation(&doc, &doc.start);
    let mut overlays = Overlays::default();
    let scene = sim.scene(&main, &overlays).unwrap();
    let hit = scene.hit(35., 34.).unwrap();
    assert_eq!(controls::checkbox_keys(hit), ["b", "a"]);
    assert_eq!(controls::checkbox_at(hit, 35., 34.).as_deref(), Some("b"));
    assert_eq!(controls::checkbox_at(hit, 35., 36.).as_deref(), Some("a"));
    assert_eq!(controls::checkbox_at(hit, 35., 80.), None);
    assert_eq!(controls::checkbox_on(hit, "b"), Some(true));
    assert_eq!(controls::checkbox_on(hit, "a"), Some(false));
    assert_eq!(hit.properties["SelectionItems"]["b"]["Text"], "First");
    let before = sim.render_scene(&scene).unwrap();
    overlays.properties.insert(
        hit.address.clone(),
        json!({"SelectionItems":{"a":{"IsSelected":true,"Text":"Stale"}}}),
    );
    sim.language = "pl";
    let next = sim.scene(&main, &overlays).unwrap();
    let changed = next.find(&hit.address).unwrap();
    assert_eq!(controls::checkbox_on(changed, "a"), Some(true));
    assert_eq!(controls::checkbox_on(changed, "b"), Some(true));
    assert_eq!(
        changed.properties["SelectionItems"]["b"]["Text"],
        "Pierwszy"
    );
    assert_eq!(changed.properties["SelectionItems"]["a"]["Text"], "Drugi");
    let after = sim.render_scene(&next).unwrap();
    assert_ne!(pixel(&before, 24, 55), pixel(&after, 24, 55));
}

#[test]
fn toggle_uses_bound_alternate_graphic_and_caption_without_covering_thumb() {
    let main = screen(
        "Main",
        160,
        40,
        json!([
            {"id":"toggle","objectType":"HmiToggleSwitch","properties":{"Width":160,"Height":40,
                "Text":{"en-US":"Idle"},"AlternateText":{"en-US":"Running"},
                "Graphic":"GraphicCollection.Idle","AlternateGraphic":"GraphicCollection.Running",
                "Dynamics":{"IsAlternateState":{"ObjectType":"HmiTagDynamic","Tag":"Run"}}}}
        ]),
    );
    let mut doc = Document::default();
    for (name, color) in [("Idle", "red"), ("Running", "lime")] {
        let path = format!("graphics/{name}.svg");
        doc.graphics.insert(name.into(), path.clone());
        doc.files.insert(path,format!("<svg xmlns='http://www.w3.org/2000/svg' width='120' height='40'><rect width='120' height='40' fill='{color}'/></svg>").into_bytes());
    }
    for (active, x, expected) in [(false, 5, [255, 0, 0]), (true, 150, [0, 255, 0])] {
        let tags = BTreeMap::from([("Run".into(), json!(active))]);
        let sim = simulation(&doc, &tags);
        let scene = sim.scene(&main, &Overlays::default()).unwrap();
        let p = &scene.hit(70., 22.).unwrap().properties;
        assert_eq!(controls::toggle_on(p), active);
        assert_eq!(p["AlternateText"], "Running");
        assert_eq!(p["Dynamics"]["IsAlternateState"]["Tag"], "Run");
        let image = sim.render_scene(&scene).unwrap();
        assert_eq!(pixel(&image, x, 20), expected);
        assert_eq!(
            pixel(&image, if active { 10 } else { 130 }, 20),
            [172, 173, 180]
        );
    }
}

#[test]
fn static_clock_uses_capture_time_and_explicit_frames_advance_the_second_hand() {
    let main = screen(
        "Main",
        320,
        320,
        json!([
            {"id":"clock","objectType":"HmiClock","properties":{"Width":320,"Height":320,"ShowDate":true,"ShowSeconds":true}}
        ]),
    );
    let doc = Document {
        manifest: json!({"createdAt":"2026-03-04T10:28:00+02:00"}),
        ..Default::default()
    };
    let sim = simulation(&doc, &doc.start);
    let scene = sim.scene(&main, &Overlays::default()).unwrap();
    let time = chrono::NaiveDate::from_ymd_opt(2026, 3, 4)
        .unwrap()
        .and_hms_opt(10, 28, 0)
        .unwrap();
    let start = sim.render_scene_at(&scene, time).unwrap();
    assert!(sim.render_scene(&scene).unwrap().data() == start.data());
    let after = sim
        .render_scene_at(&scene, time + chrono::Duration::seconds(15))
        .unwrap();
    assert_ne!(pixel(&start, 159, 70), pixel(&after, 159, 70));
    assert_ne!(pixel(&start, 250, 159), pixel(&after, 250, 159));
}

#[test]
fn io_rendering_preserves_numeric_looking_text_and_localizes_units() {
    let mut main = screen(
        "Main",
        200,
        50,
        json!([
            {"id":"field","objectType":"HmiIOField","properties":{"Width":200,"Height":50,"OutputFormat":"{I}",
                "Dynamics":{"Source":{"ObjectType":"HmiTagDynamic","Property":".ProcessValue","Tag":"Serial"}},
                "IOFieldType":"Output","Unit AS String":{"de-DE":"Stück","en-US":"pcs"}}}
        ]),
    );
    let mut doc = Document::default();
    doc.libraries.insert(
        "source/Device/HMI tags/Test.hmi.yml".into(),
        json!({"TagTables":{"Table":{"SimpleTags":{"Serial":{"DataType":"WString"}}}}}),
    );
    let tags = BTreeMap::from([("Serial".into(), json!("00042"))]);
    let mut sim = simulation(&doc, &tags);
    sim.language = "de-DE";
    let scene = sim.scene(&main, &Overlays::default()).unwrap();
    let field = scene.hit(4., 4.).unwrap();
    assert_eq!(field.field_type.as_deref(), Some("WString"));
    assert_eq!(field.properties["Unit AS String"], "Stück");
    let formatted = sim.render_scene(&scene).unwrap();
    let literal = &mut main["root"]["children"][0];
    literal["objectType"] = json!("HmiTextItem");
    literal["properties"]["Text"] = json!("00042 Stück");
    literal["properties"]["BackColor"] = json!("White");
    literal["properties"]["BorderColor"] = json!("0xFF64646A");
    literal["properties"]["BorderWidth"] = json!(1);
    assert!(formatted.data() == sim.render(&main).unwrap().data());
}

#[test]
fn opacity_composites_whole_groups_and_each_embedded_window_before_siblings() {
    let host = screen(
        "Host",
        130,
        50,
        json!([
            {"id":"group","objectType":"HmiGroup","properties":{"Width":100,"Height":50,
                "Dynamics":{"Opacity":{"ObjectType":"HmiTagDynamic","Tag":"Fade"}}},
              "children":[
                {"id":"r1","objectType":"HmiRectangle","properties":{"Width":30,"Height":50,"BackColor":"Red"}},
                {"id":"r2","objectType":"HmiRectangle","properties":{"Left":10,"Width":30,"Height":50,"BackColor":"Red"}},
                {"id":"w1","objectType":"HmiScreenWindow","properties":{"Left":40,"Width":30,"Height":50,"Screen":"Child","Opacity":0.5}},
                {"id":"w2","objectType":"HmiScreenWindow","properties":{"Left":70,"Width":30,"Height":50,"Screen":"Child"}}
              ]},
            {"id":"sibling","objectType":"HmiRectangle","properties":{"Left":100,"Width":30,"Height":50,"BackColor":"Blue"}}
        ]),
    );
    let child = screen(
        "Child",
        30,
        50,
        json!([
            {"id":"b","objectType":"HmiRectangle","properties":{"Width":30,"Height":50,"BackColor":"Blue"}}
        ]),
    );
    let doc = Document {
        screens: vec![host, child],
        start: BTreeMap::from([("Fade".into(), json!(0.5))]),
        ..Default::default()
    };
    let sim = simulation(&doc, &doc.start);
    let image = sim.render(&doc.screens[0]).unwrap();
    assert!(matches!(pixel(&image, 5, 25), [255, 127 | 128, 127 | 128]));
    assert_eq!(pixel(&image, 5, 25), pixel(&image, 20, 25));
    assert!(matches!(pixel(&image, 55, 25), [191 | 192, 191 | 192, 255]));
    assert!(matches!(pixel(&image, 85, 25), [127 | 128, 127 | 128, 255]));
    assert_eq!(pixel(&image, 115, 25), [0, 0, 255]);
    let tags = BTreeMap::from([("Fade".into(), json!(0))]);
    let hidden = simulation(&doc, &tags).render(&doc.screens[0]).unwrap();
    assert_eq!(pixel(&hidden, 55, 25), [255; 3]);
    assert_eq!(pixel(&hidden, 115, 25), [0, 0, 255]);
}

#[test]
fn faceplate_list_remappings_are_exact_and_scoped_to_the_definition_for_display_and_scripts() {
    let path = "plates/a/definition.json";
    let other = "plates/b/definition.json";
    let host = screen(
        "Host",
        200,
        100,
        json!([
            {"id":"a","objectType":"HmiFaceplateContainer","properties":{"Width":100,"Height":100},
             "faceplate":{"status":"resolved","path":path}},
            {"id":"b","objectType":"HmiFaceplateContainer","properties":{"Left":100,"Width":100,"Height":100},
             "faceplate":{"status":"resolved","path":other}}
        ]),
    );
    let def = json!({"faceplate":{"properties":{"Width":100,"Height":100}},
    "localTags":[{"name":"Level","dataType":"Int","startValue":1}],
    "screenItems":[
        {"type":"HmiSymbolicIOField","elementId":1,
         "properties":{"ResourceList":{"objectId":9,"elementId":4},"Width":100,"Height":25,"ProcessValue":1}},
        {"type":"HmiButton","elementId":2,"properties":{"Top":25,"Width":100,"Height":25},
         "dynamics":{
            "Text":{"dynamicType":"ResourceListDynamic","resourceListDynamic":{"resourceList":"4","tag":{"name":"Level"}}},
            "AlternateGraphic":{"dynamicType":"HmiResourceListDynamic","resourceListDynamic":{"resourceList":"4","tag":{"name":"Level"}}}
         }},
        {"type":"HmiSymbolicIOField","elementId":3,"properties":{"Top":50,"Width":100,"Height":25,
            "ResourceList":4,"ProcessValue":1,"Text":"Fallback"}}
    ]});
    let doc=Document{
        definitions:BTreeMap::from([(path.into(),def.clone()),(other.into(),def)]),
        manifest:json!({"contents":{"faceplates":[
            {"path":path,"listRemappings":[
                {"kind":"text","source":{"objectId":9,"elementId":4},"target":{"name":"Mapped"}},
                {"kind":"text","source":{"name":"4"},"target":{"objectId":2,"elementId":8}},
                {"kind":"graphic","source":{"name":"4"},"target":{"elementId":8}}
            ]},
            {"path":other}
        ]}}),
        lists:json!({
            "textLists":{
                "Original":{"id":4,"objectId":9,"mode":"value","entries":[{"value":1,"text":{"en-US":"Original"}}]},
                "Mapped":{"id":8,"objectId":2,"mode":"value","entries":[{"value":1,"text":{"en-US":"Remapped","de-DE":"Ziel"}}]}
            },
            "graphicLists":{"Images":{"id":8,"mode":"value","entries":[{"value":1,"graphic":"Valve"}]}}
        }).into(),
        ..Default::default()
    };
    let mut sim = simulation(&doc, &doc.start);
    sim.language = "de-DE";
    let overlays = Overlays::default();
    let scene = sim.scene(&host, &overlays).unwrap();
    let symbolic = scene.hit(5., 5.).unwrap();
    assert_eq!(symbolic.properties["Text"], "Ziel");
    let button = scene.hit(5., 35.).unwrap();
    assert_eq!(button.properties["Text"], "Ziel");
    assert_eq!(
        button.properties["AlternateGraphic"],
        "GraphicCollection.Valve"
    );
    assert_eq!(scene.hit(5., 55.).unwrap().properties["Text"], "Original");
    assert_eq!(scene.hit(105., 5.).unwrap().properties["Text"], "Original");
    let values = plate_values(&doc, &host, &symbolic.address.route, &doc.start, &overlays).unwrap();
    let def = &doc.definitions[path];
    assert_eq!(
        sim.plate_properties(def, &def["screenItems"][0], &values)["Text"],
        "Ziel"
    );
    assert_eq!(
        def["screenItems"][0]["properties"]["ResourceList"]["elementId"],
        4
    );
}

#[test]
fn structured_io_types_and_localized_aliases_use_the_host_device() {
    let host = screen(
        "Host",
        200,
        80,
        json!([
            {"id":"field","objectType":"HmiIOField","properties":{"Width":200,"Height":40,
              "OutputFormat":"{I}", "UnitText":{"text":{"fr-CA":"pièces","en-US":"items"}},
              "Dynamics":{
                "ProcessValue":{"ObjectType":"HmiTagDynamic","Tag":"Batch.Serial"},
                "Enabled":{"ObjectType":"HmiExpressionDynamic","Expression":"'Batch.Serial' != 42 AND '@CurrentLanguage' == 3084"}
              }}},
            {"id":"caption","objectType":"HmiTextItem","properties":{"Width":200,"Top":40,"Height":40,
              "Text":{"text":{"en-US":"Ready","fr-FR":"Prêt","fr-CA":"Terminé"}},
              "Font":{"Description":{"text":{"fr-CA":"Arial;14;0;0;0;700"}},"Italic":true}}}
        ]),
    );
    let mut doc = Document::default();
    for (device, kind) in [("Other", "Int"), ("Device", "WString")] {
        doc.libraries.insert(
            format!("source/{device}/HMI tags/Production.hmi.yml"),
            json!({
                "TagTables":{"Signals":{"StructureTags":{"Batch":{"StructureType":"State",
                  ".Serial":{"DataType":kind,"InitialValue":"00042"}}}}}
            }),
        );
    }
    let tags = BTreeMap::from([("Batch.Serial".into(), json!("00042"))]);
    let mut sim = simulation(&doc, &tags);
    sim.language = "fr-CA";
    let scene = sim.scene(&host, &Overlays::default()).unwrap();
    let io = scene.hit(10., 10.).unwrap();
    assert_eq!(io.field_type.as_deref(), Some("WString"));
    assert_eq!(io.properties["UnitText"], "pièces");
    assert_eq!(io.properties["Enabled"], true);
    let caption = &scene.hit(10., 60.).unwrap().properties;
    assert_eq!(caption["Text"], "Terminé");
    assert_eq!(caption["Font"], "Arial;14;0;0;0;700");
    assert_eq!(caption["Font.Italic"], true);
    let mut explicit = host.clone();
    explicit["root"]["children"][0]["properties"]["Unit"] = "pièces".into();
    assert!(sim.render_scene(&scene).unwrap().data() == sim.render(&explicit).unwrap().data());
}

#[test]
fn compositing_budget_rejects_oversized_isolated_groups_before_rasterizing() {
    let host = screen(
        "Host",
        64,
        64,
        json!([
            {"id":"group","objectType":"HmiGroup","properties":{"Opacity":0.5},
                "children":[{"id":"child","objectType":"HmiRectangle","properties":{"Width":100000,"Height":100000}}]}
        ]),
    );
    let doc = Document::default();
    let result = simulation(&doc, &doc.start).render(&host);
    assert!(
        result
            .err()
            .is_some_and(|e| e.to_string().contains("compositing limit"))
    );
}

#[test]
fn compiled_part_budget_is_shared_by_the_whole_item() {
    let child = json!({"parts":vec![json!({});32_767]});
    let mut node = json!({"parts":[child,child]});
    assert!(!restricted(&node));
    node["parts"][1]["parts"]
        .as_array_mut()
        .unwrap()
        .push(json!({}));
    assert!(restricted(&node));
}

mod feedback;
mod fidelity;
mod visibility;
