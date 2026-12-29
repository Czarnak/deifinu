//! An evaluated scene is one immutable set of draw and interaction coordinates.
//! Routes distinguish placements, including repeated uses of the same screen.
mod build;
mod issues;
mod preview;
pub use build::{blocked_plate_items, plate_restricted, restricted};
#[cfg(test)]
mod tests;
use super::*;
use crate::bundle::Document;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Default, Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Step {
    pub item_id: String,
    pub target_path: String,
}

pub type Route = Vec<Step>;

#[derive(Default, Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Address {
    pub route: Route,
    pub id: String,
}

#[derive(Default, Clone, Debug)]
pub struct Overlays {
    pub screens: BTreeMap<Route, Value>,
    pub properties: BTreeMap<Address, Value>,
    pub locals: BTreeMap<Route, BTreeMap<String, Value>>,
}

/// Presentation choices for one root screen. They never write the source,
/// change a simulator tag or grant access to a hidden item.
#[derive(Clone, Debug, Default)]
pub struct PreviewOptions {
    pub editor: bool,
    pub visibility: BTreeMap<Address, bool>,
    pub show_hidden: bool,
    pub stretch_embeds: bool,
    pub highlight_fallbacks: bool,
}

#[derive(Default, Debug)]
pub struct Scene {
    pub items: Vec<Hit>,
    pub screens: BTreeMap<Route, usize>,
    /// Regular binding results hidden by transient writes. An unresolved
    /// binding has a null sample, distinct from a property with no binding.
    pub binding_inputs: BTreeMap<Address, BTreeMap<String, Value>>,
    pub problems: Vec<String>,
    // Keep diagnostic targets in paint order, without copying potentially long
    // routes or changing the strings used by the inspector and model export.
    problem_sources: Vec<ProblemSource>,
    pub(super) flash_rates: u8,
    // Sorted indexes avoid duplicating long routes and scanning an entire
    // scene for every script handler. items remains in paint order.
    by_address: Vec<usize>,
    pressed_button: Option<usize>,
    root_path: String,
    pub(super) graphics: graphics::Assets,
}

#[derive(Debug)]
struct ProblemSource {
    item: Option<usize>,
    severity: &'static str,
}

#[derive(Default, Clone, Debug)]
struct BindingStatus {
    toggle_unresolved: bool,
    input_layout: bool,
    invalid_ends: [bool; 2],
}

const LINE_ENDS: [&str; 2] = ["StartType", "EndType"];

#[derive(Clone, Debug)]
pub struct Hit {
    bindings: BindingStatus,
    pub address: Address,
    pub parent: Option<Address>,
    pub name: String,
    pub kind: String,
    pub properties: Value,
    pub bounds: [f64; 4],
    pub operable: bool,
    /// Visibility after layer, group and embedding gates.
    pub visible: bool,
    /// This object's visibility before applying its ancestors.
    pub own_visible: bool,
    presentation: preview::Presentation,
    pub field_type: Option<String>,
    viewport: Arc<Viewport>,
    placement: Transform,
    shape: Option<Geometry>,
    role: Role,
    // The paint order is a pre-order traversal. Compositing and clipping
    // enclose exactly this item's descendants, even with repeated IDs.
    subtree_end: usize,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Role {
    Screen,
    Plate,
    Structural,
    Embed,
    Paint,
}

#[derive(Debug)]
struct Viewport {
    width: f64,
    height: f64,
    local: Transform,
    world: Transform,
    parent: Option<Arc<Viewport>>,
}

impl Viewport {
    fn contains(&self, x: f64, y: f64) -> bool {
        let (u, v) = self.world.inverse(x, y);
        (0.0..self.width).contains(&u)
            && (0.0..self.height).contains(&v)
            && self.parent.as_ref().is_none_or(|p| p.contains(x, y))
    }
}

impl Hit {
    /// An unresolved sample may paint the static switch, but it does not
    /// represent a committed value for StateChanged.
    pub fn toggle_state(&self) -> Option<bool> {
        (self.kind == "HmiToggleSwitch" && !self.bindings.toggle_unresolved)
            .then(|| controls::toggle_on(&self.properties))
    }

