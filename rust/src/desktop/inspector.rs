use super::*;
use deifinu::render::{Hit, display};
mod details;
mod ports;
mod selection;
#[cfg(test)]
mod tests;
mod tree;

use selection::{Inspection, Owner, root_address, selected_address};

#[derive(Default)]
struct Actions {
    select: Option<Address>,
    local_inputs: Option<Route>,
    screen: Option<usize>,
    tag: Option<String>,
    details: Option<(String, String)>,
    edit: Option<Value>,
    operations: Vec<Value>,
    write: Option<(String, Value)>,
    event: Option<(String, Vec<Value>)>,
}
use serde_json::json;

fn row(ui: &mut egui::Ui, label: &str, selected: bool) -> bool {
    ui.add_sized(
        [ui.available_width(), 26.],
        egui::Button::selectable(selected, label)
            .right_text("")
            .truncate(),
    )
    .clicked()
}

fn tag_input(ui: &mut egui::Ui, value: &mut Value) -> bool {
    match value {
        Value::Bool(v) => ui.checkbox(v, "").changed(),
        Value::Number(n) => {
            if let Some(mut v) = n.as_i64() {
                if ui.add(egui::DragValue::new(&mut v)).changed() {
                    *value = json!(v);
                    return true;
                }
            } else if let Some(mut v) = n.as_f64()
                && ui.add(egui::DragValue::new(&mut v).speed(0.1)).changed()
            {
                *value = json!(v);
                return true;
            }
            false
        }
        Value::String(s) => ui
            .add(egui::TextEdit::singleline(s).desired_width(90.))
            .changed(),
        _ => {
            ui.label(display(value));
            false
        }
    }
}

fn object_actions(ui: &mut egui::Ui, item: &Value, props: &Value, language: &str) -> Option<Value> {
    let mut edit = None;
    let name = &item["name"];
    let dimension = |key: &str| number(&props[key]).unwrap_or_default() as i32;
    ui.horizontal_wrapped(|ui| {
        if ui.button("Move…").clicked() {
            edit = Some(if ["Left", "Top"].iter().all(|key| item["properties"].get(*key).is_some()) {
                json!({"op":"moveItem","item":name,"left":dimension("Left"),"top":dimension("Top")})
            } else {
                json!({"op":"moveItemBy","item":name,"dx":0,"dy":0})
            });
        }
        if ui.button("Resize…").clicked() {
            edit = Some(json!({
                "op": "resizeItem", "item": name,
                "width": dimension("Width"), "height": dimension("Height")
            }));
        }
        if let Some(source) = item["properties"]["Text"].as_str()
            && ui.button("Text…").clicked()
        {
            let mut op = json!({"op":"setText","item":name,"text":props["Text"]});
            if source.starts_with("TextLibrary.") {
                op["language"] = json!(language);
            }
            edit = Some(op);
        }
        if ui.button("Delete…").clicked() {
            edit = Some(json!({"op":"deleteItem","item":name}));
        }
    });
    edit
}

fn show_properties(ui: &mut egui::Ui, props: &Value) {
    section(ui, "Properties");
    for (key, value) in props.as_object().into_iter().flatten() {
        if key == "Dynamics" || key == "ObjectType" {
            continue;
        }
        if value.is_object() || value.is_array() {
            ui.collapsing(key, |ui| {
                ui.monospace(serde_json::to_string_pretty(value).unwrap());
            });
        } else {
            ui.horizontal_wrapped(|ui| {
                ui.colored_label(muted(ui), key);
                ui.monospace(display(value));
            });
        }
    }
}

impl Desk {
    pub fn navigator(&mut self, ui: &mut egui::Ui) {
        section(ui, "Screens");
        ui.add(
            egui::TextEdit::singleline(&mut self.view.screen_filter)
                .desired_width(f32::INFINITY)
                .hint_text("Filter screens or paths"),
        );
        let screen_query = self.view.screen_filter.trim().to_lowercase();
        let mut next = None;
        let mut names = BTreeMap::new();
        for screen in &self.doc.screens {
            *names.entry(text(&screen["name"])).or_insert(0) += 1;
        }
        egui::ScrollArea::vertical()
            .id_salt("screens")
            .max_height(ui.available_height() * 0.32)
            .show(ui, |ui| {
                ui.spacing_mut().item_spacing.y = 2.;
                for (i, s) in self.doc.screens.iter().enumerate() {
                    let name = text(&s["name"]);
                    if !screen_query.is_empty()
                        && !name.to_lowercase().contains(&screen_query)
                        && !text(&s["sourcePath"])
                            .to_lowercase()
                            .contains(&screen_query)
                    {
                        continue;
                    }
                    let label = if names[name] > 1 {
                        text(&s["sourcePath"])
                    } else {
                        name
                    };
                    if row(ui, label, self.screen == i) {
                        next = Some(i);
                    }
                }
            });
        if let Some(index) = next {
            self.choose_screen(index);
        }
        ui.separator();
        if self.editing() {
            ui.collapsing("Toolbox", |ui| self.toolbox_ui(ui));
        }
        ui.horizontal(|ui| {
            ui.selectable_value(&mut self.show_tags, false, "Objects");
            ui.selectable_value(&mut self.show_tags, true, "Tags");
        });
        ui.add(
            egui::TextEdit::singleline(&mut self.query)
                .desired_width(f32::INFINITY)
                .hint_text(if self.show_tags {
                    "Find table, tag or type"
                } else {
                    "Filter by name"
                }),
        );
        let query = self.query.to_lowercase();
        if !self.show_tags {
            if let Some(screen) = self.doc.screens.get(self.screen) {
                let (selection, visibility) = tree::show(ui, self, screen, &query);
                if let Some((address, visible)) = visibility {
                    self.set_visibility(address, visible);
                }
                let Some(address) = selection else { return };
                if self.editing() {
                    self.arrange_click(Some(address), ui.input(|i| i.modifiers.shift));
                } else {
                    self.select_address(address);
                }
            }
            return;
        }
        self.show_tag_panel(ui, query.trim());
    }

