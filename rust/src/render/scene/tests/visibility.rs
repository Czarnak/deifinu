use super::*;

fn address(name: &str) -> Address {
    Address {
        route: vec![],
        id: name.to_owned(),
    }
}

#[test]
fn layer_and_group_choices_reveal_inherited_children_without_overriding_local_gates() {
    let host = screen(
        "Host",
        80,
        40,
        json!([
            {"id":"outer","kind":"layer","objectType":"HmiLayerPart","visible":false,"properties":{"Visible":false},"children":[
                {"id":"nested","kind":"layer","objectType":"HmiLayerPart","visible":false,"properties":{},"children":[
                    {"id":"group","kind":"group","objectType":"HmiGroup","visible":false,
                      "properties":{"Visible":false,"Width":80,"Height":40},"children":[
                        {"id":"one","objectType":"HmiRectangle","visible":false,
                         "properties":{"Width":30,"Height":20,"Left":5,"Top":5,"BackColor":"Red"}},
                        {"id":"two","objectType":"HmiRectangle","visible":false,
                         "properties":{"Width":30,"Height":20,"Left":40,"Top":5,"BackColor":"Blue",
                            "Dynamics":{"V":{"Property":".Visible","ObjectType":"HmiTagDynamic","Tag":"Show"}}}}
                      ]}
                ]}
            ]}
        ]),
    );
    let doc = Document::default();
    let tags = BTreeMap::from([("Show".into(), json!(false))]);
    let sim = simulation(&doc, &tags);
    let overlays = Overlays::default();
    let view = |options: &PreviewOptions| sim.preview(&host, &overlays, options).unwrap();
    let mut options = PreviewOptions::default();
    let rest = view(&options);
    assert_eq!(sim.scene(&host, &overlays).unwrap().items.len(), 1);
    assert_eq!(rest.items.len(), 6);
    assert!(rest.find(&address("nested")).unwrap().own_visible);
    assert!(!rest.find(&address("group")).unwrap().own_visible);
    assert!(rest.find(&address("one")).unwrap().own_visible);
    assert!(!rest.find(&address("two")).unwrap().own_visible);
    assert!(rest.hit(10., 10.).is_none());
    assert!(sim.render_scene(&rest).unwrap().data() == sim.render(&host).unwrap().data());
    options.visibility.insert(address("outer"), true);
    options.visibility.insert(address("group"), true);
    let revealed = view(&options);
    let one = revealed.hit(10., 10.).unwrap();
    assert_eq!(one.address.id, "one");
    assert!(one.visible && !one.operable);
    assert!(revealed.hit(50., 10.).is_none());
    options.editor = true;
    let editor = view(&options);
    let two = editor.hit(50., 10.).unwrap();
    assert!(two.visible && two.own_visible && !two.operable);
    assert_eq!(two.properties["Visible"], false);
    assert_eq!(
        pixel(&sim.render_scene(&editor).unwrap(), 50, 10),
        [0, 0, 255]
    );
    options.visibility.insert(address("outer"), false);
    options.visibility.insert(address("two"), true);
    let gated = view(&options);
    assert!(!gated.find(&address("two")).unwrap().visible);
    assert!(gated.find(&address("two")).unwrap().own_visible);
    assert!(gated.hit(50., 10.).is_none());
}

