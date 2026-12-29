use super::*;
use std::time::Duration;

#[test]
fn nested_window_and_faceplate_flash_on_one_clock_at_three_rates() {
    let path = "plates/indicator/definition.json";
    let host = screen(
        "Host",
        120,
        40,
        json!([
            {"id":"window","objectType":"HmiScreenWindow","properties":{"Width":120,"Height":40,"Screen":"Child"}}
        ]),
    );
    let child = screen(
        "Child",
        120,
        40,
        json!([
            {"id":"signal","objectType":"HmiRectangle","properties":{"Width":40,"Height":40,"Dynamics":{
                "BackColor":{"ObjectType":"HmiFlashingDynamic","Value AS Color":"Red","AlternateValue AS Color":"Blue",
                    "FlashingRate":"Medium","FlashingCondition":"Always"}}}},
            {"id":"plate","objectType":"HmiFaceplateContainer","faceplate":{"status":"resolved","path":path},
                "properties":{"Left":40,"Width":80,"Height":40}}
        ]),
    );
    let def = json!({"faceplate":{"properties":{"Width":80,"Height":40}},
    "localTags":[{"name":"Level","dataType":"Int","startValue":4}],
    "screenItems":[
        {"type":"HmiRectangle","elementId":1,"properties":{"Width":40,"Height":40},
            "dynamics":{"BackColor":{"dynamicType":"FlashingDynamic",
                "flashingDynamic":{"rate":"sLoW","value":"Red","alternateValue":"Blue"}}}},
        {"type":"HmiRectangle","elementId":2,"properties":{"Left":40,"Width":40,"Height":40},
            "dynamics":{"BackColor":{"dynamicType":"TagDynamic","tagDynamic":{"tag":{"name":"Level"}},
                "valueConverter":{"mappingTable":{"conditionType":"Range","mappingEntry":{
                    "from":4,"to":5,"value":"Red","alternateValue":"Blue","flashing":true,"rate":"FAST"
                }}}}}}
    ]});
    let doc = Document {
        screens: vec![host, child],
        definitions: BTreeMap::from([(path.into(), def)]),
        ..Default::default()
    };
    let sim = simulation(&doc, &doc.start);
    let at = |ms| {
        sim.scene_at(
            &doc.screens[0],
            &Overlays::default(),
            None,
            FlashPhases::at(Duration::from_millis(ms)),
        )
        .unwrap()
    };
    let first = at(0);
    assert_eq!(
        first.next_flash(Duration::from_millis(450)),
        Some(Duration::from_millis(50))
    );
    for (ms, alternate) in [
        (499, [false, false, false]),
        (500, [false, false, true]),
        (1000, [true, false, false]),
        (2000, [false, true, false]),
        (3500, [true, true, true]),
        (4000, [false, false, false]),
    ] {
        let scene = at(ms);
        let image = sim.render_scene(&scene).unwrap();
        for (x, on) in [20, 60, 100].into_iter().zip(alternate) {
            assert_eq!(
                pixel(&image, x, 20),
                if on { [0, 0, 255] } else { [255, 0, 0] },
                "{x} at {ms} ms"
            );
        }
    }
    // Static exports have no running timer, even if a direct binding
    // occurs only inside the embedded definition.
    assert!(
        sim.scene(&doc.screens[0], &Overlays::default())
            .unwrap()
            .next_flash(Duration::ZERO)
            .is_none()
    );
}

