//! Offline CLI contracts for a fresh export and an unapproved desktop review.
#[path = "import_plan/lab.rs"]
mod lab;
mod support;

use deifinu::hash::sha256_hex;
use lab::*;
use serde_json::{Value, json};
use std::fs;

#[test]
fn unchanged_screens_are_omitted_unless_explicitly_selected() {
    let lab = Lab::new(true);
    let implicit = lab.plan("all.json", &[], &["no_screens_to_import"]);
    assert_eq!(implicit["screens"], json!([]));
    assert_eq!(implicit["diagnostics"][0]["code"], "no_screens_to_import");
    assert_eq!(implicit["canApprove"], false);

    let selected = lab.plan("selected.json", &[SCREEN], &["screen_unchanged"]);
    let row = &selected["screens"][0];
    assert_eq!(row["action"], "blocked");
    assert_eq!(row["edited"], row["baseline"]);
    assert_eq!(row["target"], row["baseline"]);
    assert_eq!(row["diagnostics"][0]["sourcePath"], SCREEN);
    assert_eq!(selected["canApprove"], false);
    assert_ne!(selected["planId"], implicit["planId"]);
}

#[test]
fn replacement_warning_is_a_successful_review_but_never_grants_replace() {
    let lab = Lab::new(true);
    let edited = SCREEN_BYTES.replace("320", "400");
    lab.edit(SCREEN, &edited);
    let plan = lab.plan("all.json", &[], &[REPLACE]);
    assert_eq!(plan["canApprove"], false);
    assert!(plan.get("assets").is_none());
    let row = &plan["screens"][0];
    assert_eq!(row["action"], "blocked");
    assert_eq!(row["edited"]["name"], "Test");
    assert_eq!(row["edited"]["sourcePath"], SCREEN);
    assert_eq!(
        row["edited"]["files"],
        json!({
            "screen": sha256_hex(edited.as_bytes()), "textLibrary": null, "fontLibrary": null,
            "eventModule": null, "triggerModule": null,
        })
    );
    assert_eq!(
        row["baseline"]["files"]["screen"],
        sha256_hex(SCREEN_BYTES.as_bytes())
    );
    assert_eq!(row["target"], row["baseline"]);
    assert_eq!(row["changedTargetFiles"], json!([]));
    assert_eq!(
        row["diagnostics"],
        json!([{
            "code": REPLACE, "sourcePath": SCREEN,
            "message": "Choose Replace for this existing screen to proceed."
        }])
    );
    // Selector spelling and the review file destination do not affect the identity.
    assert_eq!(lab.plan("name.json", &["Test"], &[REPLACE]), plan);
    assert_eq!(
        lab.plan("path.json", &[&format!("source/{SCREEN}")], &[REPLACE]),
        plan
    );
}

#[test]
fn fresh_companion_changes_and_missing_screens_block_replacement() {
    let lab = Lab::new(true);
    lab.edit(SCREEN, &SCREEN_BYTES.replace("320", "400"));
    let module = SCREEN.replace(".hmi.yml", ".VirtualEventModule.hmi.js");
    lab.export(&module, "// fresh\n");
    let plan = lab.plan("changed.json", &[], &["target_screen_changed"]);
    let row = &plan["screens"][0];
    assert_eq!(row["action"], "blocked");
    assert_eq!(row["changedTargetFiles"], json!([module]));
    assert_eq!(
        row["target"]["files"]["eventModule"],
        sha256_hex(b"// fresh\n")
    );

    fs::remove_file(lab.path(EXPORT).join(module)).unwrap();
    fs::remove_file(lab.path(EXPORT).join(SCREEN)).unwrap();
    let missing = lab.plan("missing.json", &[], &["target_screen_missing"]);
    assert!(missing["screens"][0]["target"].is_null());
    assert_ne!(missing["planId"], plan["planId"]);
    lab.export(
        "Station/Panel/Screens/Other/Test.screen.hmi.yml",
        SCREEN_BYTES,
    );
    lab.plan("moved.json", &[], &["target_screen_collision"]);
    lab.export(SCREEN, SCREEN_BYTES);
    lab.plan("ambiguous.json", &[], &["target_name_ambiguous"]);
}

