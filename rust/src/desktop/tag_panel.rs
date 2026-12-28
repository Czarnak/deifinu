//! Device-scoped inputs. An edit is tied to the value the user saw when
//! typing started. Never apply a stale draft over an arriving worker write.
use super::*;
use deifinu::bundle::tags::{Inventory, Tag, Values, device, parse};
use deifinu::render::display;
use serde_json::json;

#[derive(Default)]
pub(super) struct Panel {
    scope: Option<String>,
    inventory: Inventory,
    other: BTreeMap<Option<String>, Session>,
    drafts: BTreeMap<String, Edit>,
    pub log_open: bool,
    log_query: String,
    earlier: usize,
}

struct Session {
    values: Values,
    inputs: Values,
    scenario: Option<usize>,
    placements: Vec<Value>,
}

struct Edit {
    baseline: Value,
    buffer: String,
    invalid: bool,
}

#[derive(Default)]
struct Actions {
    write: Option<(String, Value)>,
    reset: Vec<String>,
    uses: Option<String>,
}
pub(super) fn log(
    entries: &mut VecDeque<String>,
    name: &str,
    old: &Value,
    new: &Value,
    source: &str,
) {
    if entries.len() == 2000 {
        entries.pop_back();
    }
    let short = |v: &Value| match v.as_str() {
        Some(s) if s.len() > 1024 => format!("{}…", s.chars().take(1024).collect::<String>()),
        _ => display(v),
    };
    let time = chrono::Local::now();
    entries.push_front(format!(
        "{}    {source}    {name:.256}    {} -> {}",
        time.format("%H:%M:%S%.3f"),
        short(old),
        short(new)
    ));
}

fn matches(tag: &Tag, query: &str) -> bool {
    query.is_empty()
        || tag.path.to_lowercase().contains(query)
        || tag.kind.to_lowercase().contains(query)
        || tag.children.iter().any(|child| matches(child, query))
}

fn reset_group(tag: &Tag, changes: &mut Actions) {
    if tag.children.is_empty() && tag.writable {
        changes.reset.push(tag.path.clone());
    }
    for child in &tag.children {
        reset_group(child, changes);
    }
}

struct Rows<'a> {
    values: &'a Values,
    drafts: &'a mut BTreeMap<String, Edit>,
    changes: Actions,
}
impl Rows<'_> {
    fn branch(&mut self, ui: &mut egui::Ui, tag: &Tag, query: &str) {
        if !matches(tag, query) {
            return;
        }
        ui.push_id(&tag.path, |ui| {
            if !tag.children.is_empty() {
                let visible = if query.is_empty() { None } else { Some(true) };
                egui::CollapsingHeader::new(&tag.name)
                    .open(visible)
                    .show(ui, |ui| {
                        ui.horizontal_wrapped(|ui| {
                            ui.weak(&tag.kind);
                            if tag.writable && ui.small_button("Reset group").clicked() {
                                reset_group(tag, &mut self.changes);
                            }
                            if ui.link("Where used").clicked() {
                                self.changes.uses = Some(tag.path.clone());
                            }
                        });
                        let child_query = if tag.kind.to_lowercase().contains(query) {
                            ""
                        } else {
                            query
                        };
                        for child in &tag.children {
                            self.branch(ui, child, child_query);
                        }
                    });
            } else {
                ui.horizontal_wrapped(|ui| {
                    ui.strong(&tag.name).on_hover_text(&tag.path);
                    ui.weak(&tag.kind);
                });
                match self.values.get(&tag.path) {
                    None => {
                        ui.weak("Unavailable or ambiguous");
                    }
                    Some(value) if !tag.writable => {
                        ui.monospace(display(value));
                    }
                    Some(value) => {
                        self.entry(ui, tag, value);
                        ui.horizontal_wrapped(|ui| {
                            if ui.small_button("Reset").clicked() {
                                self.changes.reset.push(tag.path.clone());
                            }
                            if !tag.path.starts_with('@') && ui.link("Where used").clicked() {
                                self.changes.uses = Some(tag.path.clone());
                            }
                        });
                    }
                }
                ui.separator();
            }
        });
    }

    fn entry(&mut self, ui: &mut egui::Ui, tag: &Tag, value: &Value) {
        if (tag.kind.eq_ignore_ascii_case("Bool")
            || tag.kind.eq_ignore_ascii_case("ChromDatatype_Bool"))
            && let Some(mut on) = value.as_bool()
        {
            let label = if on { "On" } else { "Off" };
            if ui.checkbox(&mut on, label).changed() {
                self.changes.write = Some((tag.path.clone(), json!(on)));
            }
            return;
        }
        let name = &tag.path;
        if self.drafts.get(name).is_some_and(|e| e.baseline != *value) {
            self.drafts.remove(name);
        }
        let mut buffer = self
            .drafts
            .get(name)
            .map_or_else(|| display(value), |e| e.buffer.clone());
        let response = ui.add(
            egui::TextEdit::singleline(&mut buffer)
                .desired_width(f32::INFINITY)
                .char_limit(65536),
        );
        if response.changed() {
            self.drafts.insert(
                name.clone(),
                Edit {
                    baseline: value.clone(),
                    buffer,
                    invalid: false,
                },
            );
        }
        if response.lost_focus() {
            if ui.input(|i| i.key_pressed(egui::Key::Escape)) {
                self.drafts.remove(name);
            } else if let Some(draft) = self.drafts.get_mut(name) {
                if let Some(candidate) = parse(&tag.kind, &draft.buffer) {
                    self.changes.write = Some((name.clone(), candidate));
                    self.drafts.remove(name);
                } else {
                    draft.invalid = true;
                }
            }
        }
        if self.drafts.get(name).is_some_and(|v| v.invalid) {
            ui.colored_label(
                ui.visuals().error_fg_color,
                format!("Invalid {} value. Esc cancels.", tag.kind),
            );
        }
    }
}