#[test]
fn inactive_and_invalid_flash_patterns_do_not_schedule_repaints() {
    let main = screen(
        "Host",
        100,
        40,
        json!([
            {"id":"item","objectType":"HmiButton","properties":{"Width":100,"Height":40,"Text":"Fallback","Dynamics":{
                "Text":{"ObjectType":"HmiFlashingDynamic","FlashingRate":"Unknown","Value":"x","AlternateValue":"y"},
                "Top":{"ObjectType":"HmiFlashingDynamic","FlashingRate":"Fast","Value":0},
                "Left":{"ObjectType":"HmiFlashingDynamic","FlashingCondition":"Limit","FlashingRate":"Fast","Value":1,"AlternateValue":2},
                "BackColor":{"ObjectType":"HmiTagDynamic","Tag":"Rate","ValueConverter":{
                    "ConditionType":"Range","Entries":[
                        {"From":0,"To":1,"Value":"Red"},
                        {"From":1,"To":2,"Value":"Green","AlternateValue":"Blue","Flashing AS Bool":"True","Rate":"Slow"}
                    ]}}
            }}}
        ]),
    );
    let doc = Document::default();
    let at = |value| {
        simulation(&doc, &BTreeMap::from([("Rate".into(), json!(value))]))
            .scene_at(
                &main,
                &Overlays::default(),
                None,
                FlashPhases::at(Duration::from_millis(2500)),
            )
            .unwrap()
    };
    let idle = at(1);
    let p = &idle.hit(30., 10.).unwrap().properties;
    assert_eq!(p["Text"], "Fallback");
    assert_eq!(p["BackColor"], "Red");
    assert!(p["Top"].is_null() && p["Left"].is_null());
    assert!(idle.next_flash(Duration::ZERO).is_none());
    let active = at(2);
    assert_eq!(
        active.hit(30., 10.).unwrap().properties["BackColor"],
        "Blue"
    );
    assert_eq!(
        active.next_flash(Duration::from_millis(2500)),
        Some(Duration::from_millis(1500))
    );
    let start = FlashPhases::default();
    assert!(!active.flash_changed(start, FlashPhases::at(Duration::from_millis(1500))));
    assert!(active.flash_changed(start, FlashPhases::at(Duration::from_millis(2000))));
}

#[test]
fn pressing_one_button_paints_only_its_translated_caption_and_available_artwork() {
    let host = screen(
        "Host",
        240,
        40,
        json!([
            {"id":"left","objectType":"HmiScreenWindow","properties":{"Width":120,"Height":40,"Screen":"Child"}},
            {"id":"right","objectType":"HmiScreenWindow","properties":{"Left":120,"Width":120,"Height":40,"Screen":"Child"}}
        ]),
    );
    let child = screen(
        "Child",
        120,
        40,
        json!([
            {"id":"button","objectType":"HmiButton","properties":{"Width":120,"Height":40,
                "Text":{"en-US":"Ready","pl-PL":"Gotowe"},"AlternateText":{"en-US":"Held","pl-PL":"Wciśnięty"},
                "Graphic":"GraphicCollection.First","AlternateGraphic":"GraphicCollection.Second"}}
        ]),
    );
    let mut doc = Document {
        screens: vec![host, child],
        ..Default::default()
    };
    for (name, color) in [("First", "red"), ("Second", "lime")] {
        let path = format!("art/{name}.svg");
        doc.graphics.insert(name.into(), path.clone());
        doc.files.insert(path,format!("<svg xmlns='http://www.w3.org/2000/svg' width='120' height='40'><rect width='120' height='40' fill='{color}'/></svg>").into_bytes());
    }
    let mut sim = simulation(&doc, &doc.start);
    sim.language = "pl-PL";
    let mut scene = sim.scene(&doc.screens[0], &Overlays::default()).unwrap();
    let id = scene.hit(8., 20.).unwrap().address.clone();
    let before = sim.render_scene(&scene).unwrap();
    assert!(scene.set_pressed_button(Some(&id)));
    assert!(!scene.set_pressed_button(Some(&id)));
    let held = sim.render_scene(&scene).unwrap();
    assert_eq!(pixel(&held, 8, 20), [0, 255, 0]);
    assert_eq!(pixel(&held, 128, 20), [255, 0, 0]);
    let mut canvas = Canvas {
        svg: String::new(),
        remaining: 100,
        scale: 1.,
        now: chrono::DateTime::UNIX_EPOCH.naive_utc(),
    };
    scene.draw(&sim, &mut canvas).unwrap();
    assert_eq!(canvas.svg.matches("Wciśnięty").count(), 1);
    assert_eq!(canvas.svg.matches("Gotowe").count(), 1);
    assert_eq!(scene.find(&id).unwrap().properties["Text"], "Gotowe");
    assert!(scene.set_pressed_button(None));
    assert_eq!(sim.render_scene(&scene).unwrap().data(), before.data());
    let mut overlays = Overlays::default();
    overlays.properties.insert(
        id.clone(),
        json!({"AlternateGraphic":"GraphicCollection.Missing"}),
    );
    let mut scene = sim.scene(&doc.screens[0], &overlays).unwrap();
    assert!(scene.set_pressed_button(Some(&id)));
    assert_eq!(
        pixel(&sim.render_scene(&scene).unwrap(), 8, 20),
        [255, 0, 0]
    );
}

