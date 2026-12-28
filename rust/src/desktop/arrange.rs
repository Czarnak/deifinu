//! Root object editing. Keep selection order independent from paint order and
//! submit one draft per gesture so reference checks and undo stay atomic.
use super::*;
use deifinu::edits::catalogue;
use egui::{Ui, Vec2};
use serde_json::json;
use std::collections::{BTreeSet, HashMap};

mod clipboard;
pub(crate) mod series;
#[cfg(test)]
mod tests;
mod toolbar;

pub(super) struct Arrange {
    additional: Vec<usize>,
    clipboard: Option<clipboard::Clipboard>,
    pub grid: bool,
    pub snapping: bool,
    pub step: i32,
    pub points: bool,
    pub panel: Option<Box<properties::Panel>>,
}

impl Default for Arrange {
    fn default() -> Self {
        Self {
            additional: vec![],
            clipboard: None,
            grid: false,
            snapping: true,
            step: 10,
            points: false,
            panel: None,
        }
    }
}

impl Arrange {
    pub fn clear_selection(&mut self) {
        self.additional.clear();
        self.points = false;
        self.panel = None;
    }

    pub fn additional(&self) -> &[usize] {
        &self.additional
    }

    pub fn set_additional(&mut self, indexes: Vec<usize>) {
        self.additional = indexes;
        self.points = false;
        self.panel = None;
    }

    pub fn contains(&self, index: usize) -> bool {
        self.additional.contains(&index)
    }

    pub fn snap(&self, point: Vec2, alt: bool) -> Vec2 {
        let step = if self.snapping && !alt {
            self.step.max(1) as f32
        } else {
            1.
        };
        (point / step).round() * step
    }
}

impl Desk {
    pub(super) fn arranged_indices(&self) -> Vec<usize> {
        if self.inspected.is_some() {
            return vec![];
        }
        let Some(primary) = self.selected else {
            return vec![];
        };
        let mut indices = vec![primary];
        indices.extend_from_slice(&self.arrange.additional);
        indices
    }

    pub(super) fn arrange_click(&mut self, address: Option<Address>, extend: bool) {
        let Some(address) = address else {
            if !extend {
                self.selected = None;
                self.inspected = None;
                self.arrange.clear_selection();
            }
            return;
        };
        if !extend || !self.editing() || self.inspected.is_some() || !address.route.is_empty() {
            self.select_address(address);
            return;
        }
        let Some(screen) = self.doc.screens.get(self.screen) else {
            return;
        };
        let Some(i) = nodes(screen)
            .iter()
            .position(|node| node["id"] == address.id)
        else {
            return;
        };
        self.arrange.points = false;
        self.arrange.panel = None;
        if self.selected == Some(i) {
            self.selected =
                (!self.arrange.additional.is_empty()).then(|| self.arrange.additional.remove(0));
        } else if let Some(pos) = self.arrange.additional.iter().position(|n| *n == i) {
            self.arrange.additional.remove(pos);
        } else if self.selected.is_none() {
            self.selected = Some(i);
        } else {
            self.arrange.additional.push(i);
        }
    }

    pub(super) fn arrange_all(&mut self) {
        self.arrange.clear_selection();
        self.inspected = None;
        let mut indices = self
            .doc
            .screens
            .get(self.screen)
            .into_iter()
            .flat_map(nodes)
            .enumerate()
            .filter(|(_, n)| self.wireframe || n["visible"] != false)
            .map(|(i, _)| i);
        self.selected = indices.next();
        self.arrange.additional = indices.collect();
    }

    pub(super) fn arrange_delete(&mut self) {
        let Some(screen) = self.doc.screens.get(self.screen) else {
            return;
        };
        let items = selected(screen, &self.arranged_indices());
        let ops = items
            .iter()
            .filter(|item| !item.covered)
            .map(|item| item.operation("deleteItem"))
            .collect::<Vec<_>>();
        if !ops.is_empty() {
            self.edit_operations(ops);
        }
    }
}

#[derive(Clone, Copy)]
pub(super) struct Item<'a> {
    pub node: &'a Value,
    pub layer: &'a Value,
    parent: &'a Value,
    position: usize,
    /// An ancestor is already selected, so moving or deleting it includes us.
    pub covered: bool,
    pub parent_angle: f32,
}

