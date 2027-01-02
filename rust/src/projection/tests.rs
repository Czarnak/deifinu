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
