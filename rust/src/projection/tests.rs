use super::*;

fn screen(yaml: &str) -> Value {
    let source = parse(yaml, &mut 2_000_000).unwrap();
    project("Example.screen.hmi.yml", &source).unwrap()
}

#[test]
fn projection_member_order_matches_the_desktop_file() {
    let view = screen(
        "Screens:\n  Overview:\n    ObjectType: HmiScreen\n    Width: 240\n    Height: 120\n",
    );
    let expected = concat!(
        r#"{"name":"Overview","sourcePath":"Example.screen.hmi.yml","width":240,"height":120,"#,
        r#""root":{"id":"1","name":"Overview","objectType":"HmiScreen","kind":"screen","#,
        r#""visible":true,"faceplateType":null,"properties":{"ObjectType":"HmiScreen","#,
        r#""Width":240,"Height":120},"geometry":null,"children":[]},"diagnostics":[]}"#
    );
    assert_eq!(crate::wire::bytes(&view).unwrap(), expected.as_bytes());
}

#[test]
fn rejects_aliases_duplicate_keys_extra_documents_and_over_budget_input() {
    for input in [
        "A: &private [0]\nB: *private",
        "private: 1\nprivate: 2",
        "private: 1\n---\nB: 2",
        "private: [",
        "A: 1\0private: [",
        "[private]",
    ] {
        let error = parse(input, &mut 2_000_000).unwrap_err();
        assert!(!error.to_string().contains("private"));
    }

    let deep = format!("A: {}{}", "[".repeat(100), "]".repeat(100));
    assert!(parse(&deep, &mut 2_000_000).is_err());
    let mut remaining = 15;
    parse("A: true", &mut remaining).unwrap();
    assert_eq!(remaining, 7);
    assert!(parse("B: false", &mut remaining).is_err());
    assert_eq!(remaining, 0);
    assert!(project("Example", &json!({"Screens":{"A":{}, "B":{}}})).is_err());
}

#[test]
fn preserves_reference_names_quoted_scalars_and_exact_bounds() {
    let raw = parse(
        r#"
Referenced: {Tag: True, ResourceList: null, Active: FaLsE}
Values: [0, -0, +1, 007, 1.0, 0x11, 'false', False, null, '', ~]
References: [{Tag: }, {Tag: 1}, {Tag: '~'}, {Tag: null}, {ResourceList: False}]
Limits: [9007199254740991, 9007199254740992, 9007199254740993, -9223372036854775808, 18446744073709551615]
"#,
        &mut 2_000_000,
    ).unwrap();
    assert_eq!(
        raw["Referenced"],
        json!({"Tag":"True", "ResourceList":"null", "Active":false})
    );
    assert_eq!(
        raw["Values"],
        json!([
            0, "-0", "+1", "007", "1.0", "0x11", "false", false, null, "", null
        ])
    );
    assert_eq!(
        raw["References"],
        json!([{"Tag":null},{"Tag":"1"},{"Tag":"~"},{"Tag":"null"},{"ResourceList":"False"}])
    );
    assert_eq!(
        raw["Limits"],
        json!([
            9007199254740991_i64,
            "9007199254740992",
            "9007199254740993",
            "-9223372036854775808",
            "18446744073709551615"
        ])
    );
}

#[test]
fn keeps_export_order_and_inherits_group_offsets_and_visibility() {
    let view = screen(
        r#"
Screens:
  Example:
    Width: 320
    Height: 240
    Layers:
      Layer_4:
        Items:
          Group:
            ObjectType: HmiGroup
            Left: 10
            Top: 20
            Width: 100
            Height: 80
            Visible: false
            Items:
              Instance:
                ObjectType: HmiFaceplateContainer
                ContainedType: Example V1
                Left: 3
                Top: -4
                Width: 30
                Height: 20
                Visible: true
      Layer_2: {}
"#,
    );
    let layers = &view["root"]["children"];
    assert_eq!(layers[0]["name"], "Layer_4");
    assert_eq!(layers[1]["name"], "Layer_2");
    let group = &layers[0]["children"][0];
    assert_eq!(group["kind"], "group");
    assert!(group["properties"].get("Items").is_none());
    let instance = &group["children"][0];
    assert_eq!(instance["id"], "4");
    assert_eq!(instance["visible"], false);
    assert_eq!(instance["properties"]["Visible"], true);
    assert_eq!(instance["faceplateType"], "Example V1");
    assert_eq!(
        instance["geometry"],
        json!({"kind":"box","x":13.0,"y":16.0,"width":30.0,"height":20.0,"points":null})
    );
    assert_eq!(view["diagnostics"], json!([]));
}

