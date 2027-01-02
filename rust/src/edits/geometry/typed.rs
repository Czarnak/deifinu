use super::*;

fn normalize(kind: &str, property: &Value, value: &Value, before: &Value) -> Option<Value> {
    let name = text(&property["name"]);
    if name == "ProcessValue" && matches!(kind, "HmiSlider" | "HmiBar") {
        if value == "" {
            return Some(value.clone());
        }
        let n = number(value)?;
        return Some(json!(value.as_str().map_or_else(
            || super::super::yaml::js_number(n),
            |s| s.trim().to_owned()
        )));
    }
    let choices = array(&property["choices"]["values"]);
    let valid = match text(&property["kind"]) {
        "integer" | "number" => {
            let n = value.as_f64()?;
            if property["kind"] == "integer" {
                integer(n)?;
            }
            let range = &property["range"];
            range["minimum"].as_f64().is_none_or(|m| n >= m)
                && range["maximum"].as_f64().is_none_or(|m| n <= m)
                && match name {
                    "Radius" | "RadiusX" | "RadiusY" => n > 0.,
                    "Width" | "Height" => {
                        if point_shape(kind) {
                            n >= 0.
                        } else {
                            n >= 1.
                        }
                    }
                    _ => true,
                }
        }
        "boolean" => value.is_boolean(),
        "choice" => choices.contains(value),
        "flags" => return flags(choices, value.as_str()?).map(Value::String),
        "color" => {
            let next = color(value)?;
            return Some(if color(before).as_ref() == Some(&next) {
                before.clone()
            } else {
                Value::String(next)
            });
        }
        "reference" => valid_reference(name, value.as_str()?),
        "text" => value.is_string(),
        "value" => value.is_string() || value.is_boolean() || value.is_number(),
        _ => false,
    };
    valid.then(|| value.clone())
}

fn bound(item: &Value, path: &[&str]) -> bool {
    let mut keys = BTreeSet::new();
    for (i, key) in path.iter().enumerate() {
        keys.insert((*key).to_owned());
        keys.insert(path[..=i].join("."));
    }
    let mut owner = item;
    for segment in path {
        if keys.iter().any(|key| dynamic(owner, key)) {
            return true;
        }
        owner = &owner[*segment];
    }
    false
}

pub(super) fn apply(item: &mut Value, op: &Value) -> Result<()> {
    let kind = text(&item["ObjectType"]);
    let path: Vec<_> = array(&op["path"]).iter().map(text).collect();
    let label = path.join(".");
    let error = |code: &str, message: String| issue(code, message, Some(&label));
    let unsupported = || {
        error(
            "unsupported_typed_property",
            format!("{label} is not an editable catalogue property on {kind}."),
        )
    };
    let key = *path.last().ok_or_else(unsupported)?;
    let choice =
        matches!(&path[..], ["SelectionItems", _, "IsSelected"]) && kind == "HmiCheckBoxGroup";
    let selection = json!({"name":"IsSelected","kind":"boolean"});
    let property = if choice {
        &selection
    } else {
        array(&catalogue(kind).ok_or_else(unsupported)?["properties"])
            .iter()
            .find(|p| p["vciPath"] == op["path"])
            .ok_or_else(unsupported)?
    };
    let allowed = match text(&property["kind"]) {
        "reference" => matches!(
            key,
            "Graphic" | "AlternateGraphic" | "Screen" | "ContainedType"
        ),
        "integer" | "number" | "boolean" | "color" | "choice" | "flags" | "text" | "value" => {
            !matches!(key, "Text" | "AlternateText")
        }
        _ => false,
    };
    ensure!(allowed, unsupported());
    ensure!(
        !bound(item, &path),
        error(
            "dynamic_property",
            format!("{label} has a dynamic binding. Edit the binding to change its runtime value.")
        )
    );
    let owner = match path.as_slice() {
        ["SelectionItems", name, _] if choice => {
            let row = &item["SelectionItems"][*name];
            ensure!(
                row["ObjectType"] == "HmiSelectionItemPart",
                issue(
                    "invalid_checkbox_choice",
                    "Choose an existing checkbox selection item.",
                    Some("SelectionItems")
                )
            );
            row
        }
        ["Content", _] => {
            ensure!(
                item.get("Content").is_none() || item["Content"]["ObjectType"] == "HmiContentPart",
                error(
                    "invalid_property_structure",
                    "Content does not contain a valid HmiContentPart mapping.".into()
                )
            );
            &item["Content"]
        }
        [_] => &*item,
        _ => return Err(unsupported()),
    };
    let before = &owner[key];
    ensure!(
        !before.is_array() && !before.is_object(),
        error(
            "invalid_property_structure",
            format!("{label} does not contain a scalar value in the export.")
        )
    );
    let value = normalize(kind, property, &op["value"], before).ok_or_else(|| {
        error(
            "invalid_typed_property",
            format!(
                "{label} does not accept that {} value.",
                text(&property["kind"])
            ),
        )
    })?;
    if choice {
        item["SelectionItems"][path[1]][key] = value;
    } else if path.len() == 2 {
        if item.get("Content").is_none() {
            item["Content"] = json!({"ObjectType":"HmiContentPart"});
        }
        item["Content"][key] = value;
    } else {
        item[key] = value;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checkbox_choice_keys_preserve_yaml_types_for_values_and_text() {
        let screen = "Screens:
  Demo:
    ObjectType: HmiScreen
    Layers:
      Main:
        ObjectType: HmiLayerPart
        Items:
          Check:
            ObjectType: HmiCheckBoxGroup
            SelectionItems: { 123: { ObjectType: HmiSelectionItemPart, IsSelected: false } }
";
        for op in [
            json!({"op":"setTypedProperty","item":"Check","path":["SelectionItems","123","IsSelected"],"value":true}),
            json!({"op":"setItemTexts","item":"Check","selectionItem":"123","values":{"en-US":"Ready"}}),
        ] {
            let run = |source: &str| {
                crate::edits::edit_screen(&json!({
                    "source":source, "projectLanguages":["en-US"],
                    "batch":{"screen":"Demo","operations":[op]}
                }))
                .unwrap()
            };
            let invalid = run(screen);
            assert_eq!(invalid["diagnostics"][0]["code"], "invalid_checkbox_choice");
            assert_eq!(invalid["diagnostics"][0]["property"], "SelectionItems");
            assert_eq!(invalid["source"], screen);
            assert!(invalid.get("textLibrary").is_none());
            let valid = run(&screen.replace(" 123:", " '123':"));
            assert_eq!(valid["diagnostics"], json!([]));
            let updated = valid["source"].as_str().unwrap();
            assert!(updated.contains("'123':"));
            if op["op"] == "setTypedProperty" {
                assert!(updated.contains("IsSelected: true"));
            } else {
                assert!(valid["textLibrary"].as_str().unwrap().contains("Ready"));
            }
        }
    }

    #[test]
    fn numeric_control_values_use_javascript_number_spelling_and_keep_supplied_strings() {
        for (number, expected) in [
            (json!(1e-7), "1e-7"),
            (json!(1e-6), "0.000001"),
            (json!(1e20), "100000000000000000000"),
            (json!(1e21), "1e+21"),
            (json!(-0.0), "0"),
            (json!("  0.00000010 "), "0.00000010"),
        ] {
            let mut item = json!({"ObjectType":"HmiSlider"});
            apply(&mut item, &json!({"path":["ProcessValue"],"value":number})).unwrap();
            assert_eq!(item["ProcessValue"], expected);
        }
    }
}