#[test]
fn hidden_outlines_are_selectable_without_material_and_manual_hide_wins() {
    let host = screen(
        "Host",
        60,
        40,
        json!([
            {"id":"hidden","objectType":"HmiRectangle","properties":{"Left":5,"Top":5,"Width":50,"Height":30,"BackColor":"Red","Visible":false}}
        ]),
    );
    let doc = Document::default();
    let sim = simulation(&doc, &doc.start);
    let mut options = PreviewOptions {
        show_hidden: true,
        ..Default::default()
    };
    let scene = sim.preview(&host, &Overlays::default(), &options).unwrap();
    let item = scene.hit(20., 20.).unwrap();
    assert!(!item.visible && item.outlined() && !item.operable);
    let image = sim.render_scene(&scene).unwrap();
    assert_eq!(pixel(&image, 20, 20), [255; 3]);
    assert_eq!(pixel(&image, 6, 5), [100, 116, 139]);
    assert_eq!(pixel(&image, 9, 5), [255; 3]);
    options.visibility.insert(address("hidden"), false);
    let scene = sim.preview(&host, &Overlays::default(), &options).unwrap();
    assert!(scene.hit(20., 20.).is_none());
    assert_eq!(pixel(&sim.render_scene(&scene).unwrap(), 6, 5), [255; 3]);
}

#[test]
fn editor_reveals_binding_zeroes_but_respects_authored_and_scripted_values() {
    let host = screen(
        "Host",
        100,
        25,
        json!([
            {"id":"bound","objectType":"HmiRectangle","properties":{"Width":25,"Height":25,"BackColor":"Red","Opacity":0.5,
                "Dynamics":{"Opacity":{"ObjectType":"HmiTagDynamic","Tag":"Fade"}}}},
            {"id":"author","objectType":"HmiRectangle","properties":{"Left":25,"Width":25,"Height":25,"BackColor":"Red","Opacity":0}},
            {"id":"script","objectType":"HmiRectangle","properties":{"Left":50,"Width":25,"Height":25,"BackColor":"Red"}},
            {"id":"script_hide","objectType":"HmiRectangle","properties":{"Left":75,"Width":25,"Height":25,"BackColor":"Red"}}
        ]),
    );
    let doc = Document::default();
    let tags = BTreeMap::from([("Fade".into(), json!(0))]);
    let sim = simulation(&doc, &tags);
    let overlays = Overlays {
        properties: BTreeMap::from([
            (address("script"), json!({"Opacity":0})),
            (address("script_hide"), json!({"Visible":false})),
        ]),
        ..Default::default()
    };
    let options = PreviewOptions {
        editor: true,
        ..Default::default()
    };
    let scene = sim.preview(&host, &overlays, &options).unwrap();
    let image = sim.render_scene(&scene).unwrap();
    assert!(matches!(pixel(&image, 10, 10), [255, 127 | 128, 127 | 128]));
    assert_eq!(scene.hit(10., 10.).unwrap().properties["Opacity"], 0);
    for x in [35, 60, 85] {
        assert_eq!(pixel(&image, x, 10), [255; 3]);
    }
    assert!(scene.hit(85., 10.).is_none());
    assert_eq!(
        pixel(&sim.render_with(&host, &overlays).unwrap(), 10, 10),
        [255; 3]
    );
}

#[test]
fn repeated_window_layers_and_their_parent_visibility_are_independent() {
    let host = screen(
        "Host",
        100,
        50,
        json!([
            {"id":"left","objectType":"HmiScreenWindow","properties":{"Width":50,"Height":50,"Screen":"Child"}},
            {"id":"right","objectType":"HmiScreenWindow","properties":{"Left":50,"Width":50,"Height":50,"Screen":"Child"}}
        ]),
    );
    let template = screen(
        "Child",
        50,
        50,
        json!([
            {"id":"local","kind":"layer","objectType":"HmiLayerPart","properties":{},"children":[
                {"id":"label","objectType":"HmiRectangle","properties":{"Width":50,"Height":50,"BackColor":"Red"}}
            ]}
        ]),
    );
    let doc = Document {
        screens: vec![host, template],
        ..Default::default()
    };
    let layer = |window: &str| Address {
        route: vec![child(window, "Device/Screens/Child.screen.hmi.yml")],
        id: "local".into(),
    };
    let sim = simulation(&doc, &doc.start);
    let mut options = PreviewOptions {
        visibility: BTreeMap::from([(layer("left"), false), (layer("right"), true)]),
        show_hidden: true,
        ..Default::default()
    };
    let scene = sim
        .preview(&doc.screens[0], &Overlays::default(), &options)
        .unwrap();
    assert_eq!(scene.hit(20., 20.).unwrap().address.id, "left");
    assert_eq!(scene.hit(70., 20.).unwrap().address.id, "label");
    let image = sim.render_scene(&scene).unwrap();
    assert_eq!(pixel(&image, 20, 20), [255; 3]);
    assert_eq!(pixel(&image, 70, 20), [255, 0, 0]);
    options.visibility.insert(address("right"), false);
    let next = sim
        .preview(&doc.screens[0], &Overlays::default(), &options)
        .unwrap();
    let right = next.find(&layer("right")).unwrap();
    assert!(right.own_visible && !right.visible && !right.outlined());
    assert!(next.hit(70., 20.).is_none());
    assert_eq!(pixel(&sim.render_scene(&next).unwrap(), 70, 20), [255; 3]);
}

