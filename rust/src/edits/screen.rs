//! Atomic screen edits. All item, library and script changes remain private
//! until the whole batch has passed validation and can be encoded again.
mod bindings;
mod clipboard;
mod localized;
mod objects;
pub(super) mod scripts;
#[cfg(test)]
mod tests;
mod validate;

use super::{catalogue, diagnostic, geometry, issue, js, yaml};
use anyhow::Result;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};
use unicode_normalization::UnicodeNormalization;

type Object = Map<String, Value>;
const MAX_SOURCE: usize = 32 * 1024 * 1024;
const FILES: [&str; 5] = [
    "source",
    "textLibrary",
    "fontLibrary",
    "eventModule",
    "triggerModule",
];

fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn name(v: &Value) -> bool {
    !text(v).trim().is_empty()
}
fn scalar(v: &Value) -> bool {
    v.is_string() || v.is_boolean() || v.is_number()
}
fn scalar_operation(op: &Value) -> bool {
    matches!(
        text(&op["op"]),
        "setScreenProperties" | "moveItem" | "setProperty" | "setText" | "bindTag"
    )
}
fn array(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn entries(v: &Value) -> impl Iterator<Item = (&String, &Value)> {
    v.as_object().into_iter().flatten()
}
fn integer(v: &Value) -> bool {
    v.as_f64()
        .is_some_and(|x| x.fract() == 0. && x >= i32::MIN as f64 && x <= i32::MAX as f64)
}
fn numeric(v: &Value) -> Option<f64> {
    v.as_f64()
        .or_else(|| text(v).trim().parse().ok())
        .filter(|n| n.is_finite())
}
fn error(code: &str, msg: impl Into<String>) -> anyhow::Error {
    issue(code, msg, None)
}
fn fail<T>(code: &str, msg: impl Into<String>) -> Result<T> {
    Err(error(code, msg))
}
fn property_error<T>(code: &str, msg: impl Into<String>, property: &str) -> Result<T> {
    Err(issue(code, msg, Some(property)))
}
fn property(kind: &str, key: &str) -> Option<&'static Value> {
    array(&catalogue(kind)?["properties"])
        .iter()
        .find(|p| matches!(array(&p["vciPath"]),[k] if k==key))
}
fn valid_name(s: &str) -> bool {
    super::check::tia_name(s).is_none()
}
fn valid_resource(key: &str, value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|s| geometry::valid_reference(key, s))
}
fn normalized(s: &str) -> String {
    s.nfc().collect::<String>().to_lowercase()
}
fn remove(parent: &mut Value, key: &str) -> Option<Value> {
    parent.as_object_mut()?.shift_remove(key)
}
fn ensure_map<'a>(parent: &'a mut Value, key: &str, code: &str) -> Result<&'a mut Object> {
    if parent.get(key).is_none() {
        parent[key] = json!({});
    }
    parent[key]
        .as_object_mut()
        .ok_or_else(|| issue(code, format!("{key} must be a mapping."), Some(key)))
}
fn scalar_count(node: &Value, reference: &str) -> usize {
    match node {
        Value::Array(values) => values.iter().map(|v| scalar_count(v, reference)).sum(),
        Value::Object(fields) => fields.values().map(|v| scalar_count(v, reference)).sum(),
        _ => usize::from(node == reference),
    }
}

struct Edit<'a> {
    input: &'a Value,
    stem: &'a str,
    output: Value,
    localized: localized::Libraries,
    keys: objects::ScreenKeys,
}

