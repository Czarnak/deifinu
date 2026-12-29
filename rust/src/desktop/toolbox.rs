//! Placement only creates an editable batch draft. The editor still checks
//! names, captured references and geometry before it offers to save.
use super::*;
use deifinu::edits::item_catalogue;
use serde_json::json;
use std::collections::BTreeSet;
use unicode_normalization::UnicodeNormalization;

#[derive(Default)]
pub(super) struct Toolbox {
    query: String,
    layer: String,
    armed: Option<Tool>,
    dragging: bool,
    position: [i32; 2],
}

impl Toolbox {
    pub(super) fn cancel(&mut self) {
        self.armed = None;
        self.dragging = false;
    }
}

#[derive(Clone, PartialEq)]
struct Tool {
    kind: &'static str,
    label: String,
    group: &'static str,
    centered: bool,
    capture: Option<(String, i32, i32)>,
}

fn tools(doc: &Document) -> Vec<Tool> {
    let mut list = Vec::new();
    for row in item_catalogue() {
        let kind = text(&row["type"]);
        if !matches!(text(&row["group"]), "base" | "additional-control")
            || matches!(kind, "HmiGroup" | "HmiFaceplateContainer")
        {
            continue;
        }
        let group = match kind {
            "HmiTextItem" | "HmiTextBox" | "HmiIOField" | "HmiSymbolicIOField"
            | "HmiGraphicView" => "Text & display",
            "HmiScreenWindow" => "Containers",
            "HmiButton" => "Controls",
            _ if row["group"] == "additional-control" => "Controls",
            _ => "Shapes",
        };
        list.push(Tool {
            kind,
            label: text(&row["label"]).into(),
            group,
            centered: array(&row["properties"])
                .iter()
                .any(|p| p["name"] == "CenterX"),
            capture: None,
        });
    }
    list.extend(captures(doc).into_values());
    list
}

pub(super) fn captured_types(doc: &Document) -> Vec<String> {
    captures(doc).into_keys().map(str::to_owned).collect()
}

fn captures(doc: &Document) -> BTreeMap<&str, Tool> {
    // Only embedded, uniquely identified captures can be placed. A bare
    // container has no resolvable definition or verified dimensions.
    let mut seen = BTreeSet::new();
    let mut captured = BTreeMap::new();
    for entry in array(&doc.manifest["contents"]["faceplates"]) {
        let token = text(&entry["containedType"]);
        if !seen.insert(token) {
            captured.remove(token);
            continue;
        }
        let Some(def) = doc.definitions.get(text(&entry["path"])) else {
            continue;
        };
        let name = text(&def["type"]);
        let version = text(&def["version"]);
        if name.is_empty()
            || version.is_empty()
            || entry["type"] != name
            || entry["version"] != version
            || def["compiledName"] != token
            || token != format!("{name}_V_{}", version.replace('.', "_"))
            || !entry["contentHash"]
                .as_str()
                .is_some_and(|s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit()))
        {
            continue;
        }
        let size = |key: &str, fallback| {
            number(&def["faceplate"]["properties"][key])
                .filter(|n| n.fract() == 0. && (1.0..=i32::MAX as f64).contains(n))
                .map_or(fallback, |n| n as i32)
        };
        captured.insert(
            token,
            Tool {
                kind: "HmiFaceplateContainer",
                label: format!("{name} {version}"),
                group: "Captured faceplates",
                centered: false,
                capture: Some((token.into(), size("Width", 160), size("Height", 100))),
            },
        );
    }
    captured
}

impl Tool {
    fn position(&self) -> [&'static str; 2] {
        if self.centered {
            ["CenterX", "CenterY"]
        } else {
            ["Left", "Top"]
        }
    }

    fn set(&self, [x, y]: [i32; 2]) -> Value {
        let [left, top] = self.position();
        let mut fields = json!({(left):x,(top):y});
        if let Some((token, width, height)) = &self.capture {
            fields["ContainedType"] = json!(token);
            fields["Width"] = json!(width);
            fields["Height"] = json!(height);
        }
        fields
    }