impl Desk {
    pub(super) fn load_device(&mut self, reset: bool) {
        let scope = self
            .doc
            .screens
            .get(self.screen)
            .and_then(|s| device(text(&s["sourcePath"]), "screens"));
        let panel = &mut self.tag_panel;
        let switched = panel.scope != scope;
        if !reset && !switched {
            return;
        }
        panel.drafts.clear();
        if switched {
            if !self.tags.is_empty() {
                panel.other.insert(
                    panel.scope.take(),
                    Session {
                        values: std::mem::take(&mut self.tags),
                        inputs: std::mem::take(&mut self.inputs),
                        scenario: self.scenario,
                        placements: self.scripts.scenario_instances().to_vec(),
                    },
                );
            }
            panel.scope = scope;
        }
        panel.inventory = Inventory::read(&self.doc, panel.scope.as_deref());
        if !reset {
            let saved = panel.other.remove(&panel.scope);
            let records = saved
                .as_ref()
                .map(|s| s.placements.clone())
                .unwrap_or_default();
            if let Err(e) = self
                .scripts
                .restore_instances(&self.doc, self.screen, records)
            {
                self.scripts.set_instances(&self.doc, self.screen, None);
                self.error = Some(format!("Local inputs could not be restored. {e:#}"));
            }
            if let Some(saved) = saved {
                self.tags = saved.values;
                self.inputs = saved.inputs;
                self.scenario = saved.scenario;
                return;
            }
            self.scenario = None;
        }
        let values = panel.inventory.values(&self.doc, self.scenario);
        self.inputs.clear();
        if let Some(input) = self
            .scenario
            .and_then(|i| self.doc.scenarios[i]["values"].as_object())
        {
            for name in input.keys() {
                if let Some(value) = values.get(name) {
                    self.inputs.insert(name.clone(), value.clone());
                }
            }
        }
        if reset {
            let origin = if self.scenario.is_some() {
                "Scenario"
            } else {
                "Reset"
            };
            for (name, value) in &values {
                if let Some(old) = self.tags.get(name)
                    && old != value
                {
                    log(&mut self.writes, name, old, value, origin);
                }
            }
        }
        self.tags = values;
    }

    pub(super) fn sync_identity(&mut self) {
        if let Some(user) = self.scripts.scenario_user()
            && self.tags.get("@UserName") != Some(&user["name"])
        {
            self.inputs.remove("@UserName");
            self.record_tag("@UserName".into(), user["name"].clone(), "Simulated user");
        }
    }