impl Edit<'_> {
    fn push(&mut self, field: &str, row: Value) {
        if self.output.get(field).is_none() {
            self.output[field] = json!([]);
        }
        self.output[field].as_array_mut().unwrap().push(row);
    }
    fn apply(
        &mut self,
        screen: &mut Value,
        op: &Value,
        items: &[objects::Item],
        document: &Value,
    ) -> Result<()> {
        let action = text(&op["op"]);
        if matches!(
            action,
            "addItem" | "createLayer" | "setLayerVisibility" | "groupItems"
        ) {
            return self.create(screen, items, op);
        }
        if action == "pasteItems" {
            return self.paste(screen, items, op);
        }
        let target = objects::find(items, op)?;
        if let Some(choice) = objects::choice_selector(op) {
            target.check_choice(
                text(&self.output["source"]),
                document,
                text(&self.input["batch"]["screen"]),
                op,
                choice,
            )?;
        }

        let key = text(&op["property"]);
        let geometry_op = matches!(
            action,
            "moveItem" | "moveItemBy" | "resizeItem" | "setItemPoints"
        ) || (action == "setProperty" && geometry::is_geometry(key));
        if geometry_op && scalar_operation(op) {
            target.check_scalar_geometry(screen)?;
        }
        if geometry_op || action == "setTypedProperty" {
            return geometry::apply(target.get_mut(screen), op);
        }
        match action {
            "setProperty" => set_property(target.get_mut(screen), key, &op["value"]),
            "setText" => self.set_text(screen, target, op),
            "bindTag" => bindings::retarget(target.get_mut(screen), key, &op["tag"]),
            "setItemTexts" | "setItemFonts" => self.localize(target.get_mut(screen), op),
            "setItemBinding" => bindings::bind(screen, target, op),
            "setFaceplateInterface" => {
                let binding = bindings::faceplate(target.get_mut(screen), &target.layer, op)?;
                self.push("faceplateBindings", binding);
                Ok(())
            }
            "setEvent" => self.event(screen, target, op),
            "setPropertyScript" => self.property_script(screen, target, op),
            "duplicateSeries" => self.series(screen, items, target, op, document),
            _ => self.rearrange(screen, items, target, op),
        }
    }
}

fn screen_properties(screen: &mut Value, op: &Value) -> Result<()> {
    let color = op
        .get("background")
        .map(|value| {
            geometry::color(value).ok_or_else(|| {
                issue(
                    "invalid_screen_background",
                    "Supply a valid WinCC color or a CSS hexadecimal color.",
                    Some("BackColor"),
                )
            })
        })
        .transpose()?;
    for (field, key) in [
        ("width", "Width"),
        ("height", "Height"),
        ("background", "BackColor"),
    ] {
        let Some(value) = op.get(field) else { continue };
        if key != "BackColor" && (!integer(value) || value.as_f64().unwrap() <= 0.) {
            return property_error(
                "invalid_screen_size",
                "Supply a positive integer dimension in pixels.",
                key,
            );
        }
        if screen
            .get(key)
            .is_some_and(|v| v.is_array() || v.is_object())
        {
            return property_error(
                "property_not_editable",
                "This screen property's YAML form cannot be edited in place.",
                key,
            );
        }
        if key == "BackColor" {
            if geometry::color(&screen[key]) != color {
                screen[key] = json!(color);
            }
        } else if numeric(&screen[key]) != value.as_f64() {
            screen[key] = value.clone();
        }
    }
    Ok(())
}
fn set_property(item: &mut Value, key: &str, value: &Value) -> Result<()> {
    if matches!(key, "ObjectType" | "Name") {
        return property_error(
            "read_only_property",
            "This property identifies the object and cannot be changed here.",
            key,
        );
    }
    if key == "Text" {
        return property_error(
            "use_set_text",
            "Use setText to change the object's text.",
            key,
        );
    }
    if matches!(
        key,
        "Screen" | "ContainedType" | "ResourceList" | "Graphic" | "AlternateGraphic"
    ) && value != ""
        && !valid_resource(key, value)
    {
        return property_error(
            "invalid_resource_reference",
            "Use the corresponding reference spelling from a TIA export.",
            key,
        );
    }
    if item.get(key).is_none_or(|v| v.is_array() || v.is_object()) {
        return property_error(
            "property_not_found",
            "This object has no editable scalar with this property key.",
            key,
        );
    }
    item[key] = value.clone();
    Ok(())
}

fn original_files(input: &Value) -> Value {
    let mut files = json!({"source":text(&input["source"]),"diagnostics":[]});
    for key in &FILES[1..] {
        if let Some(value) = input.get(key).filter(|v| v.is_string()) {
            files[*key] = value.clone();
        }
    }
    files
}

