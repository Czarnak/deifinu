//! Both offline verification modes must compare saved data without changing it.
#[path = "verify/fixture.rs"]
mod fixture;
mod support;

use fixture::*;
use serde_json::{Value, json};
use std::fs;

const REFUSED: &[&str] = &["tia_verify_failed"];

#[test]
fn direct_comparison_ignores_formatting_and_reports_item_property_drift() {
    let lab = Fixture::new();
    let reordered = SCREEN_TEXT.replace(
        "    Width: 320\n    Height: 240",
        "    Height: 240\n    Width: 320",
    );
    lab.write(
        FRESH,
        SCREEN,
        &format!("\u{feff}{}", reordered.replace('\n', "\r\n")),
    );
    let result = lab.run("--actual", &[]);
    let name = "Test.screen.hmi.yml";
    assert_eq!(
        result["data"],
        json!({"screens":[{"name":"Test","sourcePath":name,"equal":true}]})
    );
    lab.write(
        FRESH,
        SCREEN,
        &SCREEN_TEXT.replace("Width: 90", "Width: 95"),
    );
    let drift = lab.run("--actual", &["property_changed"]);
    assert_eq!(drift["data"]["screens"][0]["equal"], false);
    assert_eq!(
        drift["diagnostics"],
        json!([{
            "code":"property_changed", "message":"Property Width is changed.", "screen":"Test",
            "sourcePath":name, "path":"Screen.Layers.Layer_0.Items.Button.Width", "item":"Button",
            "property":"Width", "language":null, "expected":90, "actual":95, "severity":"error"
        }])
    );
    fs::remove_file(lab.root.join(FRESH).join(SCREEN)).unwrap();
    lab.run("--actual", &["screen_missing"]);
    lab.write(FRESH, SCREEN, SCREEN_TEXT);
    fs::remove_file(lab.root.join(APPROVED).join(SCREEN)).unwrap();
    lab.run("--actual", REFUSED);
}

#[test]
fn handoff_reports_ordered_screen_tag_and_script_results_for_fresh_exports() {
    let lab = Fixture::new();
    lab.handoff(true);
    let summary = |screen: bool, tags: bool, script: bool| {
        json!({
            "screens":[{"name":"Test", "sourcePath":SCREEN, "equal":screen}],
            "assets":[
                {"name":"Probe", "sourcePath":TABLE, "kind":"tags", "equal":tags},
                {"name":"Probe", "sourcePath":META, "kind":"script", "equal":script}
            ]
        })
    };
    let fresh = TAGS.replace("17", "23");
    lab.write(
        FRESH,
        TABLE,
        &fresh.replace("InitialValue: 23", "StartValue: 23"),
    );
    let generated = format!("{MARKER}{MARKER}{}", JS.replace("17", "23"));
    lab.write(FRESH, SCRIPT, &generated.replace('\n', "\r\n"));
    assert_eq!(lab.run(FRESH, &[])["data"], summary(true, true, true));

    lab.write(FRESH, TABLE, &fresh.replace("True", "False"));
    let omitted = lab.run(FRESH, &["fresh_omitted_tag_changed"]);
    assert_eq!(omitted["diagnostics"][0]["item"], "Omit");
    assert_eq!(omitted["data"], summary(true, false, true));

    lab.write(
        FRESH,
        SCREEN,
        &SCREEN_TEXT.replace("Width: 90", "Width: 95"),
    );
    lab.write(FRESH, TABLE, TAGS);
    lab.write(FRESH, SCRIPT, JS);
    let drift = lab.run(
        FRESH,
        &[
            "property_changed",
            "fresh_tag_property_changed",
            "fresh_script_source_changed",
        ],
    );
    assert_eq!(drift["data"], summary(false, false, false));
    let diagnostics = &drift["diagnostics"];
    assert_eq!(diagnostics[0]["sourcePath"], SCREEN);
    assert_eq!(diagnostics[1]["item"], "Keep");
    assert_eq!(diagnostics[1]["property"], "InitialValue");
    assert_eq!(diagnostics[2]["sourcePath"], SCRIPT);
}

#[test]
fn handoff_matches_only_the_expected_device_and_requires_a_unique_screen_path() {
    let lab = Fixture::new();
    let plan = lab.handoff(false);
    fs::write(lab.root.join(PLAN), format!("\u{feff}{plan}")).unwrap();
    lab.write(FRESH, "Elsewhere/Screens/Test.screen.hmi.yml", SCREEN_TEXT);
    let result = lab.run(FRESH, &[]);
    assert_eq!(
        result["data"],
        json!({"screens":[{"name":"Test","sourcePath":SCREEN,"equal":true}]})
    );
    let moved = "Station/Panel/Screens/Other/Test.screen.hmi.yml";
    lab.write(FRESH, moved, SCREEN_TEXT);
    lab.run(FRESH, &["fresh_screen_ambiguous"]);
    fs::remove_file(lab.root.join(FRESH).join(SCREEN)).unwrap();
    lab.run(FRESH, &["fresh_screen_path_changed"]);
    fs::remove_file(lab.root.join(FRESH).join(moved)).unwrap();
    lab.run(FRESH, &["screen_missing"]);
}