    fn operation(&self, screen: &Value, layer: &str, position: [i32; 2]) -> Value {
        let mut used = BTreeSet::new();
        let mut pending = vec![&screen["root"]];
        while let Some(node) = pending.pop() {
            used.insert(text(&node["name"]).nfc().collect::<String>().to_lowercase());
            pending.extend(array(&node["children"]));
        }
        let base = self.kind.strip_prefix("Hmi").unwrap_or(self.kind);
        let mut name = base.to_owned();
        let mut index = 2;
        while used.contains(&name.to_lowercase()) {
            name = format!("{base}_{index}");
            index += 1;
        }
        let mut op = json!({"op":"addItem","type":self.kind,"name":name,"set":self.set(position)});
        if !layer.is_empty() {
            op["layer"] = json!(layer);
        }
        op
    }

    fn matches(&self, query: &str) -> bool {
        [self.group, &self.label, self.kind]
            .iter()
            .any(|s| s.to_lowercase().contains(query))
    }
}

fn layers(screen: &Value) -> Vec<&str> {
    array(&screen["root"]["children"])
        .iter()
        .filter_map(|s| s["name"].as_str())
        .collect()
}

fn center(screen: &Value) -> [i32; 2] {
    ["width", "height"].map(|k| (number(&screen[k]).unwrap_or_default() / 2.).round() as i32)
}

fn layer_menu(ui: &mut egui::Ui, layers: &[&str], layer: &mut String) {
    egui::ComboBox::from_id_salt("target layer")
        .selected_text(layer.as_str())
        .width(ui.available_width().min(250.))
        .show_ui(ui, |ui| {
            for name in layers {
                ui.selectable_value(layer, (*name).into(), *name);
            }
        });
}

impl Desk {
    pub(super) fn toolbox_ui(&mut self, ui: &mut egui::Ui) {
        if !self.editing() || self.edit.is_some() {
            return;
        }
        let Some(screen) = self.doc.screens.get(self.screen) else {
            return;
        };
        let layers = layers(screen);
        let Some(first) = layers.first() else {
            ui.label("Create a layer to place objects.");
            return;
        };
        let palette = tools(&self.doc);
        let state = &mut self.toolbox;
        if !layers.contains(&state.layer.as_str()) {
            state.layer = (*first).into();
        }
        if layers.len() > 1 {
            ui.small("Target layer");
            layer_menu(ui, &layers, &mut state.layer);
        }
        ui.add(
            egui::TextEdit::singleline(&mut state.query)
                .hint_text("Find a component")
                .desired_width(f32::INFINITY),
        );
        let query = state.query.trim().to_lowercase();
        let mut insert = None;
        egui::ScrollArea::vertical()
            .id_salt("toolbox choices")
            .max_height(240.)
            .show(ui, |ui| {
                let mut found = false;
                for group in [
                    "Shapes",
                    "Text & display",
                    "Controls",
                    "Containers",
                    "Captured faceplates",
                ] {
                    let mut entries = palette
                        .iter()
                        .filter(|t| t.group == group && t.matches(&query))
                        .peekable();
                    if entries.peek().is_none() {
                        continue;
                    }
                    found = true;
                    section(ui, group);
                    for tool in entries {
                        ui.horizontal(|ui| {
                            let active = state.armed.as_ref() == Some(tool);
                            let response = ui
                                .add_sized(
                                    [(ui.available_width() - 40.).max(40.), 27.],
                                    egui::Button::selectable(active, &tool.label)
                                        .truncate()
                                        .sense(egui::Sense::click_and_drag()),
                                )
                                .on_hover_text(format!(
                                    "{} · Click to place or drag onto the canvas",
                                    tool.kind
                                ));
                            let center_clicked = ui
                                .small_button("+")
                                .on_hover_text("Insert at screen center")
                                .clicked();
                            if response.double_clicked() || center_clicked {
                                insert = Some(tool.operation(screen, &state.layer, center(screen)));
                            } else if response.clicked() || response.drag_started() {
                                if active && response.clicked() {
                                    state.cancel();
                                } else {
                                    state.armed = Some(tool.clone());
                                    state.dragging = response.drag_started();
                                    state.position = center(screen);
                                }
                            }
                        });
                    }
                }
                if !found {
                    ui.label("No matching components");
                    if ui.button("Clear filter").clicked() {
                        state.query.clear();
                    }
                }
            });
        if let Some(tool) = &state.armed {
            ui.strong(&tool.label);
            ui.small("Click the canvas or press Enter to place at center. Esc cancels.");
            ui.horizontal_wrapped(|ui| {
                for (i, key) in tool.position().iter().enumerate() {
                    ui.label(*key);
                    ui.add(egui::DragValue::new(&mut state.position[i]));
                }
            });
            let op = ui.horizontal(|ui| {
                if primary(ui, "Place here") {
                    insert = Some(tool.operation(screen, &state.layer, state.position));
                }
                ui.button("Cancel").clicked()
            });
            if op.inner {
                state.cancel();
            }
        }
        if let Some(op) = insert {
            state.cancel();
            self.draft_operations(vec![op]);
        }
    }