    pub(super) fn input_layout(&self) -> bool {
        self.bindings.input_layout
    }

    /// Ordered corners in root engineering pixels. The editor uses the same
    /// transforms as hit testing, including nested groups and fixed pivots.
    pub fn corners(&self) -> Option<[(f64, f64); 4]> {
        let g = self.shape.as_ref()?;
        let transform = self.viewport.world.compose(self.placement);
        Some(
            [
                (g.x, g.y),
                (g.x + g.width, g.y),
                (g.x + g.width, g.y + g.height),
                (g.x, g.y + g.height),
            ]
            .map(|(x, y)| transform.map(x, y)),
        )
    }

    /// Convert a point on the top-level canvas to the owning screen's engineering
    /// pixels. Release events can be outside the original shape or viewport.
    pub fn local(&self, x: f64, y: f64) -> (f64, f64) {
        self.viewport.world.inverse(x, y)
    }

    /// Convert a root canvas point into the object's own coordinates, undoing
    /// window scaling, group transforms and rotation. Out-of-bounds points
    /// are valid during pointer capture.
    pub fn item_point(&self, x: f64, y: f64) -> Option<(f64, f64)> {
        let shape = self.shape.as_ref()?;
        let (x, y) = self.local(x, y);
        let (u, v) = self.placement.inverse(x, y);
        let point = (u - shape.x, v - shape.y);
        (point.0.is_finite() && point.1.is_finite()).then_some(point)
    }

    /// Dimensions in native engineering pixels, before any rotation.
    pub fn native_size(&self) -> Option<(f64, f64)> {
        let shape = self.shape.as_ref()?;
        (shape.width > 0. && shape.height > 0.).then_some((shape.width, shape.height))
    }

    // Groups and layers propagate enablement to their descendants, but
    // are never interaction targets themselves.
    pub fn interaction_target(&self) -> bool {
        matches!(self.role, Role::Paint | Role::Embed)
    }

    fn contains(&self, x: f64, y: f64) -> bool {
        let Some(g) = &self.shape else { return false };
        if (!self.visible && !self.outlined())
            || !self.interaction_target()
            || !self.viewport.contains(x, y)
        {
            return false;
        }
        let (x, y) = self.local(x, y);
        let (x, y) = self.placement.inverse(x, y);
        if self.outlined() || self.presentation.placeholder.is_some() {
            return (g.x..g.x + g.width.max(1.)).contains(&x)
                && (g.y..g.y + g.height.max(1.)).contains(&y);
        }
        let open = matches!(
            self.kind.as_str(),
            "HmiLine" | "HmiPolyline" | "HmiCircularArc" | "HmiEllipticalArc"
        );
        if let Some(points) = &g.points {
            let pad = (size(&self.properties, "LineWidth") * 0.5).max(0.5);
            if x < g.x - pad || y < g.y - pad || x > g.x + g.width + pad || y > g.y + g.height + pad
            {
                return false;
            }
            let mut inside = false;
            for (p, q) in points
                .iter()
                .zip(points.iter().cycle().skip(1))
                .take(points.len().saturating_sub(usize::from(open)))
            {
                let (dx, dy) = (q.x - p.x, q.y - p.y);
                let length = dx * dx + dy * dy;
                let t = if length == 0. {
                    0.
                } else {
                    (((x - p.x) * dx + (y - p.y) * dy) / length).clamp(0., 1.)
                };
                if (x - p.x - t * dx).hypot(y - p.y - t * dy) <= pad {
                    return true;
                }
                if (p.y > y) != (q.y > y) && x < (y - p.y) * dx / dy + p.x {
                    inside = !inside;
                }
            }
            return !open && inside;
        }
        let (u, v) = ((x - g.x) / g.width, (y - g.y) / g.height);
        if matches!(self.kind.as_str(), "HmiCircle" | "HmiEllipse") {
            (u - 0.5).hypot(v - 0.5) <= 0.5
        } else {
            (0.0..1.0).contains(&u) && (0.0..1.0).contains(&v)
        }
    }
}

impl Scene {
    /// Invalid dynamic enum values hold the preceding rendered marker on
    /// this placement. Never transport state between roots or ambiguous IDs.
    /// The caller supplies the prior live scene, so static exports stay pure.
    pub fn retain_line_ends(&mut self, previous: &Self) {
        if self.root_path.is_empty() || self.root_path != previous.root_path {
            return;
        }
        for index in 0..self.items.len() {
            let item = &self.items[index];
            if item.bindings.invalid_ends == [false; 2] || self.index(&item.address) != Some(index)
            {
                continue;
            }
            let Some(prior) = previous
                .find(&item.address)
                .filter(|prior| prior.kind == item.kind && prior.name == item.name)
            else {
                continue;
            };
            let item = &mut self.items[index];
            for (key, invalid) in LINE_ENDS.into_iter().zip(item.bindings.invalid_ends) {
                if invalid {
                    item.properties[key] =
                        line_end(&prior.properties[key]).unwrap_or_default().into();
                }
            }
        }
    }