#[test]
fn modified_evidence_fails_before_reporting_fresh_differences() {
    let lab = Fixture::new();
    lab.handoff(true);
    for (folder, path) in [(APPROVED, SCREEN), (APPROVED, SCRIPT), (BACKUP, TABLE)] {
        let file = lab.root.join(folder).join(path);
        let original = fs::read(&file).unwrap();
        fs::write(&file, [original.as_slice(), b"\n"].concat()).unwrap();
        let result = lab.run(FRESH, REFUSED);
        assert!(
            result["diagnostics"][0]["message"]
                .as_str()
                .unwrap()
                .contains(path)
        );
        fs::write(file, original).unwrap();
    }
    lab.write(
        APPROVED,
        &SCREEN.replace(".hmi.yml", ".VirtualEventModule.hmi.js"),
        "// extra\n",
    );
    lab.run(FRESH, REFUSED);
}

#[test]
fn verification_refuses_overlapping_inputs_and_invalid_or_unapproved_plans() {
    let lab = Fixture::new();
    let mut plan = lab.handoff(false);
    let overlap = lab.run(APPROVED, REFUSED);
    assert_eq!(
        overlap["diagnostics"][0]["message"],
        "Use a separate fresh export, outside the approved handoff folder."
    );
    let file = lab.root.join(PLAN);
    let duplicate = plan
        .to_string()
        .replacen(r#""files":{"#, r#""files":{"screen":"bad","#, 1);
    fs::write(&file, duplicate).unwrap();
    lab.run(FRESH, REFUSED);
    plan["screens"][0]["action"] = json!(1);
    fs::write(&file, plan.to_string()).unwrap();
    lab.run(FRESH, REFUSED);
    let review = json!({"version":1,"source":{"project":"Demo.deifinu","export":FRESH,
        "device":"Station/Panel","screens":[]},"review":plan});
    fs::write(file, review.to_string()).unwrap();
    lab.run(FRESH, REFUSED);
}

#[cfg(windows)]
#[test]
fn verification_refuses_a_verbatim_path_to_the_approved_folder() {
    let lab = Fixture::new();
    lab.handoff(false);
    let alias = fs::canonicalize(lab.root.join(APPROVED)).unwrap();
    lab.run(alias.to_str().unwrap(), REFUSED);
}

#[cfg(windows)]
#[test]
fn verification_refuses_a_plan_held_open_for_writing() {
    let lab = Fixture::new();
    lab.handoff(false);
    let writer = fs::File::options()
        .write(true)
        .open(lab.root.join(PLAN))
        .unwrap();
    lab.run(FRESH, REFUSED);
    drop(writer);
    lab.run(FRESH, &[]);
}

#[test]
fn verification_checks_ignored_extension_depth_and_required_nullable_fields() {
    let lab = Fixture::new();
    let mut plan = lab.handoff(false);
    let path = lab.root.join(PLAN);
    plan["extension"] = Value::String(r#"ignored " [[[ {"#.repeat(100));
    plan["version"] = json!("1");
    plan["canApprove"] = json!(false);
    fs::write(&path, plan.to_string()).unwrap();
    lab.run(FRESH, &[]);
    let mut nested = json!(0);
    for _ in 0..64 {
        nested = Value::Array(vec![nested]);
    }
    plan["extension"] = nested;
    fs::write(&path, plan.to_string()).unwrap();
    lab.run(FRESH, REFUSED);
    plan["extension"] = Value::Null;
    plan["screens"][0]
        .as_object_mut()
        .unwrap()
        .remove("baseline");
    fs::write(&path, plan.to_string()).unwrap();
    lab.run(FRESH, REFUSED);
}

#[test]
fn verification_refuses_a_raw_value_object_in_place_of_a_boolean() {
    let lab = Fixture::new();
    let plan = lab.handoff(false).to_string();
    // Preserve the literal object on disk without passing it through Value.
    let malformed = plan.replacen(
        r#""replaceRequested":false"#,
        r#""replaceRequested":{"$serde_json::private::RawValue":"false"}"#,
        1,
    );
    assert_ne!(malformed, plan);
    fs::write(lab.root.join(PLAN), malformed).unwrap();
    lab.run(FRESH, REFUSED);
}
