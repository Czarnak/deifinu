//! Catalogue-backed inspector. Opening a field produces an ordinary screen
//! operation. The modal edits that operation, sharing preview, save and undo
//! with advanced batches.
use super::*;
use deifinu::edits::catalogue;
use deifinu::render::{argb, display};
use serde_json::json;
use std::collections::BTreeSet;

mod common;
mod faceplates;
mod graphics;
mod localized;
pub(super) use common::Panel;
pub(super) use localized::languages;

fn path_of(p: &Value) -> Vec<&str> {
    array(&p["vciPath"]).iter().map(text).collect()
}

fn editable(p: &Value) -> bool {
    let name = text(&p["name"]);
    if matches!(
        name,
        "Left"
            | "Top"
            | "Width"
            | "Height"
            | "X1"
            | "X2"
            | "Y1"
            | "Y2"
            | "CenterX"
            | "CenterY"
            | "Radius"
            | "RadiusX"
            | "RadiusY"
            | "Text"
            | "AlternateText"
    ) {
        return false;
    }
    match text(&p["kind"]) {
        "reference" => matches!(name, "Graphic" | "AlternateGraphic" | "Screen"),
        "choice" | "flags" => !array(&p["choices"]["values"]).is_empty(),
        "integer" | "number" | "color" | "value" | "boolean" | "text" => true,
        _ => false,
    }
}

// A type change requires reviewing the specific placement's existing wiring.
fn single_editable(p: &Value) -> bool {
    editable(p) || p["name"] == "ContainedType" && p["kind"] == "reference"
}

fn dynamic(props: &Value, path: &[&str]) -> bool {
    let mut keys = BTreeSet::new();
    for (i, key) in path.iter().enumerate() {
        keys.insert((*key).to_owned());
        keys.insert(path[..=i].join("."));
    }
    let mut owner = props;
    for key in path {
        if owner["Dynamics"].as_object().is_some_and(|map| {
            map.iter().any(|(slot, binding)| {
                keys.contains(slot.trim_start_matches('.'))
                    || keys.contains(text(&binding["Property"]).trim_start_matches('.'))
            })
        }) {
            return true;
        }
        owner = &owner[*key];
    }
    false
}

fn measured<'a>(doc: &Document, spec: &Value, prop: &'a Value) -> Option<&'a Value> {
    let source = &doc.manifest["source"];
    (prop["default"]["kind"] == "omission"
        && ["tiaVersion", "deviceType"]
            .iter()
            .all(|key| source[*key] == spec["target"][*key]))
    .then_some(&prop["default"]["value"])
}

fn choices(doc: &Document, screen: &Value, prop: &Value) -> Vec<String> {
    match text(&prop["name"]) {
        "Screen" => {
            let owner = script_edit::device_dir(Some(screen), "Screens");
            doc.screens
                .iter()
                .filter(|s| {
                    s["sourcePath"] != screen["sourcePath"]
                        && script_edit::device_dir(Some(s), "Screens").eq_ignore_ascii_case(&owner)
                })
                .filter_map(|s| s["name"].as_str().map(str::to_owned))
                .collect::<BTreeSet<_>>()
                .into_iter()
                .collect()
        }
        "Graphic" | "AlternateGraphic" => graphics::choices(doc),
        "ContainedType" => toolbox::captured_types(doc),
        _ => array(&prop["choices"]["values"])
            .iter()
            .map(|v| text(v).to_owned())
            .collect(),
    }
}

fn current<'a>(
    doc: &Document,
    node: &'a Value,
    spec: &Value,
    prop: &'a Value,
) -> Option<&'a Value> {
    let mut value = &node["properties"];
    for key in path_of(prop) {
        let Some(next) = value.get(key) else {
            return measured(doc, spec, prop);
        };
        value = next;
    }
    Some(value)
}

fn editable_value<'a>(
    doc: &Document,
    node: &'a Value,
    spec: &Value,
    prop: &'a Value,
) -> Result<&'a Value, &'static str> {
    let path = path_of(prop);
    let props = &node["properties"];
    if dynamic(props, &path) {
        return Err("Driven by a binding");
    }
    if matches!(&path[..], ["Content", _])
        && props
            .get("Content")
            .is_some_and(|v| v["ObjectType"] != "HmiContentPart")
    {
        return Err("Read-only property group");
    }
    // The edit engine addresses exact catalogue keys. Adding an untyped
    // sibling beside an exported "Name AS Type" would produce two values.
    if let Some((key, prefix)) = path.split_last() {
        let owner = prefix.iter().fold(props, |entry, key| &entry[*key]);
        if owner.as_object().is_some_and(|map| {
            map.keys()
                .any(|k| k.split_once(" AS ").is_some_and(|(base, _)| base == *key))
        }) {
            return Err("Explicitly typed export");
        }
    }
    let raw = current(doc, node, spec, prop).unwrap_or(&Value::Null);
    if raw.is_object() || raw.is_array() {
        return Err("Non-scalar value");
    }
    Ok(raw)
}

