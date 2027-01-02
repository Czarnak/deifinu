use super::*;

fn package(alias: &str, module: &str) -> Value {
    let source = format!(
        "#Version: 2.0
Screens:
  Main:
    ObjectType: HmiScreen
    EventHandlers:
      Handler_0:
        EventName: Tapped
        Script: VirtualEventModule.{alias}
"
    );
    json!({"source":source,"eventModule":module})
}

fn differences(before: &Value, after: &Value) -> Vec<Value> {
    let result = verify(&json!({"expected":before,"actual":after})).unwrap();
    let issues = result["differences"].as_array().unwrap();
    assert_eq!(result["equal"], issues.is_empty());
    issues.clone()
}

#[test]
fn malformed_group_rotation_is_not_an_absent_or_zero_angle() {
    let group = |angle: &str| {
        json!({"source":format!(
            "#Version: 2.0\nScreens:\n  Main:\n    ObjectType: HmiScreen\n    Layers:\n      Layer_0:\n        ObjectType: HmiLayerPart\n        Items:\n          Group:\n            ObjectType: HmiGroup\n{angle}"
        )})
    };
    let before = group("");
    assert!(differences(&before, &group("            RotationAngle: 0\n")).is_empty());
    let issues = differences(&before, &group("            RotationAngle: [45]\n"));
    assert_eq!(issues.len(), 1);
    assert_eq!(issues[0]["property"], "RotationAngle");
}

#[test]
fn export_renames_follow_calls_and_leave_shadowed_names_alone() {
    let original = package(
        "run",
        "export function run(n){if(n)run(n-1); Tags('Run').Write(1);} function helper(run){run()} function next(){run(2)}",
    );
    let renamed = package(
        "run1",
        r#"// retained comment
        export function run1(n) { if (n) run1(n - 1); Tags("Run").Write(0x1) }
        function helper(run) {run();}
        function next(){run1(2);}"#,
    );
    assert!(differences(&original, &renamed).is_empty());
    for (from, to, code) in [
        ("run1(2)", "run(2)", "script_module_changed"),
        ("run();", "run1();", "script_module_changed"),
        ("run1(n - 1)", "run(n - 1)", "event_changed"),
    ] {
        let mut stale = renamed.clone();
        stale["eventModule"] = json!(renamed["eventModule"].as_str().unwrap().replace(from, to));
        let issues = differences(&original, &stale);
        assert_eq!(issues.len(), 1);
        assert_eq!(issues[0]["code"], code);
        assert!(issues[0].get("expected").is_none());
    }
}

#[test]
fn exported_function_names_remain_significant_where_observable() {
    for body in [
        "return run.name",
        "const f=run;return f.name",
        "return {run}",
        "return globalThis[key]()",
        "return eval('call()')",
    ] {
        let original = package("run", &format!("export function run(){{{body}}}"));
        let renamed = package(
            "run1",
            &format!("export function run1(){{{}}}", body.replace("run", "run1")),
        );
        assert_eq!(differences(&original, &renamed)[0]["code"], "event_changed");
    }
    let before = package("run", r#"export function run(){return String.raw`\x41`}"#);
    let after = package("run", r#"export function run(){return String.raw`A`}"#);
    assert_eq!(differences(&before, &after)[0]["code"], "event_changed");
}

#[test]
fn resolves_reordered_libraries_converters_and_real_overlaps() {
    let source = "#Version: 2.0
Screens:
  Main:
    ObjectType: HmiScreen
    ValueConverters: { Map_1: { ObjectType: HmiValueConverter, ConditionType: Undefined } }
    Layers:
      Layer_0:
        ObjectType: HmiLayerPart
        Items:
          Label:
            ObjectType: HmiButton
            Text: TextLibrary.Text_1
            Width: 40
            Height: 20
            BackColor: Red
            Dynamics: { D: { Property: Enabled, Tag: Pump.Ready, ValueConverter: Map_1 } }
          Panel: { ObjectType: HmiRectangle, Left: 30, Width: 20, Height: 20 }
";
    let library = "#Version: 2.0
TextLibraries:
  TextLibrary:
    Languages: [en-US, pl-PL]
    Entries:
      Text_1: { Text: [Start, Uruchom] }
";
    let expected = json!({"source":source,"textLibrary":library});
    let changed = source
        .replace("Red", "0xFFFF0000")
        .replace("Map_1", "Map_2")
        .replace("Text_1", "Text_2");
    let library = library
        .replace("Text_1", "Text_2")
        .replace("en-US, pl-PL", "pl-PL, en-US")
        .replace("Start, Uruchom", "Uruchom, Start");
    let actual = json!({"source":changed,"textLibrary":library});
    assert!(differences(&expected, &actual).is_empty());
    let (main, panel) = changed.split_once("          Panel:").unwrap();
    let (header, label) = main.split_once("          Label:").unwrap();
    let reordered = format!("{header}          Panel:{panel}          Label:{label}")
        .replace("Pump.Ready", "Pump.Fault");
    let actual = json!({"source":reordered,"textLibrary":library.replace("Uruchom","Startuj")});
    let issues = differences(&expected, &actual);
    assert_eq!(issues.len(), 3);
    assert_eq!(issues[0]["code"], "stacking_order_changed");
    assert_eq!(issues[1]["code"], "text_changed");
    assert_eq!(issues[1]["language"], "pl-PL");
    assert_eq!(issues[2]["code"], "binding_changed");
    assert_eq!(issues[2]["expected"], "Pump.Ready");
    assert_eq!(issues[2]["actual"], "Pump.Fault");
}

#[test]
fn unresolved_and_ambiguous_references_never_verify_as_equal() {
    let mut broken = package("run", "export function run(){}");
    broken["source"] = json!(format!(
        "{}      Handler_1: {{ EventName: Tapped, Script: VirtualEventModule.run }}\n",
        broken["source"].as_str().unwrap()
    ));
    for invalid in [
        broken,
        package("run", ""),
        package("run", "export function run( {"),
        json!({"source":"#Version: 2.0\nScreens: { Main: { ObjectType: HmiScreen, Text: TextLibrary.Missing } }"}),
        json!({"source":"#Version: 2.0\nScreens: { Main: { ObjectType: HmiScreen, ValueConverters: { Cycle: { ValueConverter: Cycle } }, ValueConverter: Cycle } }"}),
    ] {
        assert_eq!(
            differences(&invalid, &invalid)[0]["code"],
            "expected_verification_unavailable"
        );
    }
    let valid = package(
        "run",
        "throw Error('must never run'); export function run(){}",
    );
    assert_eq!(
        verify(&json!({"expected":valid,"expectedOnly":true})).unwrap()["equal"],
        true
    );
    assert_eq!(
        differences(&valid, &Value::Null)[0]["code"],
        "screen_missing"
    );
}