    /// Return the foremost item, including disabled items. Clicking a disabled
    /// item must never trigger the unrelated control painted behind it.
    pub fn hit(&self, x: f64, y: f64) -> Option<&Hit> {
        self.items.iter().rev().find(|h| h.contains(x, y))
    }

    /// Edit only the current screen. Embedded windows and faceplates are
    /// single placements even when a nested control fills the entire surface.
    pub fn edit_hit(&self, x: f64, y: f64) -> Option<&Hit> {
        let hit = self
            .items
            .iter()
            .rev()
            .find(|h| h.address.route.is_empty() && h.contains(x, y))?;
        // Never pick a duplicate ID or fall through it to a lower object.
        self.find(&hit.address)
    }

    pub fn find(&self, address: &Address) -> Option<&Hit> {
        self.index(address).map(|i| &self.items[i])
    }

    /// Diagnostic locations belong to this evaluation only. Never resolve a
    /// location from a display name or choose one of two matching addresses.
    pub fn layout_issues(&self) -> impl Iterator<Item = (&str, &'static str, Option<&Hit>)> {
        self.problems
            .iter()
            .zip(&self.problem_sources)
            .map(|(message, source)| {
                let item = source.item.and_then(|i| {
                    let hit = self.items.get(i)?;
                    (self.index(&hit.address) == Some(i)).then_some(hit)
                });
                (message.as_str(), source.severity, item)
            })
    }

    /// The press changes only painting. Bound properties, event dispatch
    /// and hit tests keep their original values, even for a repeated window.
    pub fn set_pressed_button(&mut self, address: Option<&Address>) -> bool {
        let pressed = address.and_then(|a| self.index(a)).filter(|&i| {
            let item = &self.items[i];
            item.kind == "HmiButton"
                && item.operable
                && item.visible
                && (!typed(&item.properties, "AlternateText").is_null()
                    || !item.properties["AlternateGraphic"].is_null())
        });
        let changed = self.pressed_button != pressed;
        self.pressed_button = pressed;
        changed
    }