#[test]
fn dynamic_markers_hold_the_last_rendered_end_until_a_valid_code_returns() {
    let line = json!({"id":"line","name":"Indicator","objectType":"HmiLine",
        "properties":{"Left":12,"Top":20,"X2":82,"LineWidth":3,"EndType":"Arrow",
            "Dynamics":{"EndType":{"ObjectType":"HmiTagDynamic","Tag":"Marker"}}}});
    let screen = |name| screen(name, 108, 40, json!([line]));
    let doc = Document::default();
    let frame = |value, name, writes: &Overlays| {
        simulation(&doc, &BTreeMap::from([("Marker".into(), json!(value))]))
            .scene(&screen(name), writes)
            .unwrap()
    };
    let id = Address {
        id: "line".into(),
        ..Default::default()
    };
    let writes = Overlays::default();
    let mut previous = Scene::default();
    let sim = simulation(&doc, &doc.start);
    for (sample, expected, invalid) in [
        (3, 3, false),
        (4, 3, true),
        (6, 6, false),
        (7, 6, true),
        (0, 0, false),
    ] {
        let mut scene = frame(sample, "Main", &writes);
        scene.retain_line_ends(&previous);
        assert_eq!(scene.find(&id).unwrap().properties["EndType"], expected);
        assert_eq!(
            scene
                .problems
                .iter()
                .any(|issue| issue.contains("invalid-enum-value") && issue.contains("EndType")),
            invalid
        );
        if invalid {
            assert_eq!(
                sim.render_scene(&scene).unwrap().data(),
                sim.render_scene(&previous).unwrap().data()
            );
        }
        previous = scene;
    }
    let mut other = frame(4, "Other", &writes);
    other.retain_line_ends(&previous);
    assert_eq!(other.find(&id).unwrap().properties["EndType"], 2);
    let mut writes = writes;
    writes.properties.insert(id.clone(), json!({"EndType":5}));
    let mut scripted = frame(4, "Main", &writes);
    scripted.retain_line_ends(&previous);
    assert_eq!(scripted.find(&id).unwrap().properties["EndType"], 5);
    assert_eq!(scripted.binding_inputs[&id]["EndType"], 4);
}

#[test]
fn demo_positions_direct_input_units_separately_and_ignores_graphic_borders() {
    let doc = Document::open(Path::new("../examples/render-demo.deifinu")).unwrap();
    let tags = doc.scenario(Some(0));
    let sim = simulation(&doc, &tags);
    let overview = &doc.screens[doc.screen("Overview").unwrap()];
    let speed = Address {
        id: "13".into(),
        ..Default::default()
    };
    let mut overlays = Overlays::default();
    for split in [true, false] {
        let scene = sim.scene(overview, &overlays).unwrap();
        assert_eq!(scene.find(&speed).unwrap().input_layout(), split);
        let mut canvas = Canvas {
            svg: String::new(),
            remaining: 1000,
            scale: 1.,
            now: chrono::DateTime::UNIX_EPOCH.naive_utc(),
        };
        scene.draw(&sim, &mut canvas).unwrap();
        assert_eq!(canvas.svg.contains(">rpm</text>"), split);
        if split {
            assert!(canvas.svg.contains("x='158'") && canvas.svg.contains("text-anchor='end'"));
        } else {
            assert!(canvas.svg.contains(" rpm</text>"));
        }
        overlays
            .properties
            .insert(speed.clone(), json!({"IOFieldType":"Output"}));
    }
    let dynamics = &doc.screens[doc.screen("Dynamics").unwrap()];
    let image = sim.render(dynamics).unwrap();
    // List graphic has a generic BorderWidth=1, ignored for HmiGraphicView.
    assert_eq!(pixel(&image, 492, 340), [255, 255, 255]);
    assert_eq!(pixel(&image, 699, 340), [255, 255, 255]);
}