fn typed_operation(
    doc: &Document,
    screen: &Value,
    node: &Value,
    spec: &Value,
    prop: &Value,
) -> Result<Value, &'static str> {
    let path = path_of(prop);
    let raw = editable_value(doc, node, spec, prop)?;
    let value = match text(&prop["kind"]) {
        "color" if raw.is_null() => json!("#000000ff"),
        "color" => json!(format!(
            "#{:08x}",
            argb(raw).ok_or("Unknown color")?.rotate_left(8)
        )),
        "integer" => json!(number(raw).unwrap_or_default() as i32),
        "number" => json!(number(raw).unwrap_or_default()),
        "boolean" => {
            json!(raw == true || raw == 1 || raw == "1" || text(raw).eq_ignore_ascii_case("true"))
        }
        "reference" if prop["name"] == "ContainedType" => {
            if !choices(doc, screen, prop).iter().any(|t| t != text(raw)) {
                return Err("Embed another type via Project → Faceplate registry…");
            }
            // An unresolved instance has no safe default replacement.
            json!(text(raw))
        }
        "choice" | "reference" => {
            let items = choices(doc, screen, prop);
            let name = if prop["kind"] == "choice" {
                text(raw).rsplit('.').next().unwrap_or_default()
            } else {
                text(raw)
            };
            let fallback = items.first().ok_or(if prop["name"] == "Screen" {
                "No other screen on this device"
            } else {
                "No captured choices"
            })?;
            json!(
                items
                    .iter()
                    .find(|c| c.as_str() == name)
                    .or_else(|| items.iter().find(|c| c.eq_ignore_ascii_case(name)))
                    .unwrap_or(fallback)
            )
        }
        "flags" => json!(raw.as_str().unwrap_or("None")),
        "value" if matches!(text(&node["objectType"]), "HmiBar" | "HmiSlider") => {
            json!(number(raw).unwrap_or_default())
        }
        "value" if !raw.is_null() => raw.clone(),
        _ => json!(text(raw)),
    };
    Ok(json!({"op":"setTypedProperty","item":node["name"],"path":path,"value":value}))
}

fn row(ui: &mut egui::Ui, label: &str, summary: &str, enabled: bool) -> bool {
    let response = ui
        .add_enabled_ui(enabled, |ui| {
            ui.add_sized(
                [ui.available_width(), 27.],
                egui::Button::new(label)
                    .right_text(Text::new(summary).color(MUTED))
                    .truncate(),
            )
        })
        .inner;
    response
        .on_hover_text(format!("{label} · {summary}"))
        .clicked()
}

pub(super) fn show(
    ui: &mut egui::Ui,
    doc: &Document,
    screen: &Value,
    node: &Value,
    language: &str,
) -> Option<Value> {
    let spec = catalogue(text(&node["objectType"]))?;
    let props = array(&spec["properties"]);
    if props.is_empty() {
        return None;
    }
    let mut op = None;
    egui::CollapsingHeader::new("Edit properties")
        .default_open(matches!(
            text(&node["objectType"]),
            "HmiScreenWindow" | "HmiFaceplateContainer"
        ))
        .id_salt(("typed", node["id"].as_str()))
        .show(ui, |ui| {
            for p in props.iter().filter(|p| single_editable(p)) {
                let name = path_of(p).join(".");
                let value = current(doc, node, spec, p);
                let mut summary = value
                    .map(display)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("Unset".into());
                summary = summary
                    .trim_start_matches("GraphicCollection.")
                    .chars()
                    .take(24)
                    .collect();
                match typed_operation(doc, screen, node, spec, p) {
                    Ok(change) => {
                        if row(ui, &name, &summary, true) {
                            op = Some(change);
                        }
                    }
                    Err(reason) => {
                        row(ui, &name, reason, false);
                    }
                }
            }
        });
    localized::show(ui, doc, screen, node, spec, language).or(op)
}

pub(super) fn color_field(ui: &mut egui::Ui, value: &mut Value) {
    let [mut alpha, r, g, b] = argb(value).unwrap_or(0xff000000).to_be_bytes();
    let mut rgb = [r, g, b];
    ui.horizontal_wrapped(|ui| {
        let picked = ui.color_edit_button_srgb(&mut rgb).changed();
        ui.label("Alpha");
        if ui
            .add(egui::DragValue::new(&mut alpha).range(0..=255))
            .changed()
            || picked
        {
            *value = json!(format!(
                "#{:08x}",
                u32::from_be_bytes([rgb[0], rgb[1], rgb[2], alpha])
            ));
        }
        let mut input = display(value);
        if ui
            .add(egui::TextEdit::singleline(&mut input).desired_width(140.))
            .changed()
        {
            *value = json!(input);
        }
    });
    if argb(value).is_none() {
        ui.colored_label(
            Color::DARK_RED,
            "Enter a color such as #307fc0ff or 0xff307fc0.",
        );
    }
}