    fn index(&self, address: &Address) -> Option<usize> {
        let start = self
            .by_address
            .partition_point(|&i| &self.items[i].address < address);
        unique(
            self.by_address[start..]
                .iter()
                .copied()
                .take_while(|&i| &self.items[i].address == address),
        )
    }
}

fn unique<T>(mut matches: impl Iterator<Item = T>) -> Option<T> {
    let candidate = matches.next()?;
    matches.next().is_none().then_some(candidate)
}

fn device(path: &str) -> Option<String> {
    let path = path.replace('\\', "/").to_lowercase();
    let mut prefix = vec![];
    for segment in path
        .strip_prefix("source/")
        .unwrap_or(&path)
        .rsplit_once('/')?
        .0
        .split('/')
    {
        match segment {
            "screens" => return Some(prefix.join("/")),
            "" | "." | ".." | "hmi tags" | "scripts" => return None,
            _ => prefix.push(segment),
        }
    }
    None
}

/// Permit exact VCI paths and unambiguous screen names, never a screen
/// belonging to a different device. A sibling in the owner's folder wins.
pub fn resolve_screen(doc: &Document, owner: usize, name: &str) -> Option<usize> {
    let source = text(&doc.screens.get(owner)?["sourcePath"]).replace('\\', "/");
    let scope = device(&source)?;
    let reference = name.replace('\\', "/");
    let path = reference.trim_start_matches('/');
    if path.split('/').any(|s| matches!(s, "" | "." | "..")) || path.contains(':') {
        return None;
    }
    let screens = doc.screens.iter().enumerate();
    let local = |s: &Value| device(text(&s["sourcePath"])).as_ref() == Some(&scope);
    if path.contains('/') {
        return unique(screens.filter(|(_, s)| {
            text(&s["sourcePath"])
                .replace('\\', "/")
                .trim_start_matches('/')
                == path
                && local(s)
        }))
        .map(|(i, _)| i);
    }
    let leaf = path
        .strip_suffix(".screen.hmi.yml")
        .or_else(|| path.strip_suffix(".screen.hmi.yaml"))
        .unwrap_or(path);
    let matches = screens.filter(|(_, s)| s["name"] == leaf && local(s));
    if let Some((i, _)) = unique(matches.clone()) {
        return Some(i);
    }
    let folder = source.rsplit_once('/')?.0;
    unique(matches.filter(|(_, s)| {
        text(&s["sourcePath"])
            .replace('\\', "/")
            .rsplit_once('/')
            .is_some_and(|(f, _)| f == folder)
    }))
    .map(|(i, _)| i)
}

pub(super) fn element_id(value: &Value) -> Option<String> {
    match value {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Number(n) if n.is_i64() => Some(n.to_string()),
        _ => None,
    }
}

/// A compiled child is linked by its parent's manifest record, never inferred
/// from the type name. Validate the identity even for an in-memory document.
pub fn child_definition<'a>(doc: &'a Document, parent_path: &str, item: &Value) -> Option<&'a str> {
    if item["type"] != "HmiFaceplateContainer" {
        return None;
    }
    let id = element_id(&item["elementId"])?;
    let refs = array(&doc.manifest["contents"]["faceplates"]);
    let parent = unique(refs.iter().filter(|entry| entry["path"] == parent_path))?;
    let link = unique(
        array(&parent["children"])
            .iter()
            .filter(|link| link["itemId"] == id),
    )?;
    let path = link["path"].as_str()?;
    let entry = unique(refs.iter().filter(|e| e["path"] == path))?;
    let definition = doc.definitions.get(path)?;
    let token = item["properties"]["ContainedType"].as_str()?;
    let hash = link["contentHash"].as_str()?;
    (!token.is_empty()
        && token == entry["containedType"]
        && token == link["containedType"]
        && token == definition["compiledName"]
        && hash.len() == 64
        && hash.bytes().all(|b| b.is_ascii_hexdigit())
        && hash.eq_ignore_ascii_case(entry["contentHash"].as_str()?)
        && ["type", "version"]
            .iter()
            .all(|k| entry[*k].is_string() && entry[*k] == link[*k] && entry[*k] == definition[*k]))
    .then_some(path)
}

// A point or radius shape's Left, Top, Width and Height are derived
// values. Keep script access in the same coordinate system as painting.
fn normalized_shape(kind: &str, properties: &Value) -> Option<Geometry> {
    match kind {
        "HmiLine" | "HmiPolyline" | "HmiPolygon" | "HmiCircle" | "HmiEllipse"
        | "HmiCircularArc" | "HmiEllipticalArc" | "HmiCircleSegment" | "HmiEllipseSegment" => {
            Transform::IDENTITY.place(properties, kind).1
        }
        _ => None,
    }
}

/// Return local bounds only for shapes whose coordinates are derived.
pub fn script_bounds(kind: &str, properties: &Value) -> Option<[f64; 4]> {
    normalized_shape(kind, properties).map(|g| [g.x, g.y, g.width, g.height])
}