    pub fn inspector(&mut self, ui: &mut egui::Ui) {
        section(ui, "Inspector");
        // Panel inputs belong to the current source selection. A selection
        // change, undo or newly projected project clears them in Arrange.
        let mut panel = self.arrange.panel.take();
        let Some(s) = Inspection::from(self) else {
            ui.label("Select a screen or object to inspect it.");
            return;
        };
        let mut actions = Actions::default();
        egui::ScrollArea::vertical()
            .id_salt((
                "props",
                self.project.as_ref().map(Project::root),
                self.screen,
                &s.address,
            ))
            .show(ui, |ui| {
                details::heading(ui, self, &s, &mut actions);
                if !self.scene.problems.is_empty() {
                    ui.collapsing(
                        format!("Layout issues ({})", self.scene.problems.len()),
                        |ui| {
                            for problem in self.scene.problems.iter().take(20) {
                                ui.label(problem);
                            }
                            if self.scene.problems.len() > 20
                                && ui.button("View all issues").clicked()
                            {
                                actions.details =
                                    Some(("Layout issues".into(), self.scene.problems.join("\n")));
                            }
                        },
                    );
                }
                if s.editable(self)
                    && let Owner::Screen(_, screen) = s.owner
                {
                    let indices = self.arranged_indices();
                    if (indices.len() > 1
                        || matches!(
                            text(&s.node["objectType"]),
                            "HmiPolygon" | "HmiPolyline" | "HmiLine"
                        ))
                        && let items = arrange::selected(screen, &indices)
                        && !items.is_empty()
                    {
                        let fields = panel.get_or_insert_with(|| {
                            Box::new(properties::Panel::new(
                                &self.doc,
                                screen,
                                &items,
                                &self.language,
                            ))
                        });
                        actions.operations = fields.show(ui, &self.doc, &items);
                    }
                    if indices.len() > 1 {
                        ui.separator();
                        section(ui, &format!("{} only", text(&s.node["name"])));
                    }
                    actions.edit = object_actions(ui, s.node, &s.props, &self.language);
                    if let Some(op) =
                        properties::show(ui, &self.doc, screen, s.node, &self.language)
                    {
                        actions.edit = Some(op);
                    }
                    if let Some(op) = script_edit::object_actions(ui, &self.doc, screen, s.node) {
                        actions.edit = Some(op);
                    }
                    if let Some(op) = ports::show(ui, &self.doc, screen, s.node) {
                        actions.edit = Some(op);
                    }
                    if let Some(op) = &mut actions.edit
                        && let Some(layer) = selection::layer(screen, s.node)
                    {
                        op["layer"] = layer["name"].clone();
                    }
                }
                ui.separator();
                if s.hit.is_some_and(|h| h.operable) {
                    actions.event = self.scripts.control_events(ui, &s.address);
                }
                details::bindings(ui, self, &s, &mut actions);
                if s.node["properties"] != *s.props {
                    ui.collapsing("Exported properties", |ui| {
                        ui.monospace(serde_json::to_string_pretty(&s.node["properties"]).unwrap());
                    });
                }
                show_properties(ui, &s.props);
                ui.separator();
                details::source(ui, self, &s, &mut actions);
            });
        let address = s.address;
        self.arrange.panel = panel;
        if let Some(select) = actions.select {
            self.select_address(select);
        }
        if let Some(index) = actions.screen {
            self.choose_screen(index);
        }
        if let Some(tag) = actions.tag {
            self.show_tags = true;
            self.query = tag;
        }
        if let Some(details) = actions.details {
            self.details = Some(details);
        }
        if let Some(route) = actions.local_inputs {
            let result = self.edit_local_inputs(route);
            self.report(result);
        }
        if let Some((tag, value)) = actions.write {
            self.input_at(&address, tag, value);
        }
        if let Some((event, args)) = actions.event {
            self.fire_at(&address, &event, args);
        }
        if !actions.operations.is_empty() {
            self.draft_operations(actions.operations);
        } else if let Some(op) = actions.edit {
            self.edit_screen(op);
        }
    }
}