#[test]
fn mixed_reviews_compare_tag_rows_and_script_bytes_and_only_selected_screens() {
    let lab = Lab::new(true);
    lab.edit(SCREEN, &SCREEN_BYTES.replace("320", "400"));
    lab.edit(TABLE, &TAG_BYTES.replace("17", "23"));
    let script = SCRIPT_BYTES.replace("17", "23");
    lab.edit(SCRIPT, &script);
    let mixed = lab.plan("mixed.json", &[], &[REPLACE, MERGE, MERGE]);
    assert_eq!(mixed["canApprove"], false);
    let tags = &mixed["assets"][0];
    assert_eq!(tags["action"], "blocked");
    assert_eq!(tags["edited"]["kind"], "tags");
    assert_eq!(tags["edited"]["sourcePath"], TABLE);
    assert_eq!(tags["changes"], json!(["Update Keep"]));
    let module = &mixed["assets"][1];
    assert_eq!(module["action"], "blocked");
    assert_eq!(module["edited"]["kind"], "script");
    assert_eq!(module["edited"]["sourcePath"], META);
    assert_eq!(module["edited"]["files"][0]["path"], META);
    assert_eq!(
        module["edited"]["files"][1],
        json!({
            "path": SCRIPT, "sha256": sha256_hex(script.as_bytes())
        })
    );
    assert_eq!(
        module["changes"],
        json!(["-   return 17;", "+   return 23;"])
    );
    assert_eq!(module["baseline"], module["target"]);

    lab.export(TABLE, &TAG_BYTES.replace("17", "19"));
    let tag_stale = lab.plan(
        "tag-stale.json",
        &[],
        &[REPLACE, "target_tag_changed", MERGE],
    );
    assert_ne!(tag_stale["planId"], mixed["planId"]);
    lab.export(SCREEN, &format!("{SCREEN_BYTES}# fresh target change\n"));
    lab.export(SCRIPT, &format!("{SCRIPT_BYTES}// target change\n"));
    let stale = lab.plan(
        "stale.json",
        &[],
        &[
            "target_screen_changed",
            "target_tag_changed",
            "target_script_changed",
        ],
    );
    assert_eq!(stale["screens"][0]["changedTargetFiles"], json!([SCREEN]));
    assert_ne!(stale["planId"], mixed["planId"]);

    lab.export(SCREEN, SCREEN_BYTES);
    lab.edit(
        ALPHA,
        &SCREEN_BYTES
            .replace("Test:", "Alpha:")
            .replace("320", "600"),
    );
    let selected = lab.plan("selected.json", &["Test", "Alpha"], &[REPLACE, REPLACE]);
    assert!(selected.get("assets").is_none());
    assert_eq!(selected["screens"][0]["edited"]["sourcePath"], ALPHA);
    assert_eq!(selected["screens"][1]["edited"]["sourcePath"], SCREEN);
}

#[test]
fn tag_only_review_preserves_unedited_target_rows_and_blocks_unsupported_changes() {
    let lab = Lab::new(true);
    lab.edit(TABLE, &TAG_BYTES.replace("17", "23"));
    lab.export(TABLE, &TAG_BYTES.replace("True", "False"));
    let plan = lab.plan("tags.json", &[], &[MERGE]);
    assert_eq!(plan["screens"], json!([]));
    let tags = &plan["assets"][0];
    assert_ne!(tags["target"], tags["baseline"]);
    assert_eq!(tags["changes"], json!(["Update Keep"]));
    lab.export(TABLE, TAG_BYTES);
    lab.edit(TABLE, &TAG_BYTES.replace("        InitialValue: 17\n", ""));
    lab.plan("clear.json", &[], &["unsupported_tag_change"]);
    lab.edit(
        TABLE,
        &TAG_BYTES
            .replace("17", "23")
            .replace("DataType: DInt", "DataType: DInt\n        Connection: PLC"),
    );
    lab.plan("binding.json", &[], &["unsupported_tag_change"]);
}

