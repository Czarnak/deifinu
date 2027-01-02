use super::*;

const PATH: &str = "Demo/Runtime/Screens/Bench.screen.hmi.yml";
const SOURCE: &str = include_str!(
    "../../../tests/fixtures/screen-workspace/Demo/Runtime/Screens/Bench.screen.hmi.yml"
);

fn plate(left: i32, top: i32, width: i32, height: i32) -> String {
    SOURCE
        .replace("Left: 5 #", &format!("Left: {left} #"))
        .replace("Top: 5", &format!("Top: {top}"))
        .replace("Width: 294", &format!("Width: {width}"))
        .replace("Height: 476", &format!("Height: {height}"))
}

fn plan(source: &str) -> Result<(String, Vec<Value>)> {
    intake(source, "Bench", PATH)
}

fn batch(source: &str, operations: Value) -> Value {
    let result = edits::edit_screen(&json!({
        "source":source, "eventModule":"// preserve me",
        "batch":{"screen":"Bench","operations":operations}
    }))
    .unwrap();
    if result["diagnostics"] != json!([]) {
        assert_eq!(result["source"], source);
        assert_eq!(result["eventModule"], "// preserve me");
    }
    result
}

#[test]
fn batch_workspace_rolls_back_scalar_and_structural_edits_at_the_outer_edge() {
    for operation in [
        json!({"op":"moveItem","item":"Plate","left":-301}),
        json!({"op":"moveItemBy","item":"Plate","dx":302,"dy":0}),
        json!({"op":"resizeItem","item":"Plate","width":596,"height":476}),
        json!({"op":"setProperty","item":"Plate","property":"Top","value":485}),
        json!({"op":"setScreenProperties","width":100}),
        json!({"op":"addItem","type":"HmiRectangle","name":"Extra","set":{"Left":590,"Top":10,"Width":20,"Height":20}}),
    ] {
        let result = batch(
            SOURCE,
            json!([
                {"op":"moveItemBy","item":"Spare","dx":1,"dy":0}, operation
            ]),
        );
        assert_eq!(
            result["diagnostics"][0]["code"], "workspace_limit",
            "{result}"
        );
    }
    let result = batch(
        SOURCE,
        json!([
            {"op":"moveItemBy","item":"Plate","dx":400,"dy":0},
            {"op":"moveItemBy","item":"Plate","dx":-99,"dy":0}
        ]),
    );
    assert_eq!(result["diagnostics"], json!([]));
    assert_eq!(result["source"], SOURCE.replace("Left: 5 #", "Left: 306 #"));
}

#[test]
fn batch_workspace_reports_transformed_descendants_and_all_final_outliers_in_order() {
    let result = batch(
        SOURCE,
        json!([
            {"op":"moveItemBy","item":"Assembly","dx":-500,"dy":0},
            {"op":"moveItem","item":"Plate","left":307}
        ]),
    );
    let expected = ["Plate", "Indicator"].map(|item| json!({
        "severity":"error", "code":"workspace_limit", "screen":"Bench", "item":item,
        "message":format!("Layer_0 / {item} exceeds the editing workspace (X -300 to 600, Y -480 to 960)."),
        "suggestion":"Keep the whole object inside the workspace or change the screen dimensions."
    }));
    assert_eq!(result["diagnostics"], json!(expected));
}

#[test]
fn batch_workspace_preserves_only_unchanged_legacy_targets_and_geometry() {
    let source = plate(700, 5, 294, 476);
    for operation in [
        json!({"op":"moveItemBy","item":"Spare","dx":-30,"dy":0}),
        json!({"op":"orderItem","item":"Plate","index":1}),
        json!({"op":"moveItem","item":"Plate","left":306}),
    ] {
        let result = batch(&source, json!([operation]));
        assert_eq!(result["diagnostics"], json!([]), "{result}");
    }
    for operation in [
        json!({"op":"copyItem","item":"Plate","name":"Copy"}),
        json!({"op":"renameItem","item":"Plate","name":"Renamed"}),
        json!({"op":"moveItemBy","item":"Plate","dx":20,"dy":0}),
        json!({"op":"setScreenProperties","height":500}),
    ] {
        let result = batch(&source, json!([operation]));
        assert_eq!(
            result["diagnostics"][0]["code"], "workspace_limit",
            "{result}"
        );
    }
    let source = SOURCE.replace("Left: 200", "Left: -300");
    let result = batch(
        &source,
        json!([{"op":"renameItem","item":"Assembly","name":"Other"}]),
    );
    assert_eq!(result["diagnostics"][0]["item"], "Indicator", "{result}");
}

