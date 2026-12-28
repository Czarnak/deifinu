use super::*;

#[test]
fn sparse_companions_respect_default_and_manifest_languages_with_distinct_missing_labels() {
    let source = screen("Host", 120, 50, json!([]));
    let mut doc = Document {
        manifest: json!({"languages":["de-DE","en-GB","en-US","pl-PL"]}),
        ..Default::default()
    };
    doc.libraries.insert(
        "source/Device/Screens/Host.screen.TextLibrary.hmi.yml".into(),
        json!({
            "TextLibraries":{"TextLibrary":{"DefaultLanguage":"en-US","Entries":{
                "Title":{"Text":["Titel","Colour","Color","Kolor"]},
                "Fallback":{"Text":["Titel","Colour",null,null]}
            }}}
        }),
    );
    doc.libraries.insert(
        "source/Device/Screens/Host.screen.FontLibrary.hmi.yml".into(),
        json!({
            "FontDescLibraries":{"FontLibrary":{"Languages":["en-US","de-DE"],"Entries":{
                "Caption":{"FontDescription":["Arial;16;0;0;0;400","Arial;20;0;0;0;400"]}
            }}}
        }),
    );
    let item = json!({"properties":{
        "Text":"TextLibrary.Title","AlternateText":"TextLibrary.Absent",
        "Unit":"TextLibrary.Fallback","UnitText":"textlibrary.Wrong",
        "Font":{"Description":"FontLibrary.Caption","Italic":true}
    }});
    let mut sim = simulation(&doc, &doc.start);
    sim.language = "en-AU";
    let p = sim.properties(&source, &item);
    assert_eq!(p["Text"], "Color");
    assert_eq!(p["Unit"], "Colour");
    assert_eq!(p["Font"], "Arial;16;0;0;0;400");
    assert_eq!(p["Font.Italic"], true);
    assert!(p["AlternateText"].is_null() && p["UnitText"].is_null());
    sim.language = "de-DE";
    let p = sim.properties(&source, &item);
    assert_eq!(p["Font"], "Arial;20;0;0;0;400");
    assert_eq!(p["Text"], "Titel");
    sim.language = "pl-PL";
    assert_eq!(sim.properties(&source, &item)["Text"], "Kolor");
    let missing = sim.properties(
        &source,
        &json!({"properties":{"Text":"TextLibrary.Unknown"}}),
    );
    assert_eq!(missing["Text"], "[TextLibrary.Unknown]");
}

#[test]
fn each_placement_uses_its_own_caption_or_the_compiled_translation() {
    let path = "plates/label/definition.json";
    let def = json!({"faceplate":{"properties":{"Width":100,"Height":30}},
        "interface":[
            {"name":"Caption","defaultValue":{"text":{"en-US":"Default","pl-PL":"Domyślny"}}},
            {"name":"Other","defaultValue":{"text":{"unexpected":"Metadata","de-DE":"Kann nicht verwendet werden"}}}
        ],
        "screenItems":[{"type":"HmiButton","elementId":11,"properties":{"Width":100,"Height":30},
            "dynamics":{
                "Text":{"dynamicType":"PropertyLinkDynamic","propertyLinkDynamic":{"optionalName":{"name":"Caption"}}},
                "AlternateText":{"dynamicType":"PropertyLinkDynamic","propertyLinkDynamic":{"optionalName":{"name":"Other"}}}
            }}]
    });
    let container = |id: &str, left: i64, custom: Value| {
        json!({"id":id,"objectType":"HmiFaceplateContainer",
        "properties":{"Width":100,"Height":30,"Left":left,".CustomProperties":custom},
        "faceplate":{"status":"resolved","path":path}})
    };
    let main = screen(
        "Host",
        300,
        30,
        json!([
            container("a", 0, json!({".Caption":{"Value":"TextLibrary.A"}})),
            container("b", 100, json!({".Caption":{"Value":"TextLibrary.Absent"}})),
            container("c", 200, json!({}))
        ]),
    );
    let mut doc = Document {
        definitions: BTreeMap::from([(path.into(), def)]),
        ..Default::default()
    };
    doc.libraries.insert("source/Device/Screens/Host.screen.TextLibrary.hmi.yml".into(),json!({
        "TextLibraries":{"TextLibrary":{"Languages":["en-US","pl-PL"],"Entries":{"A":{"Text":["One","Jeden"]}}}}
    }));
    let mut sim = simulation(&doc, &doc.start);
    for (language, first, second) in [("pl-PL", "Jeden", "Domyślny"), ("en-US", "One", "Default")]
    {
        sim.language = language;
        let scene = sim.scene(&main, &Overlays::default()).unwrap();
        for (x, expected) in [(50., first), (150., second), (250., second)] {
            let item = scene.hit(x, 15.).unwrap();
            assert_eq!(item.properties["Text"], expected);
            assert!(item.properties["AlternateText"].is_null());
        }
    }
    let inputs = plate_values(
        &doc,
        &main,
        &vec![child("c", path)],
        &doc.start,
        &Overlays::default(),
    )
    .unwrap();
    assert!(
        inputs.properties.is_empty(),
        "Structured input leaked to a script snapshot"
    );
}

