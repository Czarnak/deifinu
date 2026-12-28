use super::*;
use deifinu::render::display;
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
                ui.colored_label(MUTED, key);
                ui.monospace(display(value));
            });
        }
    }
}

impl Desk {
    pub fn navigator(&mut self, ui: &mut egui::Ui) {
        section(ui, "Screens");
        let mut next = None;
        egui::ScrollArea::vertical()
            .id_salt("screens")
            .max_height(ui.available_height() * 0.32)
            .show(ui, |ui| {
                ui.spacing_mut().item_spacing.y = 2.;
                for (i, s) in self.doc.screens.iter().enumerate() {
                    if row(ui, text(&s["name"]), self.screen == i) {
                        next = Some(i);
                    }
                }
            });
        if let Some(index) = next {
            self.choose_screen(index);
        }
        ui.separator();
        ui.horizontal(|ui| {
            ui.selectable_value(&mut self.show_tags, false, "Objects");
            ui.selectable_value(&mut self.show_tags, true, "Tags");
        });
        ui.add(
            egui::TextEdit::singleline(&mut self.query)
                .desired_width(f32::INFINITY)
                .hint_text("Filter by name"),
        );
        let query = self.query.to_lowercase();
        egui::ScrollArea::vertical()
            .id_salt(("inventory", self.show_tags, self.screen))
            .show(ui, |ui| {
                if self.show_tags {
                    let mut changes = Vec::new();
                    for (name, value) in &self.tags {
                        if !name.to_lowercase().contains(&query) {
                            continue;
                        }
                        ui.push_id(name, |ui| {
                            ui.label(name);
                            let mut input = value.clone();
                            if tag_input(ui, &mut input) {
                                changes.push((name.clone(), input));
                            }
                            ui.separator();
                        });
                    }
                    for (name, value) in changes {
                        self.set_tag(name, value);
                    }
                } else if let Some(screen) = self.doc.screens.get(self.screen) {
                    ui.spacing_mut().item_spacing.y = 2.;
                    for (i, item) in nodes(screen).iter().enumerate() {
                        let name = text(&item["name"]);
                        if name.to_lowercase().contains(&query)
                            && row(ui, name, self.selected == Some(i))
                        {
                            self.selected = Some(i);
                        }
                    }
                }
            });
    }

    pub fn inspector(&mut self, ui: &mut egui::Ui) {
        section(ui, "Inspector");
        let Some(screen) = self
            .scripts
            .preview
            .as_ref()
            .or_else(|| self.doc.screens.get(self.screen))
        else {
            ui.label("Select a screen to inspect it.");
            return;
        };
        let items = nodes(screen);
        let selected = self.selected.and_then(|i| items.get(i)).copied();
        let node = selected.unwrap_or(&screen["root"]);
        let props = self.simulation().properties(screen, node);
        let mut edit = None;
        let mut write = None;
        let mut event = None;
        let id = text(&node["id"]).to_owned();
        egui::ScrollArea::vertical()
            .id_salt(("props", self.selected, self.screen))
            .show(ui, |ui| {
                ui.heading(text(&node["name"]));
                ui.colored_label(MUTED, text(&node["objectType"]));
                if let Some(item) = selected
                    && self.project.is_some()
                    && !self.scripts.running()
                {
                    edit = object_actions(ui, item, &props, &self.language);
                    if let Some(action) = script_edit::object_actions(ui, &self.doc, screen, item) {
                        edit = Some(action);
                    }
                    if let Some(op) = &mut edit
                        && let Some(layer) =
                            array(&screen["root"]["children"]).iter().find(|layer| {
                                array(&layer["children"])
                                    .iter()
                                    .any(|child| std::ptr::eq(child, item))
                            })
                    {
                        op["layer"] = layer["name"].clone();
                    }
                }
                ui.separator();
                event = self.scripts.control_events(ui, self.screen, &id);
                if let Some(bindings) = node["properties"]["Dynamics"].as_object() {
                    section(ui, "Bindings");
                    for (key, binding) in bindings {
                        let tag = text(&binding["Tag"]);
                        let input = self.tags.get(tag);
                        ui.strong(key);
                        if let Some(value) = input {
                            ui.label(format!("{tag}  =  {}", display(value)));
                        }
                        ui.colored_label(ACCENT, format!("Value   {}", display(&props[key])));
                        // Inspect can still edit the raw simulated tag. In Run
                        // only direct bindings can deliver InputFinished safely.
                        let direct = binding["ObjectType"] == "HmiTagDynamic"
                            && binding["ValueConverter"].is_null()
                            && (binding["Indirect"].is_null()
                                || binding["Indirect"] == false
                                || text(&binding["Indirect"]).eq_ignore_ascii_case("false"));
                        if binding["Direction"] == "biDirectional"
                            && key == "ProcessValue"
                            && node["objectType"] == "HmiIOField"
                            && props["IOFieldType"] == "InputOutput"
                            && props["Authorization"].is_null()
                            && (!self.scripts.running() || direct)
                            && let Some(mut value) = input.cloned()
                            && tag_input(ui, &mut value)
                        {
                            write = Some((tag.to_owned(), value));
                        }
                        ui.push_id(key, |ui| {
                            ui.collapsing("Binding details", |ui| {
                                ui.monospace(serde_json::to_string_pretty(binding).unwrap());
                            });
                        });
                    }
                    ui.separator();
                }
                show_properties(ui, &props);
                ui.separator();
                section(ui, "Source");
                let path = text(&screen["sourcePath"]);
                ui.label(path);
                if let Some(bytes) = self.doc.files.get(&format!("source/{path}"))
                    && ui.button("View YAML").clicked()
                {
                    self.details = Some((
                        "Retained screen source".into(),
                        String::from_utf8_lossy(bytes).into_owned(),
                    ));
                }
            });
        if let Some((tag, value)) = write {
            self.input_finished(id.clone(), tag, value);
        }
        if let Some((event, args)) = event {
            self.fire(&id, &event, args);
        }
        if let Some(op) = edit {
            self.edit_screen(op);
        }
    }
}