    pub(super) fn place_on_canvas(
        &mut self,
        ui: &egui::Ui,
        response: &egui::Response,
        frame: egui::Rect,
        scale: f32,
    ) -> bool {
        let Some(tool) = &self.toolbox.armed else {
            return false;
        };
        let blocked = !self.editing()
            || self.edit.is_some()
            || self.error.is_some()
            || self.path.is_some()
            || self.workspace.is_some()
            || ui.memory(|m| m.top_modal_layer().is_some());
        if blocked || ui.input(|i| !i.focused || i.key_pressed(egui::Key::Escape)) {
            self.toolbox.cancel();
            return true;
        }
        if egui::Popup::is_any_open(ui.ctx()) || !scale.is_finite() || scale <= 0. {
            return true;
        }
        let Some(screen) = self.doc.screens.get(self.screen) else {
            self.toolbox.cancel();
            return true;
        };
        let (pos, alt, up, enter) = ui.input(|i| {
            (
                i.pointer.interact_pos(),
                i.modifiers.alt,
                i.pointer.primary_released(),
                i.key_pressed(egui::Key::Enter),
            )
        });
        let pointer = pos
            .filter(|p| frame.contains(*p) && response.contains_pointer())
            .map(|p| self.arrange.snap((p - frame.min) / scale, alt));
        if let Some(point) = pointer {
            ui.ctx().set_cursor_icon(egui::CursorIcon::Crosshair);
            let at = frame.min + point * scale;
            let painter = ui.painter_at(frame);
            painter.circle_stroke(at, 6., (2., ACCENT));
            painter.text(
                at + vec2(8., 8.),
                egui::Align2::LEFT_TOP,
                format!("{} · {:.0}, {:.0}", tool.label, point.x, point.y),
                egui::FontId::proportional(14.),
                ACCENT,
            );
        }
        let place = if enter && (!ui.ctx().egui_wants_keyboard_input() || response.has_focus()) {
            Some(center(screen))
        } else if response.clicked() || self.toolbox.dragging && up {
            pointer.map(|p| [p.x.round() as i32, p.y.round() as i32])
        } else {
            None
        };
        if let Some(point) = place {
            let op = tool.operation(screen, &self.toolbox.layer, point);
            self.toolbox.cancel();
            self.draft_operations(vec![op]);
        } else if self.toolbox.dragging && up {
            self.toolbox.cancel();
        }
        true
    }
}