    fn reset_tag(&mut self, name: &str) {
        self.tag_panel.drafts.remove(name);
        let start = if name == "@UserName" {
            Some(json!(""))
        } else {
            self.tag_panel.inventory.start.get(name).cloned()
        };
        if let Some(value) = start {
            self.inputs.remove(name);
            if self.tags.get(name) != Some(&value) {
                self.tag_changed(name);
                self.record_tag(name.to_owned(), value, "Reset");
            }
        }
    }

    pub(super) fn show_tag_panel(&mut self, ui: &mut egui::Ui, query: &str) {
        let panel = &mut self.tag_panel;
        let inventory = &panel.inventory;
        if inventory.limited {
            ui.label("The tag inventory exceeds the simulation limit.");
            return;
        }
        if let Some(device) = panel.scope.as_ref().filter(|s| *s != ".") {
            ui.weak(device);
        }
        let mut rows = Rows {
            values: &self.tags,
            drafts: &mut panel.drafts,
            changes: Actions::default(),
        };
        egui::ScrollArea::vertical()
            .id_salt(("tag tables", &panel.scope))
            .show(ui, |ui| {
                let mut found = false;
                for (i, table) in inventory.tables.iter().enumerate() {
                    let filter = if table.name.to_lowercase().contains(query) {
                        ""
                    } else {
                        query
                    };
                    if !table.tags.iter().any(|tag| matches(tag, filter)) {
                        continue;
                    }
                    found = true;
                    egui::CollapsingHeader::new(&table.name)
                        .id_salt((&table.source, &table.name))
                        .default_open(i == 0)
                        .open((!query.is_empty()).then_some(true))
                        .show(ui, |ui| {
                            for tag in &table.tags {
                                rows.branch(ui, tag, filter);
                            }
                        })
                        .header_response
                        .on_hover_text(&table.source);
                }
                if inventory.tables.is_empty() {
                    for (name, value) in &self.tags {
                        if name.starts_with('@') || !name.to_lowercase().contains(query) {
                            continue;
                        }
                        found = true;
                        let kind = if value.is_boolean() {
                            "Bool"
                        } else if value.is_number() {
                            "LReal"
                        } else {
                            "String"
                        };
                        rows.branch(
                            ui,
                            &Tag {
                                name: name.clone(),
                                path: name.clone(),
                                kind: kind.into(),
                                children: vec![],
                                writable: true,
                            },
                            "",
                        );
                    }
                }
                let user = "@UserName";
                let system = query.is_empty() || "system tags".contains(query);
                let language = system || "@currentlanguage".contains(query);
                let username = system || "@username".contains(query);
                if language || username {
                    found = true;
                    egui::CollapsingHeader::new("System tags")
                        .open((!query.is_empty()).then_some(true))
                        .show(ui, |ui| {
                            if language {
                                ui.strong("@CurrentLanguage");
                                ui.label(format!(
                                    "{} · {}",
                                    self.language,
                                    deifinu::render::language_id(&self.language)
                                ));
                            }
                            if username {
                                if let Some(login) = self.scripts.scenario_user() {
                                    ui.strong(user);
                                    ui.monospace(text(&login["name"]));
                                    ui.weak("Change in Simulated user");
                                } else {
                                    rows.branch(
                                        ui,
                                        &Tag {
                                            name: user.into(),
                                            path: user.into(),
                                            kind: "String".into(),
                                            writable: true,
                                            children: vec![],
                                        },
                                        "",
                                    );
                                }
                            }
                        });
                }
                if !found {
                    ui.weak("No matching tags.");
                }
            });
        let changes = rows.changes;
        if let Some((name, value)) = changes.write {
            self.set_tag(name, value);
        }
        for name in changes.reset {
            self.reset_tag(&name);
        }
        if let Some(name) = changes.uses {
            self.tag_uses(name, self.tag_panel.scope.clone());
        }
    }

