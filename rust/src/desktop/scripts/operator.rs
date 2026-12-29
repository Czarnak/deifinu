//! Operator gestures can run without a JavaScript worker. Local control
//! values live in the scene overlay for one placement, never in the file.
use super::*;
use deifinu::render::{Hit, controls};

mod field;
#[cfg(test)]
mod tests;

#[derive(Default)]
pub(super) struct Operator {
    pub(super) manual: bool,
    drag: Option<(Address, f64)>,
    choice: Option<(Address, String)>,
    pub(super) field: Option<field::Input>,
    pub(crate) clock: Option<chrono::NaiveDateTime>,
}

fn bound(hit: &Hit, key: &str) -> bool {
    let dynamics = &hit.properties["Dynamics"];
    if dynamics.is_null() {
        return false;
    }
    let Some(map) = dynamics.as_object() else {
        return true;
    };
    let targets = |s: &str| {
        s.trim_start_matches('.')
            .split(['.', '['])
            .next()
            .is_some_and(|p| p.eq_ignore_ascii_case(key))
    };
    map.iter()
        .any(|(k, b)| targets(k) || targets(text(&b["Property"])) || targets(text(&b["property"])))
}

pub(super) fn local_control(hit: &Hit) -> bool {
    hit.operable
        && !bound(hit, "ProcessValue")
        && (hit.kind != "HmiCheckBoxGroup" || !bound(hit, "SelectionItems"))
}

impl Scripts {
    pub(crate) fn operating(&self) -> bool {
        self.operator.manual || self.running()
    }

    pub(crate) fn clock(&self) -> chrono::NaiveDateTime {
        self.operator
            .clock
            .unwrap_or_else(|| chrono::Local::now().naive_local())
    }

    pub(super) fn clear_controls(&mut self) {
        self.operator = Operator {
            manual: self.operator.manual,
            ..Default::default()
        };
    }
}

impl Desk {
    pub(crate) fn update_clock(&mut self, ctx: &egui::Context) {
        if self.scripts.operator.clock.is_some() && !self.scripts.operating() {
            return;
        }
        if !self.scene.items.iter().any(|hit| hit.kind == "HmiClock") {
            return;
        }
        let now = chrono::Local::now().naive_local();
        let second = now.and_utc().timestamp();
        if self
            .scripts
            .operator
            .clock
            .is_none_or(|old| old.and_utc().timestamp() != second)
        {
            self.scripts.operator.clock = Some(now);
            self.texture = None;
        }
        if self.scripts.operating() {
            ctx.request_repaint_after(Duration::from_millis(
                1000 - u64::from(now.and_utc().timestamp_subsec_millis()),
            ));
        }
    }

    fn local_value(&mut self, address: &Address, key: &str, value: Value) {
        let properties = self
            .scripts
            .overlays
            .properties
            .entry(address.clone())
            .or_insert_with(|| json!({}));
        if properties[key] != value {
            properties[key] = value;
            self.invalidate();
        }
    }

    pub(super) fn begin_control(&mut self, id: &Address, x: f64, y: f64) {
        self.scripts.operator.drag = None;
        self.scripts.operator.choice = None;
        let Some(hit) = self.scene.find(id).filter(|h| local_control(h)) else {
            return;
        };
        if hit.kind == "HmiSlider" {
            self.scripts.operator.drag =
                controls::slider_grab(hit, x, y).map(|offset| (id.clone(), offset));
        }
        if hit.kind == "HmiCheckBoxGroup" {
            self.scripts.operator.choice =
                controls::checkbox_at(hit, x, y).map(|key| (id.clone(), key));
        }
    }

    pub(super) fn drag_control(&mut self, x: f64, y: f64) {
        let Some((id, offset)) = self.scripts.operator.drag.clone() else {
            return;
        };
        if let Some(hit) = self
            .scene
            .find(&id)
            .filter(|h| h.kind == "HmiSlider" && local_control(h))
            && let Some(n) = controls::slider_drag(hit, x, y, offset)
        {
            self.local_value(&id, "ProcessValue", json!(n));
        } else {
            self.scripts.operator.drag = None;
        }
    }