pub(super) fn new_item_fields(
    ui: &mut egui::Ui,
    doc: &Document,
    path: &Value,
    language: &str,
    op: &mut Value,
) {
    let palette = tools(doc);
    let screen = doc.screens.iter().find(|s| s["sourcePath"] == *path);
    let selected = palette.iter().position(|t| {
        t.kind == op["type"]
            && t.capture
                .as_ref()
                .is_none_or(|(token, _, _)| op["set"]["ContainedType"] == *token)
    });
    let mut choice = selected;
    section(ui, "Add object");
    egui::Grid::new("new object")
        .spacing([18., 8.])
        .show(ui, |ui| {
            ui.label("Type");
            egui::ComboBox::from_id_salt("object type")
                .width(250.)
                .selected_text(
                    choice
                        .map(|i| palette[i].label.as_str())
                        .unwrap_or_else(|| text(&op["type"])),
                )
                .show_ui(ui, |ui| {
                    for (i, t) in palette.iter().enumerate() {
                        ui.selectable_value(&mut choice, Some(i), &t.label);
                    }
                });
            ui.end_row();
            if choice != selected
                && let Some(i) = choice
            {
                let tool = &palette[i];
                let coords = selected
                    .map(|idx| {
                        palette[idx]
                            .position()
                            .map(|k| op["set"][k].as_i64().unwrap_or(0) as i32)
                    })
                    .unwrap_or_default();
                op["type"] = json!(tool.kind);
                op["set"] = tool.set(coords);
                op.as_object_mut().unwrap().remove("text");
            }
            if op["name"].is_string() {
                form::field(ui, "Name", &mut op["name"]);
            }
            if let Some(screen) = screen {
                let layers = layers(screen);
                if layers.len() > 1 {
                    let mut layer = op["layer"].as_str().unwrap_or("Layer_0").to_owned();
                    let before = layer.clone();
                    ui.label("Target layer");
                    layer_menu(ui, &layers, &mut layer);
                    ui.end_row();
                    if before != layer {
                        op["layer"] = json!(layer);
                    }
                }
            }
            let Some(tool) = choice.map(|i| &palette[i]) else {
                return;
            };
            if let Some((token, _, _)) = &tool.capture {
                ui.label("Captured type");
                ui.monospace(token);
                ui.end_row();
            }
            if op.get("set").is_some_and(|s| !s.is_object()) {
                return;
            }
            let Some(spec) = deifinu::edits::catalogue(tool.kind) else {
                return;
            };
            for prop in array(&spec["properties"]) {
                let key = text(&prop["name"]);
                if !matches!(
                    key,
                    "Left"
                        | "Top"
                        | "CenterX"
                        | "CenterY"
                        | "Width"
                        | "Height"
                        | "Radius"
                        | "RadiusX"
                        | "RadiusY"
                ) {
                    continue;
                }
                if matches!(key, "Width" | "Height")
                    && matches!(tool.kind, "HmiLine" | "HmiPolygon" | "HmiPolyline")
                {
                    continue;
                }
                let current = op["set"].get(key).unwrap_or(&prop["default"]["value"]);
                let Some(mut n) = number(current).map(|n| n as i32) else {
                    continue;
                };
                ui.label(key);
                let min = if matches!(key, "Width" | "Height" | "Radius" | "RadiusX" | "RadiusY") {
                    1
                } else {
                    -i32::MAX
                };
                if ui
                    .add(egui::DragValue::new(&mut n).range(min..=i32::MAX))
                    .changed()
                {
                    op["set"][key] = json!(n);
                }
                ui.end_row();
            }
            if array(&spec["properties"])
                .iter()
                .any(|p| p["name"] == "Text")
            {
                let mut include = op["text"].is_object();
                ui.label("Caption");
                if ui.checkbox(&mut include, "Set localized text").changed() {
                    if include {
                        let locales = properties::languages(doc, screen, language, false);
                        op["text"] = json!(
                            locales
                                .into_iter()
                                .map(|loc| (loc, tool.label.clone()))
                                .collect::<BTreeMap<_, _>>()
                        );
                    } else {
                        op.as_object_mut().unwrap().remove("text");
                    }
                }
                ui.end_row();
                if let Some(values) = op["text"].as_object_mut() {
                    for (locale, value) in values {
                        if value.is_string() {
                            form::field(ui, locale, value);
                        }
                    }
                }
            }
        });
}

#[cfg(test)]
mod tests;
