//! Keep authored input records separate from script writes. The replay
//! validator checks every placement before a draft can replace any inputs.
use super::*;
use deifinu::render::{display, plate_start};

pub(super) struct Draft {
    screen: usize,
    record: Value,
    placement: String,
    fields: BTreeMap<String, Field>,
}

struct Field {
    kind: String,
    explicit: bool,
    value: String,
}

impl Scripts {
    pub(crate) fn scenario_instances(&self) -> &[Value] {
        &self.instance_records
    }

    pub(crate) fn restore_instances(
        &mut self,
        doc: &Document,
        screen: usize,
        records: Vec<Value>,
    ) -> Result<()> {
        let scenario = if records.is_empty() {
            json!({})
        } else {
            json!({"schemaVersion":"0.5","instances":records})
        };
        self.load_instances(doc, screen, &scenario)?;
        self.reset_overlays(screen);
        Ok(())
    }

    pub(super) fn load_instances(
        &mut self,
        doc: &Document,
        screen: usize,
        scenario: &Value,
    ) -> Result<()> {
        let values = scenario::inputs(doc, scenario)?;
        if !values.is_empty() {
            let owner = |i| {
                doc.screens
                    .get(i)
                    .and_then(|s: &Value| catalog::device(text(&s["sourcePath"]), "screens"))
            };
            let device = owner(screen);
            ensure!(
                device.is_some() && values.keys().all(|&i| owner(i) == device),
                "Faceplate belongs to another device"
            );
        }
        self.instance_records = array(&scenario["instances"]).to_vec();
        self.instance_inputs = values;
        Ok(())
    }
}

impl Desk {
    pub(crate) fn edit_local_inputs(&mut self, route: Route) -> Result<()> {
        ensure!(
            !self.scripts.running() && self.edit.is_none(),
            "Return to Inspect first"
        );
        let (step, parent) = route.split_last().context("Select a faceplate")?;
        let host = Address {
            route: parent.to_vec(),
            id: step.item_id.clone(),
        };
        let hit = self
            .scene
            .find(&host)
            .filter(|h| h.operable && h.kind == "HmiFaceplateContainer")
            .context("This faceplate is unavailable")?;
        let (record, kinds) = scenario::placement(&self.doc, self.screen, &route)?;
        let def = &self.doc.definitions[&step.target_path];
        let saved = self
            .scripts
            .instance_inputs
            .get(&self.screen)
            .and_then(|v| v.get(&route));
        let mut fields = BTreeMap::new();
        for tag in array(&def["localTags"]) {
            let name = text(&tag["name"]);
            let Some(kind) = kinds.get(name) else {
                continue;
            };
            let initial = plate_start(tag);
            let value = saved.and_then(|m| m.get(name));
            let Some(current) = scope::coerce(kind, value.unwrap_or(&initial)) else {
                continue;
            };
            fields.insert(
                name.into(),
                Field {
                    kind: kind.clone(),
                    explicit: value.is_some(),
                    value: display(&current),
                },
            );
        }
        self.scripts.local_draft = Some(Draft {
            screen: self.screen,
            record,
            placement: hit.name.clone(),
            fields,
        });
        Ok(())
    }

    fn apply_local_inputs(&mut self, mut draft: Draft) -> Result<()> {
        ensure!(
            !self.scripts.running() && self.screen == draft.screen,
            "The active screen changed"
        );
        let mut records = self.scripts.instance_records.clone();
        let mut values = Values::new();
        for (name, field) in draft.fields {
            if field.explicit {
                let v = scope::coerce(&field.kind, &Value::String(field.value))
                    .with_context(|| format!("Invalid {} value for {name}", field.kind))?;
                values.insert(name, v);
            }
        }
        records.retain(|v| {
            v["rootScreen"] != draft.record["rootScreen"] || v["route"] != draft.record["route"]
        });
        if !values.is_empty() {
            draft.record["values"] = json!(values);
            records.push(draft.record);
        }
        self.scripts
            .restore_instances(&self.doc, self.screen, records)?;
        self.status = format!("{} · Scenario inputs updated", draft.placement);
        self.invalidate();
        Ok(())
    }