#[test]
fn unavailable_items_show_placeholders_without_replacing_valid_button_captions() {
    let main = screen(
        "Host",
        400,
        80,
        json!([
            {"id":"trend","objectType":"HmiTrendControl","properties":{"Width":80,"Height":80}},
            {"id":"art","objectType":"HmiGraphicView","properties":{"Left":80,"Width":80,"Height":80,"Graphic":"GraphicCollection.Unknown"}},
            {"id":"embed","objectType":"HmiScreenWindow","properties":{"Left":160,"Width":80,"Height":80,"Screen":"Missing"}},
            {"id":"button","objectType":"HmiButton","properties":{"Left":240,"Width":80,"Height":80,
             "Text":"Open","BackColor":"Red","Graphic":"GraphicCollection.Unknown","AlternateGraphic":"GraphicCollection.Absent"}},
            {"id":"format","objectType":"HmiIOField","properties":{"Left":320,"Width":80,"Height":80,"OutputFormat":"{bad}"}}
        ]),
    );
    let doc = Document::default();
    let sim = simulation(&doc, &doc.start);
    let scene = sim.scene(&main, &Overlays::default()).unwrap();
    assert_eq!(scene.problems.len(), 6, "{:?}", scene.problems);
    let issues: Vec<_> = scene
        .layout_issues()
        .map(|(_, severity, item)| (severity, item.unwrap().address.id.as_str()))
        .collect();
    assert_eq!(
        issues,
        [
            ("warning", "trend"),
            ("error", "art"),
            ("warning", "embed"),
            ("error", "button"),
            ("error", "button"),
            ("warning", "format")
        ]
    );
    assert!(
        scene
            .problems
            .iter()
            .any(|issue| issue.contains("HmiTrendControl"))
    );
    let image = sim.render_scene(&scene).unwrap();
    for x in [3, 83, 163] {
        assert_eq!(pixel(&image, x, 3), [232, 235, 238]);
    }
    let button = scene.hit(250., 10.).unwrap();
    assert!(button.presentation.placeholder.is_none());
    assert_eq!(button.properties["Text"], "Open");
    assert_eq!(pixel(&image, 245, 5), [255, 0, 0]);
    assert!(!scene.hit(170., 10.).unwrap().operable);
}