#[test]
fn batch_workspace_compares_projected_points_even_if_the_box_is_identical() {
    let source = SOURCE.replace(
        "          Spare:",
        "          Line: { ObjectType: HmiLine, Left: 700, Top: 10, X1: 0, X2: 70 }\n          Spare:",
    );
    let result = batch(
        &source,
        json!([
            {"op":"setProperty","item":"Line","property":"X1","value":70},
            {"op":"setProperty","item":"Line","property":"X2","value":0}
        ]),
    );
    assert_eq!(
        result["diagnostics"][0]["code"], "workspace_limit",
        "{result}"
    );
    assert_eq!(result["diagnostics"][0]["item"], "Line");
}

#[test]
fn batch_workspace_discards_series_metadata_and_generated_companions_on_failure() {
    let result = edits::edit_screen(&json!({
        "source":SOURCE, "batch":{"screen":"Bench","operations":[
            {"op":"duplicateSeries","item":"Plate","count":1,"start":1,"padding":1,
             "dx":700,"dy":0,"namePattern":"Copy{n}","tagRules":[]},
            {"op":"setEvent","item":"Spare","event":"Tapped",
             "action":{"kind":"script","script":"return;"}}
        ]}
    }))
    .unwrap();
    assert_eq!(
        result["diagnostics"][0]["code"], "workspace_limit",
        "{result}"
    );
    assert_eq!(result["diagnostics"][0]["item"], "Copy1");
    assert_eq!(result["source"], SOURCE);
    assert!(result.get("seriesPreview").is_none());
    assert!(result.get("eventModule").is_none());
}

#[test]
fn batch_workspace_reports_unavailable_geometry_without_leaking_parser_details() {
    let issues = problems("Screens: {}", "Missing", None);
    assert_eq!(
        issues,
        [json!({
            "severity":"error", "code":"workspace_geometry_unavailable", "screen":"Missing",
            "message":"The edited screen could not be projected to check its workspace limits."
        })]
    );
}

#[test]
fn batch_workspace_uses_authored_axes_and_selected_screen_in_headerless_documents() {
    let source = SOURCE
        .replace("#Version: 2.0\n", "")
        .replace("Screens:", "Screens:\n  Other: { ObjectType: HmiScreen }")
        .replace("Height: 480", "")
        .replace("Height: 476", "");
    let result = batch(
        &source,
        json!([{"op":"moveItem","item":"Plate","left":306,"top":-9999}]),
    );
    assert_eq!(result["diagnostics"], json!([]), "{result}");
    for left in [-301, 307] {
        let result = batch(
            &source,
            json!([{"op":"moveItem","item":"Plate","left":left}]),
        );
        assert_eq!(
            result["diagnostics"][0]["message"],
            "Layer_0 / Plate exceeds the editing workspace (X -300 to 600)."
        );
    }
}

#[test]
fn ordinary_overhangs_and_missing_dimensions_are_not_fitted_to_the_wireframe() -> Result<()> {
    for source in [
        SOURCE.to_owned(),
        plate(306, -480, 294, 476),
        SOURCE.replace("Width: 294", ""),
        plate(-700, 5, 294, 476).replace("Width: 300", ""),
    ] {
        assert_eq!(plan(&source)?, (source, vec![]));
    }
    assert_eq!(
        intake(SOURCE, "Other", PATH).unwrap_err().to_string(),
        format!("{PATH} (Other) — The source contains screen Bench.")
    );
    Ok(())
}