fn scalar(
    ui: &mut egui::Ui,
    value: &mut Value,
    prop: &Value,
    choices: &[String],
    object_type: &str,
) {
    let mut kind = text(&prop["kind"]);
    if kind == "value" {
        if !matches!(object_type, "HmiBar" | "HmiSlider") {
            ui.horizontal(|ui| {
                for (label, selected, change) in [
                    ("Text", value.is_string(), json!("")),
                    ("Number", value.is_number(), json!(0)),
                    ("Boolean", value.is_boolean(), json!(false)),
                ] {
                    if ui.selectable_label(selected, label).clicked() && !selected {
                        *value = change;
                    }
                }
            });
        }
        kind = if value.is_number() || matches!(object_type, "HmiBar" | "HmiSlider") {
            "number"
        } else if value.is_boolean() {
            "boolean"
        } else {
            "text"
        };
    }
    match kind {
        "integer" | "number" => {
            let mut n = number(value).unwrap_or_default();
            let min = number(&prop["range"]["minimum"]).unwrap_or(if kind == "integer" {
                i32::MIN as f64
            } else {
                f64::MIN
            });
            let max = number(&prop["range"]["maximum"]).unwrap_or(if kind == "integer" {
                i32::MAX as f64
            } else {
                f64::MAX
            });
            let mut input = egui::DragValue::new(&mut n)
                .range(min..=max)
                .clamp_existing_to_range(false);
            if kind == "integer" {
                input = input.fixed_decimals(0);
            } else {
                input = input.speed(0.1);
            }
            if ui.add(input).changed() && n.is_finite() {
                *value = if kind == "integer" {
                    json!(n.round() as i32)
                } else {
                    json!(n)
                };
            }
        }
        "boolean" => {
            let mut yes = *value == true;
            if ui.checkbox(&mut yes, "On").changed() {
                *value = json!(yes);
            }
        }
        "color" => color_field(ui, value),
        "choice" | "reference" => {
            egui::ComboBox::from_id_salt("property choice")
                .width(300.)
                .selected_text(text(value).trim_start_matches("GraphicCollection."))
                .show_ui(ui, |ui| {
                    for choice in choices {
                        ui.selectable_value(
                            value,
                            json!(choice),
                            choice.trim_start_matches("GraphicCollection."),
                        );
                    }
                });
        }
        "flags" => {
            let mut flags = text(value)
                .split(',')
                .map(str::trim)
                .collect::<BTreeSet<_>>();
            let mut changed = false;
            for choice in choices.iter().filter(|s| *s != "None") {
                let mut yes = flags.contains(choice.as_str());
                if ui.checkbox(&mut yes, choice).changed() {
                    changed = true;
                    if yes {
                        flags.insert(choice);
                    } else {
                        flags.remove(choice.as_str());
                    }
                }
            }
            if changed {
                let flags = choices
                    .iter()
                    .filter(|s| s.as_str() != "None" && flags.contains(s.as_str()))
                    .map(String::as_str)
                    .collect::<Vec<_>>();
                *value = json!(if flags.is_empty() {
                    "None".into()
                } else {
                    flags.join(", ")
                });
            }
        }
        _ => {
            let mut input = display(value);
            if ui
                .add(egui::TextEdit::singleline(&mut input).desired_width(f32::INFINITY))
                .changed()
            {
                *value = json!(input);
            }
        }
    }
}

pub(super) fn fields(ui: &mut egui::Ui, doc: &Document, path: &Value, op: &mut Value) {
    let Some(screen) = doc.screens.iter().find(|s| s["sourcePath"] == *path) else {
        return;
    };
    let mut pending = array(&screen["root"]["children"])
        .iter()
        .filter(|s| op["layer"].is_null() || op["layer"] == s["name"])
        .flat_map(|s| array(&s["children"]))
        .collect::<Vec<_>>();
    let mut target = None;
    while let Some(node) = pending.pop() {
        if node["name"] == op["item"] && target.replace(node).is_some() {
            return;
        }
        pending.extend(array(&node["children"]));
    }
    let Some(node) = target else { return };
    let object_type = text(&node["objectType"]);
    let Some(spec) = catalogue(object_type) else {
        return;
    };
    ui.strong(format!(
        "{} · {}",
        text(&node["name"]),
        text(&spec["label"])
    ));
    if op["op"] != "setTypedProperty" {
        localized::fields(ui, doc, screen, node, spec, op);
        return;
    }
    let check = json!({"name":"IsSelected","kind":"boolean"});
    let prop = if object_type == "HmiCheckBoxGroup"
        && op["path"][0] == "SelectionItems"
        && op["path"][2] == "IsSelected"
    {
        &check
    } else if let Some(p) = array(&spec["properties"])
        .iter()
        .find(|p| p["vciPath"] == op["path"] && single_editable(p))
    {
        p
    } else {
        return;
    };
    section(
        ui,
        &array(&op["path"])
            .iter()
            .map(text)
            .collect::<Vec<_>>()
            .join("."),
    );
    if let Some(value) = op.get_mut("value") {
        let options = choices(doc, screen, prop);
        match text(&prop["name"]) {
            "Graphic" | "AlternateGraphic" => graphics::field(ui, doc, value, &options),
            "ContainedType" => faceplates::field(ui, doc, node, value, &options),
            _ => scalar(ui, value, prop, &options, object_type),
        }
    }
}