#[test]
fn undecodable_graphics_report_problems_and_never_hide_a_pressed_button() {
    let host = screen(
        "Host",
        192,
        60,
        json!([
            {"id":"button","name":"Start","objectType":"HmiButton","properties":{"Width":96,"Height":60,
                "Graphic":"GraphicCollection.Pump badge","AlternateGraphic":"GraphicCollection.Partial"}},
            {"id":"graphic","name":"Broken","objectType":"HmiGraphicView","properties":{"Left":96,"Width":96,"Height":60,
                "Graphic":"GraphicCollection.BadSvg"}}
        ]),
    );
    let mut doc = Document::open(Path::new("../examples/render-demo.deifinu")).unwrap();
    // Complete IHDR, no pixels.
    let header = doc.files["graphics/pump-badge.png"][..33].to_vec();
    for (name, path, bytes) in [
        ("Partial", "graphics/cut.png", header),
        ("BadSvg", "graphics/bad.svg", b"<svg><".to_vec()),
    ] {
        doc.graphics.insert(name.into(), path.into());
        doc.files.insert(path.into(), bytes);
    }
    let sim = simulation(&doc, &doc.start);
    let mut scene = sim.scene(&host, &Overlays::default()).unwrap();
    assert!(
        scene
            .problems
            .iter()
            .any(|s| s.contains("Alternate graphic unavailable") && s.contains("Start"))
    );
    assert_eq!(
        scene.hit(125., 12.).unwrap().presentation.placeholder,
        Some("Graphic unavailable")
    );
    let initial = sim.render_scene(&scene).unwrap();
    let button = scene.hit(25., 12.).unwrap().address.clone();
    assert!(scene.set_pressed_button(Some(&button)));
    assert!(initial.data() == sim.render_scene(&scene).unwrap().data());
}

#[test]
fn moving_one_embedded_slider_keeps_the_thumb_hit_and_fill_together() {
    let host = screen(
        "Host",
        320,
        64,
        json!([
            {"id":"left","objectType":"HmiScreenWindow","properties":{"Width":160,"Height":64,"Screen":"Settings"}},
            {"id":"right","objectType":"HmiScreenWindow","properties":{"Left":160,"Width":160,"Height":64,"Screen":"Settings"}}
        ]),
    );
    let settings = screen(
        "Settings",
        160,
        64,
        json!([
            {"id":"speed","objectType":"HmiSlider","properties":{"Width":160,"Height":64,"ProcessValue":0,
                "StraightScale":{"BeginValue":0,"EndValue":5,"Orientation":"Horizontal","ScaleMode":"None"}}}
        ]),
    );
    let doc = Document {
        screens: vec![host, settings],
        ..Default::default()
    };
    let sim = simulation(&doc, &doc.start);
    let mut overlays = Overlays::default();
    let scene = sim.scene(&doc.screens[0], &overlays).unwrap();
    let left = scene.hit(24., 26.).unwrap();
    assert_eq!(controls::slider_grab(left, 24., 26.), Some(0.));
    let next = controls::slider_key_from(left, "ArrowUp", &json!(4)).unwrap();
    overlays
        .properties
        .insert(left.address.clone(), json!({"ProcessValue":next}));
    let scene = sim.scene(&doc.screens[0], &overlays).unwrap();
    let moved = scene.find(&left.address).unwrap();
    assert_eq!(controls::slider_grab(moved, 24., 26.), None);
    assert_eq!(controls::slider_grab(moved, 134.4, 26.), Some(0.));
    let right = scene.hit(184., 26.).unwrap();
    assert_eq!(controls::slider_grab(right, 184., 26.), Some(0.));
    let pixels = sim.render_scene(&scene).unwrap();
    assert_eq!(pixel(&pixels, 72, 16), [135, 190, 50]);
    assert_eq!(pixel(&pixels, 232, 16), [230, 230, 235]);
}