#[test]
fn moves_only_outliers_and_preserves_comments_scripts_and_crlf() -> Result<()> {
    let source = plate(-1000, 1000, 294, 476)
        .replace(
            "BackColor:",
            "Dynamics: { Visible: { Property: Visible, Script: Monitor } }\n            BackColor:",
        )
        .replace("\r\n", "\n")
        .replace('\n', "\r\n");
    let (edited, rows) = plan(&source)?;
    assert_eq!(
        edited,
        source
            .replace("Left: -1000", "Left: -300")
            .replace("Top: 1000", "Top: 484")
    );
    assert_eq!(
        rows,
        [json!({
            "sourcePath":PATH, "screen":"Bench", "layer":"Layer_0", "item":"Plate",
            "before":{"x":-1000,"y":1000,"width":294,"height":476},
            "after":{"x":-300,"y":484,"width":294,"height":476},
            "sides":["left","bottom"], "becameVisible":false, "overlaps":[]
        })]
    );
    assert_eq!(plan(&edited)?, (edited, vec![]));
    Ok(())
}

#[test]
fn group_envelopes_and_absolute_rotations_use_authored_movement_axes() -> Result<()> {
    let source = SOURCE.replace("Left: 200", "Left: -300");
    let (edited, rows) = plan(&source)?;
    assert_eq!(edited, source.replace("Left: -300", "Left: -295"));
    assert_eq!(rows[0]["item"], "Assembly");
    assert_eq!(rows[0]["before"]["x"], -305);
    assert_eq!(rows[0]["before"]["width"], 65);
    assert_eq!(rows[0]["after"]["x"], -300);

    let source = plate(5, 300, 40, 30).replace(
        "BackColor: 0xFF2266AA",
        "RotationAngle: 90\n            RotationCenterPlacement: AbsoluteToContainer",
    );
    assert_eq!(plan(&source)?.0, source.replace("Top: 300", "Top: 270"));
    Ok(())
}

#[test]
fn visibility_and_overlaps_compare_whole_snapshots_in_both_directions() -> Result<()> {
    let source = plate(650, 100, 400, 50);
    let (_, rows) = plan(&source)?;
    assert_eq!(rows[0]["becameVisible"], true);
    assert_eq!(rows[0]["overlaps"], json!(["Assembly"]));
    let hidden = source.replace("BackColor:", "Visible: False\n            BackColor:");
    assert_eq!(plan(&hidden)?.1[0]["becameVisible"], false);
    let moving = plate(-700, -50, 294, 476).replace("Left: -120", "Left: -900");
    let (_, rows) = plan(&moving)?;
    assert_eq!(rows[0]["overlaps"], json!(["Spare"]));
    assert_eq!(rows[1]["overlaps"], json!(["Plate"]));
    let existing = plate(-320, -50, 294, 476);
    assert_eq!(plan(&existing)?.1[0]["overlaps"], json!([]));
    Ok(())
}

#[test]
fn newly_visible_children_and_zero_height_line_collisions_are_reported() -> Result<()> {
    let group = SOURCE
        .replace("Left: 200", "Left: -301")
        .replace("Width: 60", "Width: 400")
        .replace("Left: -10", "Left: 350")
        .replace(
            "              Indicator:",
            "              Other: { ObjectType: HmiRectangle, Left: 281, Top: 10, Width: 20, Height: 20 }\n              Indicator:",
        );
    assert_eq!(plan(&group)?.1[0]["becameVisible"], true);
    let line = plate(700, 100, 100, 100).replace(
        "          Spare:",
        "          Line: { ObjectType: HmiLine, Left: 510, Top: 150, X2: 70 }\n          Spare:",
    );
    assert_eq!(plan(&line)?.1[0]["overlaps"], json!(["Line"]));
    Ok(())
}

#[test]
fn incomplete_outliers_cannot_hide_behind_another_successful_move() {
    let source = plate(700, 5, 294, 476)
        .replace("Left: -120", "Left: -500")
        .replace("Width: 80", "");
    assert_eq!(
        plan(&source).unwrap_err().to_string(),
        format!(
            "{PATH} (Bench) — Spare — Layer_0 / Spare exceeds the editing workspace (X -300 to 600, Y -480 to 960)."
        )
    );
}