impl Item<'_> {
    pub fn operation(&self, op: &str) -> Value {
        json!({"op":op,"item":self.node["name"],"layer":self.layer["name"]})
    }
    pub fn address(&self) -> Address {
        Address {
            route: vec![],
            id: text(&self.node["id"]).to_owned(),
        }
    }
    fn top_level(&self) -> bool {
        std::ptr::eq(self.parent, self.layer)
    }
    fn group(&self) -> bool {
        self.node["objectType"] == "HmiGroup"
    }
    pub fn bounds(&self, scene: &Scene) -> [f32; 4] {
        if let Some(hit) = scene.find(&self.address()) {
            hit.bounds.map(|x| x as f32)
        } else {
            ["x", "y", "width", "height"]
                .map(|k| number(&self.node["geometry"][k]).unwrap_or_default() as f32)
        }
    }
    pub fn rotation(&self) -> f32 {
        number(&self.node["properties"]["RotationAngle"]).unwrap_or_default() as f32
    }
    pub fn fixed(&self) -> bool {
        let pivot = &self.node["properties"]["RotationCenterPlacement"];
        pivot == 2 || matches!(text(pivot), "2" | "AbsoluteToContainer")
    }
    /// Translation is in parent coordinates, except when the shape's own
    /// rotation is about an absolute point fixed in the enclosing container.
    pub fn movement(&self, delta: Vec2) -> Option<Value> {
        let angle = self.parent_angle + if self.fixed() { self.rotation() } else { 0. };
        let local = (egui::emath::Rot2::from_angle(-angle.to_radians()) * delta).round();
        if local == Vec2::ZERO {
            return None;
        }
        let mut op = self.operation("moveItemBy");
        op["dx"] = json!(local.x as i32);
        op["dy"] = json!(local.y as i32);
        Some(op)
    }
}

/// Traverse projected source once, tracking geometry indices just as nodes()
/// does. Selection indices are short-lived and never enter an edit operation.
pub(super) fn selected<'a>(screen: &'a Value, indices: &[usize]) -> Vec<Item<'a>> {
    struct Search<'a> {
        wanted: HashMap<usize, usize>,
        result: Vec<Option<Item<'a>>>,
        index: usize,
    }
    impl<'a> Search<'a> {
        fn walk(&mut self, layer: &'a Value, parent: &'a Value, angle: f32, covered: bool) {
            for (position, node) in array(&parent["children"]).iter().enumerate() {
                let mut selected = false;
                if node["geometry"].is_object() {
                    if let Some(&slot) = self.wanted.get(&self.index) {
                        selected = true;
                        self.result[slot] = Some(Item {
                            node,
                            parent,
                            layer,
                            position,
                            covered,
                            parent_angle: angle,
                        });
                    }
                    self.index += 1;
                }
                if !array(&node["children"]).is_empty() {
                    let rotation =
                        number(&node["properties"]["RotationAngle"]).unwrap_or_default() as f32;
                    self.walk(layer, node, angle + rotation, covered || selected);
                }
            }
        }
    }
    if indices.is_empty() {
        return vec![];
    }
    let mut search = Search {
        wanted: indices
            .iter()
            .copied()
            .enumerate()
            .map(|(i, k)| (k, i))
            .collect(),
        result: vec![None; indices.len()],
        index: 0,
    };
    for layer in array(&screen["root"]["children"]) {
        // A retained projection with no layers cannot identify the destination.
        if layer["geometry"].is_object() {
            return vec![];
        }
        search.walk(layer, layer, 0., false);
    }
    search
        .result
        .into_iter()
        .collect::<Option<Vec<_>>>()
        .unwrap_or_default()
}

fn groupable(items: &[Item<'_>]) -> bool {
    let Some(first) = items.first() else {
        return false;
    };
    let mut lo = first.position;
    let mut hi = lo;
    for item in items {
        if !item.top_level()
            || item.group()
            || !std::ptr::eq(first.layer, item.layer)
            || item.node["objectType"] == "HmiScreenWindow"
            || catalogue(text(&item.node["objectType"])).is_none_or(|v| v["group"] != "base")
        {
            return false;
        }
        lo = lo.min(item.position);
        hi = hi.max(item.position);
    }
    items.len() > 1 && hi - lo + 1 == items.len()
}

fn next_name(screen: &Value, base: &str) -> String {
    let names = nodes(screen)
        .into_iter()
        .map(|item| text(&item["name"]).to_lowercase())
        .collect::<BTreeSet<_>>();
    if !names.contains(&base.to_lowercase()) {
        return base.to_owned();
    }
    (2..)
        .map(|n| format!("{base}_{n}"))
        .find(|s| !names.contains(&s.to_lowercase()))
        .unwrap()
}

fn alignment(scene: &Scene, items: &[Item<'_>], vertical: bool, fraction: f32) -> Vec<Value> {
    let Some(first) = items.first() else {
        return vec![];
    };
    let guide = |item: &Item<'_>| {
        let [x, y, w, h] = item.bounds(scene);
        if vertical {
            y + fraction * h
        } else {
            x + fraction * w
        }
    };
    let reference = guide(first);
    items
        .iter()
        .skip(1)
        .filter(|item| !item.covered && !(first.covered && std::ptr::eq(item.node, first.parent)))
        .filter_map(|item| {
            let d = reference - guide(item);
            item.movement(if vertical { vec2(0., d) } else { vec2(d, 0.) })
        })
        .collect()
}
