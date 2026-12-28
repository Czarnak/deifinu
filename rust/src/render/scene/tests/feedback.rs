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