#[test]
fn structural_moves_require_string_screen_and_layer_keys() -> Result<()> {
    let source = plate(700, 5, 294, 476);
    for key in ["123", "true"] {
        let screen = source.replace("Bench:", &format!("{key}:"));
        assert_eq!(
            intake(&screen, key, PATH).unwrap_err().to_string(),
            format!("{PATH} ({key}) — Plate — No screen with this name exists in the source file.")
        );
        let layer = source.replace("Layer_0:", &format!("{key}:"));
        assert_eq!(
            plan(&layer).unwrap_err().to_string(),
            format!("{PATH} (Bench) — Plate — No item named Plate exists in this location.")
        );
        let quoted = source
            .replace("Bench:", &format!("'{key}':"))
            .replace("Layer_0:", &format!("\"{key}\":"));
        let (edited, rows) = intake(&quoted, key, PATH)?;
        assert_eq!(edited, quoted.replace("Left: 700", "Left: 306"));
        assert_eq!(rows[0]["layer"], key);
        assert_eq!(rows[0]["screen"], key);
    }

    // The structural editor skips typed sibling layers, including their items.
    let sibling = source.replace(
        "      Layer_0:",
        "      123: { ObjectType: HmiLayerPart, Items: { true: { ObjectType: HmiRectangle } } }\n      Layer_0:",
    );
    assert_eq!(plan(&sibling)?.0, sibling.replace("Left: 700", "Left: 306"));
    Ok(())
}

#[test]
fn structural_moves_require_string_item_keys_even_when_the_projection_keeps_the_spelling()
-> Result<()> {
    let source = plate(700, 5, 294, 476);
    for key in ["true", "123", "null", "0xFA", "+123", "1.5e2"] {
        let invalid = source.replace("Plate:", &format!("{key}:"));
        assert_eq!(
            plan(&invalid).unwrap_err().to_string(),
            format!("{PATH} (Bench) — {key} — A screen item is not a named object mapping.")
        );
        let quoted = source.replace("Plate:", &format!("'{key}':"));
        let (edited, rows) = plan(&quoted)?;
        assert_eq!(edited, quoted.replace("Left: 700", "Left: 306"));
        assert_eq!(rows[0]["item"], key);
    }

    // The structural editor indexes every group before applying the first move.
    let nested = source.replace("Indicator:", "false:");
    assert_eq!(
        plan(&nested).unwrap_err().to_string(),
        format!("{PATH} (Bench) — Plate — A screen item is not a named object mapping.")
    );
    let untouched = SOURCE.replace("Plate:", "true:");
    assert_eq!(plan(&untouched)?, (untouched, vec![]));
    Ok(())
}

#[test]
fn refuses_unsafe_moves_with_the_source_screen_and_affected_item() {
    let source = plate(700, 5, 294, 476);
    for (input, message) in [
        (
            source.replace("Width: 294", ""),
            "Plate cannot be moved with incomplete geometry.",
        ),
        (
            source.replace("Indicator:", "Plate:"),
            "Plate is ambiguous in layer Layer_0.",
        ),
        (
            source.replace(
                "BackColor:",
                "Dynamics: { Track: { Property: Left } }\n            BackColor:",
            ),
            "Plate has a dynamic Left binding.",
        ),
        (
            source.replace(
                "BackColor:",
                "Dynamics: { RotationAngle: {} }\n            BackColor:",
            ),
            "Plate has a dynamic RotationAngle binding.",
        ),
        (
            source.replacen("HmiRectangle", "HmiUnknownControl", 1),
            "Plate has an unsupported object type or group structure.",
        ),
        (
            source.replacen(
                "HmiRectangle",
                "HmiCircle\n            CenterX: 700\n            Radius: 10",
                1,
            ),
            "Plate has incomplete centered geometry.",
        ),
        (
            plate(5, 5, 901, 476),
            "Plate cannot fit inside the target area with a whole-pixel translation.",
        ),
        (
            SOURCE
                .replace("Left: 200", "Left: -301")
                .replace("RotationAngle: 90", "Dynamics: { Points: {} }"),
            "Indicator has a dynamic Points binding.",
        ),
    ] {
        assert_eq!(
            plan(&input).unwrap_err().to_string(),
            format!("{PATH} (Bench) — {message}")
        );
    }
}