fn invalid_request(input: &Value) -> Option<Value> {
    let reject = |message: &str| {
        Some(json!({
            "source":text(&input["source"]),
            "diagnostics":[{"severity":"error","code":"invalid_edit_request","message":message}]
        }))
    };
    if !input["source"].is_string() {
        return reject("An edit request must contain a source string.");
    }
    for (field, label) in [
        ("textLibrary", "text library"),
        ("eventModule", "event module"),
        ("triggerModule", "trigger module"),
        ("fontLibrary", "font library"),
    ] {
        if input.get(field).is_some_and(|v| !v.is_string()) {
            return reject(&format!("The optional {label} must be a string."));
        }
    }
    if input.get("sourceStem").is_some_and(|s| !name(s)) {
        return reject("The optional source stem must be a nonempty string.");
    }
    if input
        .get("projectLanguages")
        .is_some_and(|v| !v.is_array() || !array(v).iter().all(Value::is_string))
    {
        let mut files = original_files(input);
        files["diagnostics"] = json!([{
            "severity":"error","code":"invalid_edit_request",
            "message":"The optional project languages must be an array of strings."
        }]);
        return Some(files);
    }
    None
}

// A retained flow edit can prepend new fields. Both snapshots must follow
// the resulting token order before another operation consults source spans.
fn reparse_staged(source: &str, before: &mut Value, after: &mut Value) -> Result<()> {
    let actual = yaml::parse(source)
        .ok()
        .filter(|actual| yaml::same(actual, after, true))
        .ok_or_else(|| {
            error(
                "invalid_edited_source",
                "The edited files would not be valid YAML.",
            )
        })?;
    *before = actual;
    after.clone_from(before);
    Ok(())
}