#[test]
fn runtime_bounds_translate_and_resize_paths_and_ellipses_before_rotation() {
    let main = screen(
        "Host",
        240,
        150,
        json!([
            {"id":"triangle","objectType":"HmiPolygon","properties":{"Left":10,"Top":10,"Points":[[10,20],[30,20],[10,40]],"BackColor":"Blue"}},
            {"id":"circle","objectType":"HmiCircle","properties":{"CenterX":90,"CenterY":50,"Radius":15,"BackColor":"Red"}},
            {"id":"line","objectType":"HmiLine","properties":{"Left":2,"Top":90,"X1":10,"Y1":0,"X2":40,"Y2":0,"LineWidth":2}}
        ]),
    );
    let addr = |id: &str| Address {
        route: vec![],
        id: id.into(),
    };
    let overlays = Overlays {
        properties: BTreeMap::from([
            (
                addr("triangle"),
                json!({"Left":120,"Top":20,"Width":80,"Height":40}),
            ),
            (
                addr("circle"),
                json!({"Left":40,"Top":60,"Width":50,"Height":20,"RotationAngle":90}),
            ),
            (addr("line"), json!({"Left":120,"Width":60})),
        ]),
        ..Default::default()
    };
    let doc = Document::default();
    let sim = simulation(&doc, &doc.start);
    let original = sim.scene(&main, &Overlays::default()).unwrap();
    assert_eq!(
        original.find(&addr("triangle")).unwrap().bounds,
        [20., 30., 20., 20.]
    );
    let scene = sim.scene(&main, &overlays).unwrap();
    assert!(scene.hit(22., 32.).is_none());
    assert!(scene.hit(195., 55.).is_none());
    assert_eq!(scene.hit(135., 45.).unwrap().address.id, "triangle");
    assert_eq!(scene.hit(60., 80.).unwrap().address.id, "circle");
    assert!(scene.hit(46., 70.).is_none());
    assert_eq!(scene.hit(178., 90.).unwrap().address.id, "line");
    assert!(scene.hit(182., 90.).is_none());
    let image = sim.render_scene(&scene).unwrap();
    assert_eq!(pixel(&image, 135, 45), [0, 0, 255]);
    assert_eq!(pixel(&image, 60, 80), [255, 0, 0]);
}

#[test]
fn polygon_without_points_uses_declared_box_for_warning_only() {
    let source = screen(
        "Host",
        120,
        50,
        json!([
            {"id":"shape","objectType":"HmiPolygon","properties":{"Left":10,"Width":55,"Height":48,"Points":[[1,2]]}},
            {"id":"symbol","objectType":"HmiSymbolicIOField","properties":{"Left":65,"Width":55,"Height":48,"ResourceList":"Missing"}}
        ]),
    );
    let doc = Document::default();
    let sim = simulation(&doc, &doc.start);
    let scene = sim.scene(&source, &Overlays::default()).unwrap();
    assert_eq!(scene.problems.len(), 2);
    let shape = scene.hit(13., 6.).unwrap();
    assert_eq!(shape.address.id, "shape");
    assert!(!shape.operable);
    let image = sim.render_scene(&scene).unwrap();
    assert_eq!(pixel(&image, 13, 2), [232, 235, 238]);
    assert_eq!(pixel(&image, 68, 2), [232, 235, 238]);
}

#[test]
fn layout_issues_retain_the_exact_placement_and_omit_ambiguous_targets() {
    let host = screen(
        "Host",
        200,
        80,
        json!([
            {"id":"left","objectType":"HmiScreenWindow","properties":{"Width":100,"Height":80,"Screen":"Child"}},
            {"id":"right","objectType":"HmiScreenWindow","properties":{"Left":100,"Width":100,"Height":80,"Screen":"Child"}}
        ]),
    );
    let child = screen(
        "Child",
        100,
        80,
        json!([
            {"id":"same","name":"Fault","objectType":"HmiGraphicView","properties":{"Width":100,"Height":80,"Graphic":"Missing"}}
        ]),
    );
    let mut doc = Document {
        screens: vec![host, child],
        ..Default::default()
    };
    let scene = simulation(&doc, &doc.start)
        .scene(&doc.screens[0], &Overlays::default())
        .unwrap();
    let addresses: Vec<_> = scene
        .layout_issues()
        .map(|(_, _, hit)| &hit.unwrap().address)
        .collect();
    assert_eq!(addresses.len(), 2);
    assert_eq!(addresses[0].id, addresses[1].id);
    assert_eq!(addresses[0].route[0].item_id, "left");
    assert_eq!(addresses[1].route[0].item_id, "right");
    // A hidden duplicate won't be a hit. It still makes the source ambiguous.
    doc.screens[1]["root"]["children"].as_array_mut().unwrap().push(json!({
        "id":"same","name":"Other","visible":false,"objectType":"HmiRectangle","properties":{"Width":10,"Height":10}
    }));
    let scene = simulation(&doc, &doc.start)
        .scene(&doc.screens[0], &Overlays::default())
        .unwrap();
    assert_eq!(scene.problems.len(), 4);
    assert!(scene.layout_issues().all(|(_, _, item)| item.is_none()));
}