fn close(actual: &Value, expected: f64) {
    assert!((actual.as_f64().unwrap() - expected).abs() < 1e-6);
}

fn with_items(items: Value) -> Value {
    json!({"Screens":{"Demo":{"Width":100,"Height":100,"Layers":{"L":{"Items":items}}}}})
}

fn items(view: &Value) -> &Value {
    &view["root"]["children"][0]["children"]
}

#[test]
fn desktop_and_editor_default_arcs_start_above_the_center() -> Result<()> {
    let data = with_items(json!({
        "Arc":{"ObjectType":"HmiEllipticalArc","CenterX":40,"CenterY":50,"RadiusX":20,"RadiusY":10},
        "Sector":{"ObjectType":"HmiCircleSegment","CenterX":40,"CenterY":50,"Radius":10}
    }));
    for view in [project("Demo", &data)?, project_for_editor("Demo", &data)?] {
        let arc = &items(&view)[0]["geometry"];
        assert_eq!(arc["kind"], "arc");
        close(&arc["points"][0]["x"], 40.0);
        close(&arc["points"][0]["y"], 40.0);
        close(&arc["width"], 20.0);
        close(&arc["height"], 10.0);
        let segment = &items(&view)[1]["geometry"]["points"];
        close(&segment[0]["y"], 50.0);
        close(&segment[1]["y"], 40.0);
    }
    Ok(())
}

#[test]
fn editor_samples_rotated_extrema_and_short_frame_crossings() -> Result<()> {
    let data = with_items(json!({
        "Oval":{"ObjectType":"HmiEllipse","CenterX":50,"CenterY":50,"RadiusX":40,"RadiusY":15,"RotationAngle":37},
        "Sliver":{"ObjectType":"HmiEllipticalArc","CenterX":-99.99,"CenterY":50,"RadiusX":100,"RadiusY":20,"StartAngle":4,"AngleRange":-8}
    }));
    let published = project("Demo", &data)?;
    let published = items(&published);
    assert_eq!(
        published[0]["geometry"]["points"].as_array().unwrap().len(),
        46
    );
    assert_eq!(
        published[1]["geometry"]["points"].as_array().unwrap().len(),
        2
    );
    for view in [
        project_for_editor("Demo", &data)?,
        project_for_validation("Demo", &data)?,
    ] {
        let oval = &items(&view)[0]["geometry"];
        let (sin, cos) = 37_f64.to_radians().sin_cos();
        close(&oval["width"], 2.0 * (40.0 * cos).hypot(15.0 * sin));
        close(&oval["height"], 2.0 * (40.0 * sin).hypot(15.0 * cos));
        let arc = items(&view)[1]["geometry"]["points"].as_array().unwrap();
        assert_eq!(arc.len(), 7);
        close(&arc[2]["x"], 0.0);
        close(&arc[3]["x"], 0.01);
        close(&arc[4]["x"], 0.0);
    }
    Ok(())
}

#[test]
fn only_validation_uses_minimum_bounds_for_incomplete_shapes() -> Result<()> {
    let data = with_items(json!({
        "Partial":{"ObjectType":"HmiCircle","CenterX":102,"CenterY":-5,"Width":8,"Height":-1},
        "BadPoints":{"ObjectType":"HmiPolyline","Left":8,"Points":[[0,0],[10,10]]}
    }));
    for view in [project("Demo", &data)?, project_for_editor("Demo", &data)?] {
        assert!(items(&view)[0]["geometry"].is_null());
        assert!(items(&view)[1]["geometry"].is_null());
        assert_eq!(view["diagnostics"].as_array().unwrap().len(), 2);
    }
    let validation = project_for_validation("Demo", &data)?;
    let bounds = &items(&validation)[0]["geometry"];
    close(&bounds["x"], 102.0);
    close(&bounds["y"], -5.0);
    close(&bounds["width"], 8.0);
    close(&bounds["height"], 0.0);
    close(&items(&validation)[1]["geometry"]["x"], 8.0);
    Ok(())
}