pub(super) fn edit(input: &Value) -> Result<Value> {
    if let Some(result) = invalid_request(input) {
        return Ok(result);
    }
    let batch = &input["batch"];
    let screen_name = text(&batch["screen"]);
    let reject = |err: anyhow::Error, op: Option<&Value>| {
        let mut result = original_files(input);
        let mut info = diagnostic(&err);
        if info["code"] != "invalid_edit_batch" && !screen_name.is_empty() {
            info["screen"] = json!(screen_name);
        }
        if let Some(op) = op
            && name(&op["item"])
        {
            info["item"] = op["item"].clone();
        }
        if info["code"] == "ambiguous_item" && op.is_some_and(scalar_operation) {
            info["suggestion"] = json!("Supply the layer key to identify the object.");
        }
        result["diagnostics"] = json!([info]);
        Ok(result)
    };
    if !name(&batch["screen"]) || !batch["operations"].is_array() {
        return reject(
            error(
                "invalid_edit_batch",
                "An edit batch needs a screen name and an operations array.",
            ),
            None,
        );
    }
    let operations = array(&batch["operations"]);
    for (i, op) in operations.iter().enumerate() {
        if !validate::valid(op) {
            return reject(
                issue(
                    "invalid_operation",
                    format!("Operation {} is invalid.", i + 1),
                    op["property"].as_str().filter(|s| !s.trim().is_empty()),
                ),
                Some(op),
            );
        }
    }
    let source = text(&input["source"]);
    let first_object = operations.first().filter(|op| !scalar_operation(op));
    let mut before = match yaml::parse(source) {
        Ok(v) => v,
        Err(err) => {
            let alias = err.to_string().to_ascii_lowercase().contains("alias");
            let failure = match (alias, first_object.is_some()) {
                (true, true) => error(
                    "aliased_screen",
                    "Structural edits do not support YAML aliases.",
                ),
                (true, false) => error(
                    "aliased_screen",
                    "This screen uses YAML aliases and cannot be edited in place.",
                ),
                (false, true) => error("invalid_screen_file", "The screen has invalid YAML."),
                (false, false) => {
                    error("invalid_screen_file", "The screen file is not valid YAML.")
                }
            };
            return reject(failure, first_object);
        }
    };
    let keys = if before["Screens"][screen_name]["ObjectType"] == "HmiScreen" {
        objects::structural_layers(source, &before, screen_name)
    } else {
        Ok(None)
    };
    let keys = match keys {
        Ok(Some(keys)) => keys,
        Ok(None) => {
            return reject(
                error(
                    "screen_not_found",
                    "No screen with this name exists in the source file.",
                ),
                first_object,
            );
        }
        Err(e) => return reject(e, first_object),
    };
    if operations.is_empty() {
        return Ok(original_files(input));
    }
    let mut after = before.clone();
    let mut edit = Edit {
        input,
        stem: input["sourceStem"].as_str().unwrap_or(screen_name),
        output: original_files(input),
        localized: localized::Libraries::default(),
        keys,
    };
    // Scalar, binding, script and localization changes cannot move objects
    // between containers. Reuse their paths until the item tree changes.
    let mut index = None;
    let mut indexed_structural = false;
    for op in operations {
        let action = text(&op["op"]);
        // These operations work with the retained text's exact source spans.
        // Flush prior changes privately. Validation still runs once at the end.
        let exact_source = matches!(action, "duplicateSeries" | "setTypedProperty");
        if (exact_source || objects::choice_selector(op).is_some())
            && !yaml::same(&before, &after, false)
        {
            let current = text(&edit.output["source"]);
            edit.output["source"] = match yaml::update(current, &before, &after) {
                Ok(updated) => Value::String(updated),
                Err(e) => return reject(error("invalid_edited_source", e.to_string()), Some(op)),
            };
            if let Err(e) = reparse_staged(text(&edit.output["source"]), &mut before, &mut after) {
                return reject(e, Some(op));
            }
        }
        let screen = &mut after["Screens"][screen_name];
        if action == "setScreenProperties" {
            if let Err(e) = screen_properties(screen, op) {
                return reject(e, Some(op));
            }
            continue;
        }
        let structural = !scalar_operation(op);
        if structural && !screen["Layers"].is_object() {
            return reject(
                error(
                    "invalid_screen_layers",
                    "The screen does not have a Layers mapping.",
                ),
                Some(op),
            );
        }
        if index.is_none() || indexed_structural != structural {
            index = match objects::index_items(screen, &edit.keys, structural) {
                Ok(items) => Some(items),
                Err(e) => return reject(e, Some(op)),
            };
            indexed_structural = structural;
        }
        if let Err(e) = edit.apply(screen, op, index.as_deref().unwrap(), &before) {
            return reject(e, Some(op));
        }
        if exact_source {
            if action == "setTypedProperty" {
                let current = text(&edit.output["source"]);
                edit.output["source"] = match yaml::update_typed(current, &before, &after) {
                    Ok(updated) => Value::String(updated),
                    Err(e) => {
                        return reject(error("invalid_edited_source", e.to_string()), Some(op));
                    }
                };
            }
            if let Err(e) = reparse_staged(text(&edit.output["source"]), &mut before, &mut after) {
                return reject(e, Some(op));
            }
        }
        if matches!(
            action,
            "addItem"
                | "copyItem"
                | "renameItem"
                | "orderItem"
                | "deleteItem"
                | "groupItems"
                | "ungroupItem"
                | "moveItemToLayer"
                | "pasteItems"
                | "duplicateSeries"
        ) {
            index = None;
        }
    }
    let updated = match yaml::update(text(&edit.output["source"]), &before, &after) {
        Ok(s) => s,
        Err(e) => return reject(error("invalid_edited_source", e.to_string()), None),
    };
    if updated.len() > MAX_SOURCE {
        return reject(
            error(
                "series_source_too_large",
                "The edited screen exceeds 32 MiB.",
            ),
            None,
        );
    }
    if let Err(err) = edit.localized.finish(input, &mut edit.output) {
        return reject(err, None);
    }
    let problems = crate::workspace::problems(&updated, screen_name, Some(source));
    if !problems.is_empty() {
        let mut files = original_files(input);
        files["diagnostics"] = Value::Array(problems);
        return Ok(files);
    }
    edit.output["source"] = Value::String(updated);
    Ok(edit.output)
}
