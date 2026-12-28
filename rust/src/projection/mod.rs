//! SIMATIC SD screen data for the offline viewer and bundle exporter.
mod geometry;
mod scripts;
mod yaml;

use anyhow::{Result, anyhow};
pub(crate) use geometry::{Geometry, Transform};
use geometry::{dedicated, number};
use serde_json::{Value, json};
use std::collections::HashSet;

pub use scripts::script_targets;
pub use yaml::parse;
pub(crate) use yaml::parse_with;

#[cfg(test)]
mod tests;

/// Refresh hit-test bounds for an in-memory simulation after a script
/// changes local dimensions or transforms. Preserve legacy projected-only nodes.
pub fn refresh_bounds(screen: &mut Value) {
    fn walk(node: &mut Value, origin: Transform) {
        let p = &node["properties"];
        let (placed, shape) = origin.place(p, node["objectType"].as_str().unwrap_or_default());
        let next = placed.child_origin(p);
        if node["geometry"].is_object()
            && let Some(g) = shape.and_then(|s| s.on_screen(placed))
        {
            node["geometry"] = json!(g);
        }
        for child in node["children"].as_array_mut().into_iter().flatten() {
            walk(child, next);
        }
    }
    walk(&mut screen["root"], Transform::IDENTITY);
}

/// Project an already parsed document into a ScreenView. The caller resolves
/// faceplate containers against the registry selected for the session.
pub fn project(path: &str, document: &Value) -> Result<Value> {
    let (name, data) = document["Screens"]
        .as_object()
        .filter(|screens| screens.len() == 1)
        .and_then(|screens| screens.iter().next())
        .filter(|(name, data)| !name.is_empty() && data.is_object())
        .ok_or_else(|| anyhow!("Expected one named screen in {path}."))?;

    let mut view = Projection::default();
    let root = view.node(name, data, "screen", true, Transform::IDENTITY);
    let width = view.dimension(data, "Width", view.right);
    let height = view.dimension(data, "Height", view.bottom);
    let mut screen = json!({
        "name": name, "sourcePath": path,
        "width": width, "height": height,
        "diagnostics": view.diagnostics,
    });
    screen["root"] = root;
    Ok(screen)
}

#[derive(Default)]
struct Projection<'a> {
    unknown: HashSet<&'a str>,
    next_id: u32,
    diagnostics: Vec<String>,
    right: f64,
    bottom: f64,
}

impl<'a> Projection<'a> {
    fn dimension(&mut self, data: &Value, key: &str, extent: f64) -> f64 {
        number(data, key)
            .filter(|value| *value > 0.0)
            .unwrap_or_else(|| {
                self.diagnostics.push(format!(
                    "Screen {} is missing or invalid. The wireframe uses object bounds.",
                    key.to_ascii_lowercase()
                ));
                extent.max(1.0)
            })
    }

    fn node(
        &mut self,
        name: &str,
        data: &'a Value,
        kind: &str,
        parent_visible: bool,
        mut transform: Transform,
    ) -> Value {
        self.next_id += 1;
        let object_type = data["ObjectType"].as_str().unwrap_or(match kind {
            "screen" => "HmiScreen",
            "layer" => "HmiLayerPart",
            _ => "Unknown",
        });
        let visible = parent_visible
            && data["Visible"] != false
            && !data["Visible"]
                .as_str()
                .is_some_and(|s| s.eq_ignore_ascii_case("false"));
        let mut geometry = None;
        if matches!(kind, "group" | "item") {
            let (placed, shape) = transform.place(data, object_type);
            geometry = shape.and_then(|shape| shape.on_screen(placed));
            if !dedicated(object_type) && self.unknown.insert(object_type) {
                self.diagnostics.push(format!(
                    "Object type {object_type} has no dedicated wireframe. Available bounds are used."
                ));
            }
            if let Some(shape) = &geometry {
                self.right = self.right.max(shape.x + shape.width);
                self.bottom = self.bottom.max(shape.y + shape.height);
            } else {
                self.diagnostics.push(format!(
                    "{name} ({object_type}) has no usable wireframe geometry."
                ));
            }
            transform = placed.child_origin(data);
        }

        let collection = if kind == "screen" { "Layers" } else { "Items" };
        let faceplate = if object_type == "HmiFaceplateContainer" {
            data["ContainedType"].as_str()
        } else {
            None
        };
        let mut node = json!({
            "id": self.next_id.to_string(), "name": name, "kind": kind,
            "objectType": object_type, "visible": visible,
            "faceplateType": faceplate, "geometry": geometry,
        });
        // Keep properties in export order. Avoid cloning whole subtrees at
        // every group level when attaching the projection to its parent.
        node["properties"] = Value::Object(
            data.as_object()
                .unwrap()
                .iter()
                .filter(|(key, _)| *key != collection)
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect(),
        );
        let mut children = Vec::new();
        if let Some(items) = data[collection].as_object() {
            for (child_name, child) in items {
                if child_name.is_empty() || !child.is_object() {
                    self.diagnostics
                        .push(format!("{name} contains a malformed {collection} entry."));
                    continue;
                }
                let child_kind = if kind == "screen" {
                    "layer"
                } else if child["ObjectType"] == "HmiGroup" {
                    "group"
                } else {
                    "item"
                };
                children.push(self.node(child_name, child, child_kind, visible, transform));
            }
        }
        node["children"] = Value::Array(children);
        node
    }
}