    pub(super) fn local_input_dialog(&mut self, ctx: &egui::Context) {
        let Some(mut draft) = self.scripts.local_draft.take() else {
            return;
        };
        let mut save = false;
        let mut cancel = false;
        let modal = egui::Modal::new(egui::Id::unique("faceplate inputs")).show(ctx, |ui| {
            ui.set_width(420.);
            ui.heading("Local scenario inputs");
            ui.strong(&draft.placement);
            if draft.fields.is_empty() {
                ui.label("No editable private tags. Linked tags use their upstream values.");
                cancel = ui.button("Close").clicked();
                return;
            }
            ui.label("Check a tag to set a value for this placement. Uncheck it to restore its start value.");
            let mut valid = true;
            egui::ScrollArea::vertical().max_height(ctx.content_rect().height() * 0.48).show(ui, |ui| {
                for (name, field) in &mut draft.fields {
                    ui.push_id(name, |ui| {
                        ui.checkbox(&mut field.explicit, format!("{name} · {}",field.kind));
                        if field.explicit {
                            ui.add(egui::TextEdit::singleline(&mut field.value).desired_width(f32::INFINITY).char_limit(65536));
                            if scope::coerce(&field.kind, &Value::String(field.value.clone())).is_none() {
                                ui.colored_label(Color::DARK_RED, format!("Enter a valid {} value",field.kind));
                                valid = false;
                            }
                        }
                    });
                }
            });
            ui.separator();
            ui.horizontal(|ui| {
                save = ui.add_enabled(valid, egui::Button::new("Apply inputs")).clicked();
                cancel = ui.button("Cancel").clicked();
            });
        });
        if save {
            let result = self.apply_local_inputs(draft);
            self.report(result);
        } else if !cancel && !modal.should_close() {
            self.scripts.local_draft = Some(draft);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::tests::{demo, drain, run};
    use super::*;

    fn fixture() -> Desk {
        let mut desk = demo();
        let mut doc = std::mem::take(&mut desk.doc);
        let path = "faceplates/BitToggle/1.0/definition.json";
        let def = doc.definitions.get_mut(path).unwrap();
        def["localTags"].as_array_mut().unwrap().extend([
            json!({"name":"Private","dataType":"Int","startValue":"8"}),
            json!({"name":"Armed","dataType":"Bool"}),
            json!({"name":"Locked","dataType":"Int","readOnly":true}),
        ]);
        def["scriptModules"][0]["scripts"][0]["code"] =
            json!("export function Toggle_OnDown(){Tags.SysFct.IncreaseTag('Private',1);}");
        doc.files
            .insert(path.into(), serde_json::to_vec(def).unwrap());
        desk.install(doc, None);
        desk.refresh_scene().unwrap();
        desk
    }

    #[test]
    fn inspector_can_set_clear_and_save_explicit_private_inputs_without_freezing_run_outputs()
    -> Result<()> {
        let mut desk = fixture();
        let left = desk.scene.hit(110., 20.).unwrap().address.clone();
        let right = desk.scene.hit(330., 20.).unwrap().address.clone();
        desk.edit_local_inputs(left.route.clone())?;
        let ctx = egui::Context::default();
        ctx.run_ui(Default::default(), |ui| desk.local_input_dialog(ui.ctx()))
            .drop_without_applying_deltas();
        let mut draft = desk.scripts.local_draft.take().unwrap();
        assert_eq!(draft.fields.len(), 2);
        assert!(!draft.fields.contains_key("Bits") && !draft.fields.contains_key("Locked"));
        for field in draft.fields.values_mut() {
            field.explicit = true;
            field.value = "0".into();
        }
        desk.apply_local_inputs(draft)?;
        assert_eq!(desk.scripts.overlays.locals[&left.route]["Armed"], false);
        assert!(!desk.scripts.overlays.locals.contains_key(&right.route));
        run(&mut desk);
        assert!(desk.edit_local_inputs(left.route.clone()).is_err());
        desk.fire_at(&left, "Down", vec![]);
        drain(&mut desk);
        assert_eq!(desk.scripts.overlays.locals[&left.route]["Private"], 1);
        let folder = tempfile::tempdir()?;
        let path = folder.path().join("Inputs.json");
        desk.doc.save_simulation(
            &path,
            "Inputs",
            &desk.inputs,
            None,
            desk.scripts.scenario_instances(),
        )?;
        let saved: Value = serde_json::from_slice(&std::fs::read(path)?)?;
        assert_eq!(saved["schemaVersion"], "0.5");
        assert_eq!(
            saved["instances"][0]["values"],
            json!({"Private":0,"Armed":false})
        );
        let replay = scenario::inputs(&desk.doc, &saved)?;
        assert_eq!(replay[&0][&left.route]["Private"], 0);
        desk.stop_scripts();
        desk.edit_local_inputs(left.route.clone())?;
        let mut draft = desk.scripts.local_draft.take().unwrap();
        for field in draft.fields.values_mut() {
            field.explicit = false;
        }
        desk.apply_local_inputs(draft)?;
        assert!(
            desk.scripts.overlays.locals.is_empty() && desk.scripts.scenario_instances().is_empty()
        );
        Ok(())
    }

    #[test]
    fn invalid_or_outdated_local_drafts_do_not_change_any_inputs() -> Result<()> {
        let mut desk = fixture();
        let route = desk.scene.hit(110., 20.).unwrap().address.route.clone();
        for stale in [false, true] {
            desk.edit_local_inputs(route.clone())?;
            let mut draft = desk.scripts.local_draft.take().unwrap();
            let field = draft.fields.get_mut("Private").unwrap();
            field.explicit = true;
            field.value = if stale { "7" } else { "32768" }.into();
            if stale {
                desk.doc
                    .files
                    .get_mut("screens/Main.json")
                    .unwrap()
                    .push(b' ');
            }
            assert!(desk.apply_local_inputs(draft).is_err());
            assert!(
                desk.scripts.instance_inputs.is_empty()
                    && desk.scripts.scenario_instances().is_empty()
            );
        }
        Ok(())
    }
}