impl Simulation<'_> {
    pub fn scene(&self, root: &Value, overlays: &Overlays) -> Result<Scene> {
        self.scene_at(root, overlays, None, FlashPhases::still(self.alternate))
    }

    /// Retain hidden rows for inspection and apply per-placement choices.
    /// The simulator uses scene() without these viewer-only changes.
    pub fn preview(
        &self,
        root: &Value,
        overlays: &Overlays,
        options: &PreviewOptions,
    ) -> Result<Scene> {
        self.scene_at(
            root,
            overlays,
            Some(options),
            FlashPhases::still(self.alternate),
        )
    }

    /// Resolve a live scene at a single instant for all its placements.
    pub fn scene_at(
        &self,
        root: &Value,
        overlays: &Overlays,
        preview: Option<&PreviewOptions>,
        phases: FlashPhases,
    ) -> Result<Scene> {
        build::build(self, root, overlays, preview, phases)
    }
    pub fn render_with(&self, root: &Value, overlays: &Overlays) -> Result<Pixmap> {
        self.render_scene(&self.scene(root, overlays)?)
    }
}

impl Scene {
    pub(super) fn draw(&self, sim: &Simulation<'_>, canvas: &mut Canvas) -> Result<()> {
        enum End<'a> {
            Opacity,
            Viewport,
            Decoration(&'a Hit),
        }
        let mut close: Vec<(usize, End)> = Vec::new();
        for (index, hit) in self.items.iter().enumerate() {
            canvas.consume()?;
            let frame = &hit.viewport;
            let [a, b, c, d, ..] = frame.world.matrix();
            // Largest singular value bounds pattern allocations under
            // arbitrary rotations nested in nonuniform stretches.
            canvas.scale = ((a + d).hypot(b - c) + (a - d).hypot(b + c)) * 0.5;
            let root = matches!(hit.role, Role::Screen | Role::Plate);
            let opacity = match number(&hit.properties["Opacity"]) {
                Some(0.) => hit.presentation.opacity.or(Some(0.)),
                n => n,
            };
            if !root
                && hit.visible
                && !sim.wireframe
                && let Some(opacity) = opacity.filter(|n| (0.0..1.).contains(n))
            {
                // Apply opacity once to the complete surface. Per-child
                // alpha would make overlapping siblings appear darker.
                write!(canvas.svg, "<g opacity='{opacity}'>")?;
                close.push((hit.subtree_end, End::Opacity));
            }
            if !root && (hit.outlined() || hit.presentation.marker) {
                close.push((hit.subtree_end, End::Decoration(hit)));
            }
            if root {
                let (w, h) = (frame.width, frame.height);
                if !hit.address.route.is_empty() {
                    let [a, b, c, d, e, f] = frame.local.matrix();
                    write!(
                        canvas.svg,
                        "<g transform='matrix({a} {b} {c} {d} {e} {f})'><svg width='{w}' height='{h}' overflow='hidden'>"
                    )?;
                    close.push((hit.subtree_end, End::Viewport));
                }
                if hit.visible || index == 0 {
                    let props = &hit.properties;
                    let fill = if hit.role == Role::Screen {
                        style::background(canvas, props, 0xffc0c0c0, 0xffebebeb)?
                    } else {
                        style::background(canvas, props, 0, 0xffd1d5db)?
                    };
                    write!(canvas.svg, "<rect width='{w}' height='{h}' {fill}/>")?;
                }
            } else if hit.visible
                && hit.role == Role::Paint
                && let Some(shape) = &hit.shape
            {
                canvas.begin_shape(hit.placement, shape)?;
                let path = hit
                    .address
                    .route
                    .last()
                    .map(|s| s.target_path.as_str())
                    .filter(|p| sim.document.definitions.contains_key(*p))
                    .unwrap_or_default();
                if let Some(issue) = hit.presentation.placeholder
                    && !sim.wireframe
                {
                    issues::draw(&mut canvas.svg, issue, hit, shape)?;
                } else {
                    sim.shape(
                        canvas,
                        hit,
                        shape,
                        path,
                        self.pressed_button == Some(index),
                        &self.graphics,
                    )?;
                }
                canvas.svg.push_str("</g>");
            }
            while let Some((_, end)) = close.pop_if(|(end, _)| *end == index + 1) {
                match end {
                    End::Opacity => canvas.svg.push_str("</g>"),
                    End::Viewport => canvas.svg.push_str("</svg></g>"),
                    End::Decoration(item) => item.decoration(canvas)?,
                }
            }
        }
        Ok(())
    }
}