#[test]
fn absolute_group_pivot_and_normalized_child_preserve_dynamic_properties() -> Result<()> {
    let data = with_items(json!({
        "Group":{"ObjectType":"HmiGroup","Left":40,"Top":30,"Width":20,"Height":10,"RotationAngle":90,
            "RotationCenterPlacement":"AbsoluteToContainer","RotationCenterX":40,"RotationCenterY":30,"Visible":false,
            "Items":{"Child":{"ObjectType":"HmiRectangle","Left":4,"Top":2,"Width":8,"Height":4,
                "RotationAngle":90,"RotationCenterPlacement":"NormedFromCenter","RotationCenterX":-1,"RotationCenterY":1,
                "Dynamics":{"Move":{"Property":"Left","Tag":"SourceTag"}}}}
        }
    }));
    for view in [project("Demo", &data)?, project_for_editor("Demo", &data)?] {
        let group = &items(&view)[0];
        close(&group["geometry"]["x"], 30.0);
        let child = &group["children"][0];
        assert_eq!(child["visible"], false);
        assert_eq!(child["properties"]["Dynamics"]["Move"]["Property"], "Left");
        close(&child["geometry"]["x"], 26.0);
        close(&child["geometry"]["y"], 34.0);
        close(&child["geometry"]["width"], 8.0);
        close(&child["geometry"]["height"], 4.0);
    }
    Ok(())
}

#[test]
fn computes_geometry_for_relative_points_and_rotated_arcs() {
    let view = screen(
        r#"
Screens:
  Example:
    Layers:
      Base:
        Items:
          Line: {ObjectType: HmiLine, Left: 10, Top: 20, X2: 15}
          Track: {ObjectType: HmiPolyline, Left: 20, Top: 25, Points: ['0,0', '15,30']}
          Arc:
            ObjectType: HmiEllipticalArc
            CenterX: 100
            CenterY: 50
            RadiusX: 20
            RadiusY: 10
            StartAngle: 0
            AngleRange: 90
            RotationAngle: 90
"#,
    );
    let items = &view["root"]["children"][0]["children"];
    assert_eq!(
        items[0]["geometry"]["points"],
        json!([{"x":10.0,"y":20.0},{"x":25.0,"y":20.0}])
    );
    assert_eq!(
        items[1]["geometry"]["points"],
        json!([{"x":20.0,"y":25.0},{"x":35.0,"y":55.0}])
    );
    let arc = items[2]["geometry"]["points"].as_array().unwrap();
    close(&arc[0]["x"], 100.0);
    close(&arc[0]["y"], 70.0);
    close(&arc.last().unwrap()["x"], 90.0);
    close(&arc.last().unwrap()["y"], 50.0);
    close(&view["width"], 100.0);
    close(&view["height"], 70.0);
    assert_eq!(view["diagnostics"].as_array().unwrap().len(), 2);
}

#[test]
fn retains_unknown_widgets_and_diagnoses_malformed_geometry() {
    let view = screen(
        r#"
Screens:
  Test:
    Width: 100
    Height: 80
    Layers:
      Layer:
        Items:
          A: {ObjectType: FutureWidget, Width: 8, Height: 8, Custom: value}
          B: {ObjectType: FutureWidget, Width: 8, Height: 8}
          Malformed: {ObjectType: HmiLine, X1: bad}
"#,
    );
    let items = &view["root"]["children"][0]["children"];
    assert_eq!(items[0]["properties"]["Custom"], "value");
    assert_eq!(items[0]["geometry"]["kind"], "box");
    assert_eq!(items[2]["geometry"], Value::Null);
    assert_eq!(
        view["diagnostics"],
        json!([
            "Object type FutureWidget has no dedicated wireframe. Available bounds are used.",
            "Malformed (HmiLine) has no usable wireframe geometry."
        ])
    );
}

#[test]
fn extracts_only_direct_script_calls_and_marks_computed_targets() {
    let script = r#"
        // UI.SysFct.ChangeScreen("ignored")
        /* UI.SysFct.ChangeScreen("ignored") */
        const str = 'UI.SysFct.ChangeScreen("ignored")';
        const regex = /UI.SysFct.ChangeScreen("ignored")/;
        const template = `x ${`nested`} UI.SysFct.ChangeScreen("ignored")`;
        elsewhere.HMIRuntime.UI.SysFct.ChangeScreen("ignored");
        HMIRuntime.UI.SysFct.OpenScreenInPopup(getWindow("a,b", [2,3]), "Popup");
        UI /* trigger */ . SysFct.ChangeScreenAsync('Targ\u0065t', "");
        UI.SysFct.OpenScreenInPopupAsync("panel", "Panel" + text);
        UI.SysFct.ChangeScreen(getTarget());
"#;
    assert_eq!(
        script_targets(script),
        vec![
            (Some("Popup".into()), "Pop-up"),
            (Some("Target".into()), "Screen change"),
            (None, "Pop-up"),
            (None, "Screen change"),
        ]
    );
}