#[test]
fn stretched_rotated_windows_preserve_corners_pixels_and_inverse_item_coordinates() {
    let host = screen(
        "Host",
        240,
        260,
        json!([
            {"id":"window","objectType":"HmiScreenWindow","properties":{"Left":20,"Top":80,"Width":200,"Height":100,"RotationAngle":90,"Screen":"Child"}}
        ]),
    );
    let template = screen(
        "Child",
        100,
        100,
        json!([
            {"id":"rect","objectType":"HmiRectangle","properties":{"Left":20,"Top":10,"Width":10,"Height":20,"RotationAngle":90,"BackColor":"Blue"}}
        ]),
    );
    let doc = Document {
        screens: vec![host, template],
        ..Default::default()
    };
    let sim = simulation(&doc, &doc.start);
    let options = PreviewOptions {
        stretch_embeds: true,
        ..Default::default()
    };
    let stretched = sim
        .preview(&doc.screens[0], &Overlays::default(), &options)
        .unwrap();
    let rect = stretched.hit(150., 80.).unwrap();
    assert_eq!(rect.address.id, "rect");
    let near = |a: f64, b: f64| assert!((a - b).abs() < 1e-8, "{a} != {b}");
    for (a, b) in rect.bounds.into_iter().zip([145., 60., 10., 40.]) {
        near(a, b);
    }
    let (x, y) = rect.item_point(150., 80.).unwrap();
    near(x, 5.);
    near(y, 10.);
    let (x, y) = rect.corners().unwrap()[0];
    near(x, 155.);
    near(y, 100.);
    let image = sim.render_scene(&stretched).unwrap();
    assert_eq!(pixel(&image, 150, 80), [0, 0, 255]);
    assert_eq!(pixel(&image, 143, 80), [255; 3]);
    assert_eq!(
        pixel(&sim.render(&doc.screens[0]).unwrap(), 150, 80),
        [255; 3]
    );
}

#[test]
fn fallback_markers_flag_neutral_style_without_flagging_measured_defaults() {
    let host = screen(
        "Host",
        80,
        25,
        json!([
            {"id":"measured","objectType":"HmiRectangle","properties":{"Width":40,"Height":25}},
            {"id":"neutral","objectType":"HmiTextItem","properties":{"Left":40,"Width":40,"Height":25}}
        ]),
    );
    let doc = Document::default();
    let sim = simulation(&doc, &doc.start);
    let options = PreviewOptions {
        highlight_fallbacks: true,
        ..Default::default()
    };
    let scene = sim.preview(&host, &Overlays::default(), &options).unwrap();
    let image = sim.render_scene(&scene).unwrap();
    assert_eq!(pixel(&image, 36, 4), [200, 205, 215]);
    assert_eq!(pixel(&image, 76, 4), [255, 186, 55]);
    assert_eq!(pixel(&sim.render(&host).unwrap(), 76, 4), [255; 3]);
}