    pub(super) fn end_drag(&mut self) {
        self.scripts.operator.drag = None;
    }

    pub(super) fn control_key(&mut self, id: &Address, key: egui::Key) {
        let Some(hit) = self.scene.find(id).filter(|h| local_control(h)) else {
            return;
        };
        if hit.kind == "HmiSlider" {
            let current = self
                .scripts
                .overlays
                .properties
                .get(id)
                .and_then(|p| p.get("ProcessValue"))
                .unwrap_or(&hit.properties["ProcessValue"]);
            if let Some(n) = controls::slider_key_from(hit, key.name(), current) {
                self.local_value(id, "ProcessValue", json!(n));
            }
        } else if hit.kind == "HmiCheckBoxGroup" {
            let keys = controls::checkbox_keys(hit);
            if keys.is_empty() {
                return;
            }
            let current = self
                .scripts
                .operator
                .choice
                .as_ref()
                .filter(|(a, _)| a == id)
                .and_then(|(_, key)| keys.iter().position(|k| k == key))
                .unwrap_or_default();
            let index = match key {
                egui::Key::ArrowUp | egui::Key::ArrowLeft => current.saturating_sub(1),
                egui::Key::ArrowDown | egui::Key::ArrowRight => (current + 1).min(keys.len() - 1),
                egui::Key::Home => 0,
                egui::Key::End => keys.len() - 1,
                _ => current,
            };
            self.scripts.operator.choice = Some((id.clone(), keys[index].clone()));
        }
    }

    pub(super) fn activate_control(&mut self, id: &Address, point: Option<(f64, f64)>) {
        if !self.scripts.operating() || self.editing() || self.wireframe {
            return;
        }
        let Some(hit) = self.scene.find(id).filter(|h| h.operable) else {
            return;
        };
        match hit.kind.as_str() {
            "HmiToggleSwitch" => {
                let next = json!(!controls::toggle_on(&hit.properties));
                if bound(hit, "IsAlternateState") {
                    if let Some(target) = self.writable(id)
                        && let Some(value) = target.coerce(&next)
                    {
                        self.set_tag_from(target.name, value, "Switch");
                    }
                } else {
                    self.local_value(id, "IsAlternateState", next);
                }
            }
            "HmiCheckBoxGroup" if local_control(hit) => {
                let Some((_, key)) = self
                    .scripts
                    .operator
                    .choice
                    .as_ref()
                    .filter(|(a, _)| a == id)
                else {
                    return;
                };
                if let Some((x, y)) = point
                    && controls::checkbox_at(hit, x, y).as_ref() != Some(key)
                {
                    return;
                }
                if let Some(on) = controls::checkbox_on(hit, key) {
                    let mut items = hit.properties["SelectionItems"].clone();
                    items[key]["IsSelected"] = json!(!on);
                    self.local_value(id, "SelectionItems", items);
                }
            }
            _ => {}
        }
    }

    // Observe actual transitions, including external simulated tag writes.
    // Keep the depth of the action that caused the change to bound feedback.
    pub(super) fn observe_switches(&self, s: &mut Session) -> Result<()> {
        let mut states = BTreeMap::new();
        let mut changes = Vec::new();
        for (&index, slot) in &s.instances {
            let b = &self.scripts.catalog.bindings[slot.index];
            if b.interface_event()
                || !matches!(&b.trigger,Trigger::Event(name) if name=="StateChanged")
            {
                continue;
            }
            let Some(on) = self
                .scene
                .find(&slot.address)
                .filter(|h| h.operable)
                .and_then(Hit::toggle_state)
            else {
                continue;
            };
            if s.switches.get(&index).is_some_and(|old| *old != on) {
                changes.push((index, on));
            }
            states.insert(index, on);
        }
        s.switches = states;
        for (index, on) in changes {
            s.enqueue(index, s.next_depth.max(1), vec![json!(on)], None)?;
        }
        Ok(())
    }
}