#[test]
fn draft_review_proposes_creation_only_until_a_target_name_collision() {
    let lab = Lab::new(false);
    lab.apply(json!([{"op":"createScreen","name":"Draft","width":640,"height":360}]));
    let draft = lab.plan("draft.json", &[], &[]);
    let row = &draft["screens"][0];
    let path = "Station/Panel/Screens/Draft.screen.hmi.yml";
    assert_eq!(row["edited"]["sourcePath"], path);
    assert_eq!(row["action"], "create");
    assert_eq!(row["baseline"], Value::Null);
    assert_eq!(row["target"], Value::Null);
    assert_eq!(draft["canApprove"], true);
    lab.export("Screens/Test.screen.hmi.yml", SCREEN_BYTES);
    let root = lab.plan_for_device(".", "root.json", &[], &[]);
    assert_eq!(
        root["screens"][0]["edited"]["sourcePath"],
        "Screens/Draft.screen.hmi.yml"
    );
    assert_eq!(root["screens"][0]["action"], "create");
    assert_ne!(root["planId"], draft["planId"]);
    lab.export(path, &SCREEN_BYTES.replace("Test:", "Draft:"));
    let collided = lab.plan("collision.json", &[], &["target_missing_baseline"]);
    assert_eq!(collided["screens"][0]["action"], "blocked");
    assert_eq!(collided["canApprove"], false);
}

#[test]
fn new_assets_produce_create_rows_without_a_screen_selection() {
    let lab = Lab::new(false);
    let path = "source/Station/Panel/HMI tags/NewTags.hmi.yml";
    lab.apply(json!([
        {"op":"createTagTable","path":path},
        {"op":"upsertInternalTags","path":path,
            "rows":[{"name":"FreshCount","dataType":"DInt","initialValue":"301"}]},
        {"op":"createGlobalScript","directory":"source/Station/Panel/Scripts",
            "name":"NewScript","source":"export function readProbe() { return 19; }"}
    ]));
    let plan = lab.plan("assets.json", &[], &[]);
    assert_eq!(plan["screens"], json!([]));
    assert_eq!(plan["canApprove"], true);
    let rows = plan["assets"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    for row in rows {
        assert_eq!(row["action"], "create");
        assert!(row["target"].is_null() && row["baseline"].is_null());
    }
    assert_eq!(rows[0]["changes"], json!(["Create FreshCount"]));
    assert_eq!(rows[1]["edited"]["name"], "NewScript");
    assert_eq!(
        rows[1]["changes"].as_array().unwrap().last().unwrap(),
        "+ export function readProbe() { return 19; }"
    );
}

#[test]
fn invalid_selection_target_or_baseline_never_yields_a_plan() {
    let lab = Lab::new(true);
    let out = "review.json";
    let error = "tia_plan_failed";
    lab.refusal(EXPORT, DEVICE, out, &["Missing"], "screen_not_found");
    lab.edit(SCREEN, &SCREEN_BYTES.replace("320", "400"));
    assert_eq!(
        lab.refusal(EXPORT, DEVICE, out, &["Test", SCREEN], error),
        format!("The plan has two packages for '{SCREEN}'.")
    );
    assert_eq!(
        lab.refusal(EXPORT, "station/panel", out, &[], error),
        "The export does not contain the exact requested target device path."
    );
    assert_eq!(
        lab.refusal(&format!("{PROJECT}/source"), DEVICE, out, &[], error),
        "Use a separate, complete, fresh VCI export for the target device."
    );
    lab.write(
        &format!("{PROJECT}/.editor/baseline/source/{SCREEN}"),
        &format!("{SCREEN_BYTES}# drift\n"),
    );
    assert_eq!(
        lab.refusal(EXPORT, DEVICE, out, &[], error),
        format!("The captured baseline for '{SCREEN}' was modified.")
    );
}

#[test]
fn proposal_publication_refuses_overwrites_and_paths_inside_inputs_or_vci_workspaces() {
    let lab = Lab::new(true);
    lab.edit(SCREEN, &SCREEN_BYTES.replace("320", "400"));
    let refuse = |out: &str| lab.refusal(EXPORT, DEVICE, out, &[], "tia_plan_failed");
    lab.write("review.json", "existing output\n");
    assert_eq!(
        refuse("review.json"),
        format!(
            "The file '{}' already exists.",
            lab.path("review.json").display()
        )
    );
    for folder in [PROJECT, EXPORT] {
        assert_eq!(
            refuse(&format!("{folder}/review.json")),
            "Choose a location outside the editable project and target export."
        );
    }
    lab.write("workspace/.vci/marker", "");
    assert_eq!(
        refuse("workspace/review.json"),
        "Choose a location outside an existing TIA VCI workspace."
    );
}