    pub(super) fn write_log(&mut self, ctx: &egui::Context) {
        let panel = &mut self.tag_panel;
        if !panel.log_open {
            return;
        }
        egui::Window::new("Write log")
            .open(&mut panel.log_open)
            .default_width(620.)
            .show(ctx, |ui| {
                ui.horizontal_wrapped(|ui| {
                    if ui
                        .add(
                            egui::TextEdit::singleline(&mut panel.log_query)
                                .hint_text("Filter by tag, value or source"),
                        )
                        .changed()
                    {
                        panel.earlier = 0;
                    }
                    ui.weak(format!("{} / 2,000 writes", self.writes.len()));
                });
                let query = panel.log_query.to_lowercase();
                let limit = 100 + panel.earlier;
                let entries: Vec<_> = self
                    .writes
                    .iter()
                    .filter(|s| query.is_empty() || s.to_lowercase().contains(&query))
                    .collect();
                if entries.is_empty() {
                    ui.label(if self.writes.is_empty() {
                        "No writes yet."
                    } else {
                        "No matching writes."
                    });
                    return;
                }
                ui.strong("Time           Source           Tag           Old → New");
                egui::ScrollArea::both().max_height(380.).show_rows(
                    ui,
                    20.,
                    limit.min(entries.len()),
                    |ui, range| {
                        for entry in &entries[range] {
                            ui.add(egui::Label::new(Text::new(*entry).monospace()).extend());
                        }
                    },
                );
                if limit < entries.len() && ui.button("Show earlier writes").clicked() {
                    panel.earlier += 100;
                }
            });
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn same_named_device_inputs_stay_local_across_navigation() {
        let mut desk = Desk::default();
        desk.script_demo().unwrap();
        let mut doc = std::mem::take(&mut desk.doc);
        doc.screens[1]["sourcePath"] = json!("Second/Screens/Main.screen.hmi.yml");
        doc.libraries.insert("source/Second/HMI tags/Other.hmi.yml".into(),json!({
            "TagTables":{"Other":{"SimpleTags":{"Setpoint":{"DataType":"Int","StartValue":"9"}}}}
        }));
        desk.install(doc, None);
        assert_eq!(desk.tags["Setpoint"], 4);
        desk.set_tag("Setpoint".into(), json!(21));
        desk.switch_screen(1);
        assert_eq!(desk.tags["Setpoint"], 9);
        assert!(!desk.tags.contains_key("Pressed") && desk.inputs.is_empty());
        desk.set_tag("Setpoint".into(), json!(0));
        desk.switch_screen(0);
        assert_eq!(desk.tags["Setpoint"], 21);
        desk.reset_tag("Setpoint");
        assert_eq!(desk.tags["Setpoint"], 4);
        assert!(desk.inputs.is_empty());
        desk.switch_screen(1);
        assert_eq!(desk.tags["Setpoint"], 0);
        assert_eq!(desk.inputs["Setpoint"], 0);
    }
    #[test]
    fn log_and_resets_keep_authored_inputs_separate_from_scripts() {
        let mut desk = Desk::default();
        desk.example().unwrap();
        assert!(desk.writes.is_empty());
        desk.scenario = Some(1);
        desk.apply_scenario();
        assert!(
            desk.writes
                .iter()
                .any(|e| e.contains("Scenario") && e.contains("DemoBit"))
        );
        desk.set_tag_from("DemoSetpoint".into(), json!(0), "I/O field");
        desk.record_tag("DemoSetpoint".into(), json!(10), "Timer · Tick");
        assert_eq!(desk.inputs["DemoSetpoint"], 0);
        assert!(desk.writes[0].contains("Timer · Tick"));
        assert!(desk.writes[1].contains("I/O field"));
        desk.reset_tag("DemoSetpoint");
        assert_eq!(desk.tags["DemoSetpoint"], 42);
        assert!(!desk.inputs.contains_key("DemoSetpoint"));
        assert_eq!(desk.inputs["DemoBit"], false);
        desk.tag_uses("DemoSetpoint".into(), desk.tag_panel.scope.clone());
        assert!(desk.usages.open());
    }

    #[test]
    fn tag_browser_draws_filters_and_scrolling_write_history() {
        let ctx = egui::Context::default();
        let mut desk = Desk::default();
        desk.example().unwrap();
        desk.show_tags = true;
        desk.tag_panel.log_open = true;
        for i in 0..105 {
            desk.set_tag("DemoSpeed".into(), json!(i));
        }
        for query in ["", "dint", "speed", "system", "absent"] {
            desk.query = query.into();
            let input = egui::RawInput {
                screen_rect: Some(egui::Rect::from_min_size(
                    egui::Pos2::ZERO,
                    vec2(1280., 810.),
                )),
                ..Default::default()
            };
            let mut output = ctx.run_ui(input, |ui| desk.draw(ui));
            output.textures_delta.clear();
            assert!(!output.shapes.is_empty());
            assert!(desk.error.is_none());
        }
    }
}
