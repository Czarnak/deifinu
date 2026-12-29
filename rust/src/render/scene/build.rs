use super::*;
use plate::PlateValues;

const MAX_NODES: usize = 50_000;
const MAX_EMBEDDED: usize = 12_000;
const MAX_DEPTH: usize = 8;

fn off(value: &Value) -> bool {
    !controls::flag(value, true)
}

/// Treat unsupported authorization on an item or any part as a restriction.
pub fn restricted(node: &Value) -> bool {
    // Match the compiled reader's combined part budget over the entire
    // record. A truncated subtree cannot prove absence of authorization.
    restricted_at(node, 0, &mut 65_536)
}

fn restricted_at(node: &Value, depth: usize, remaining: &mut usize) -> bool {
    let auth = &node["properties"]["Authorization"];
    if !auth.is_null() && auth != "None" {
        return true;
    }
    match &node["parts"] {
        Value::Null => false,
        Value::Array(children) => {
            let Some(left) = remaining.checked_sub(children.len()) else {
                return true;
            };
            *remaining = left;
            !children.is_empty()
                && (depth >= 8
                    || children.iter().any(|child| {
                        !child.is_object() || restricted_at(child, depth + 1, remaining)
                    }))
        }
        _ => true,
    }
}

fn size_of(v: &Value) -> usize {
    64 + match v {
        Value::Object(map) => map.iter().map(|(k, v)| k.len() + size_of(v)).sum(),
        Value::Array(list) => list.iter().map(size_of).sum(),
        Value::String(s) => s.len(),
        _ => 0,
    }
}

fn bounds(map: Transform, x: f64, y: f64, w: f64, h: f64) -> [f64; 4] {
    let (a, b) = map.map(x + w / 2., y + h / 2.);
    let [xx, yx, xy, yy, ..] = map.matrix();
    let width = w * xx.abs() + h * xy.abs();
    let height = w * yx.abs() + h * yy.abs();
    [a - width / 2., b - height / 2., width, height]
}

impl Viewport {
    fn fit(parent: &Hit, width: f64, height: f64, vertical: f64, stretch: bool) -> Option<Self> {
        let shape = parent.shape.as_ref()?;
        let horizontal_scale = shape.width / width;
        let vertical_scale = shape.height / height;
        let scale = horizontal_scale.min(vertical_scale);
        if !(scale > 0. && scale.is_finite() && width > 0. && height > 0.) {
            return None;
        }
        let local = if stretch {
            parent
                .placement
                .translate(shape.x, shape.y)
                .scale(horizontal_scale, vertical_scale)
        } else {
            let x = shape.x + (shape.width - width * scale) / 2.;
            let y = shape.y + (shape.height - height * scale) * vertical;
            parent.placement.translate(x, y).scale(scale, scale)
        };
        let world = parent.viewport.world.compose(local);
        world.matrix().iter().all(|n| n.abs() <= 1e6).then(|| Self {
            local,
            world,
            width,
            height,
            parent: Some(parent.viewport.clone()),
        })
    }
}

/// A compiled group references flat records by elementId. Build a forest once
/// per placement. Missing or multiply owned entries cannot be interaction targets.
#[derive(Default)]
struct Layout {
    roots: Vec<usize>,
    children: BTreeMap<usize, Vec<usize>>,
    ids: Vec<String>,
    duplicates: BTreeSet<String>,
}

impl Layout {
    fn screen(root: &Value) -> Self {
        let mut layout = Self::default();
        let mut seen = BTreeSet::new();
        let mut items = vec![root];
        while let Some(n) = items.pop() {
            let id = text(&n["id"]);
            if !seen.insert(id) {
                layout.duplicates.insert(id.into());
            }
            items.extend(array(&n["children"]));
        }
        layout
    }

    fn compiled(def: &Value) -> Self {
        let mut layout = Self::default();
        let items = array(&def["screenItems"]);
        let root = &def["faceplate"];
        let root_id = element_id(&root["elementId"]).unwrap_or_else(|| "0".into());
        let mut indices = BTreeMap::new();
        let layers = array(&root["parts"])
            .iter()
            .filter(|p| p["type"] == "HmiLayerPart")
            .enumerate()
            .filter_map(|(i, l)| Some((element_id(&l["elementId"])?, i as i64)))
            .collect::<BTreeMap<_, _>>();
        for (i, item) in items.iter().enumerate() {
            let id = element_id(&item["elementId"]).unwrap_or_else(|| format!("item-{i}"));
            if indices.insert(id.clone(), i).is_some() || id == root_id {
                layout.duplicates.insert(id.clone());
            }
            layout.ids.push(id);
        }
        let mut owned = BTreeSet::new();
        for (i, group) in items
            .iter()
            .enumerate()
            .filter(|(_, n)| n["type"] == "HmiGroup")
        {
            for member in array(&group["properties"]["ContainedItems"]["item"]) {
                let Some(child) = element_id(member).and_then(|id| indices.get(&id).copied())
                else {
                    continue;
                };
                if !owned.insert(child) {
                    layout.duplicates.insert(layout.ids[child].clone());
                    continue;
                }
                layout.children.entry(i).or_default().push(child);
            }
        }
        // Cyclic components have no roots and are never traversed.
        layout.roots = (0..items.len()).filter(|i| !owned.contains(i)).collect();
        for list in std::iter::once(&mut layout.roots).chain(layout.children.values_mut()) {
            list.sort_by_key(|i| {
                let layer = &items[*i]["properties"]["Layer"];
                layers
                    .get(&display(layer))
                    .copied()
                    .unwrap_or_else(|| number(layer).unwrap_or_default() as i64)
            });
        }
        layout
    }
}

/// Collect compiled records denied by their own parts or any ancestor.
/// Entries disconnected from the roots by a malformed group cycle stay blocked.
pub fn blocked_plate_items(def: &Value) -> BTreeSet<String> {
    let layout = Layout::compiled(def);
    let mut blocked = layout.ids.iter().cloned().collect::<BTreeSet<_>>();
    let root = &def["faceplate"];
    let root_id = element_id(&root["elementId"]).unwrap_or_else(|| "0".into());
    if restricted(root) || layout.duplicates.contains(&root_id) {
        blocked.insert(root_id);
        return blocked;
    }
    let mut pending = layout.roots;
    while let Some(i) = pending.pop() {
        let id = &layout.ids[i];
        let item = &def["screenItems"][i];
        if layout.duplicates.contains(id)
            || restricted(item)
            || element_id(&item["elementId"]).is_none()
        {
            continue;
        }
        blocked.remove(id);
        if let Some(children) = layout.children.get(&i) {
            pending.extend(children);
        }
    }
    blocked
}

/// Check a single compiled item. Use blocked_plate_items when snapshotting
/// several records to avoid rebuilding the hierarchy for every sibling.
pub fn plate_restricted(def: &Value, item: &Value) -> bool {
    restricted(item)
        || element_id(&item["elementId"]).is_none_or(|id| blocked_plate_items(def).contains(&id))
}

struct Surface<'a> {
    source: &'a Value,
    index: Option<usize>,
    route: Route,
    viewport: Arc<Viewport>,
    layout: Layout,
    plate: Option<PlateValues>,
}

impl Surface<'_> {
    fn root(&self) -> &Value {
        &self.source[if self.plate.is_some() {
            "faceplate"
        } else {
            "root"
        }]
    }
    fn path(&self) -> &str {
        self.route.last().map_or_else(
            || text(&self.source["sourcePath"]),
            |step| &step.target_path,
        )
    }
}

pub(super) fn build(
    sim: &Simulation<'_>,
    root: &Value,
    overlays: &Overlays,
    preview: Option<&PreviewOptions>,
    phases: FlashPhases,
) -> Result<Scene> {
    let mut builder = Builder {
        sim,
        overlays,
        preview,
        scene: Scene::default(),
        flash: flash::Frame::new(phases),
        embedded: 0,
        remappings: array(&sim.document.manifest["contents"]["faceplates"])
            .iter()
            .filter_map(|entry| {
                Some((
                    entry["path"].as_str()?,
                    plate::lists::Remappings::from_entry(entry)?,
                ))
            })
            .collect(),
        tag_types: dynamics::tag_types(sim.document, root),
        budget: 128 * 1024 * 1024,
        root_path: text(&root["sourcePath"]),
    };
    let index = unique(
        sim.document
            .screens
            .iter()
            .enumerate()
            .filter(|(_, screen)| screen["sourcePath"] == root["sourcePath"]),
    )
    .map(|(i, _)| i);
    let viewport = Viewport {
        width: size(root, "width"),
        height: size(root, "height"),
        local: Transform::IDENTITY,
        world: Transform::IDENTITY,
        parent: None,
    };
    let surface = Surface {
        source: root,
        index,
        route: vec![],
        viewport: Arc::new(viewport),
        layout: Layout::screen(&root["root"]),
        plate: None,
    };
    builder.enter(&surface, None, 0)?;
    let mut scene = builder.scene;
    if builder.root_path.len() <= 4096 {
        scene.root_path = builder.root_path.to_owned();
    }
    scene.flash_rates = builder.flash.rates;
    scene.by_address = (0..scene.items.len()).collect();
    scene
        .by_address
        .sort_unstable_by_key(|&i| &scene.items[i].address);
    Ok(scene)
}

struct Builder<'a> {
    sim: &'a Simulation<'a>,
    overlays: &'a Overlays,
    preview: Option<&'a PreviewOptions>,
    scene: Scene,
    flash: flash::Frame,
    root_path: &'a str,
    remappings: BTreeMap<&'a str, Arc<plate::lists::Remappings>>,
    embedded: usize,
    tag_types: BTreeMap<String, String>,
    budget: usize,
}

impl<'a> Builder<'a> {
    fn problem(&mut self, issue: &str, name: &str, severity: &'static str, item: Option<usize>) {
        if self.scene.problems.len() < 256 {
            self.scene
                .problem_sources
                .push(ProblemSource { item, severity });
            self.scene.problems.push(format!(
                "{issue} · {}",
                name.chars().take(256).collect::<String>()
            ));
        }
    }

    fn push(&mut self, item: Hit) -> Result<usize> {
        let index = self.scene.items.len();
        ensure!(index < MAX_NODES, "Too many objects to render");
        let strings = item.address.id.len()
            + item.parent.as_ref().map_or(0, |p| p.id.len())
            + item.name.len()
            + item.kind.len()
            + item
                .address
                .route
                .iter()
                .map(|s| s.item_id.len() + s.target_path.len())
                .sum::<usize>();
        self.budget = self
            .budget
            .checked_sub(size_of(&item.properties) + 2 * strings + 256)
            .context("Scene exceeds the memory limit")?;
        self.scene.items.push(item);
        Ok(index)
    }

    fn visibility(
        &self,
        node: &Value,
        address: &Address,
        parent: Option<usize>,
        at_rest: bool,
    ) -> (bool, bool, preview::Presentation) {
        let mut presentation = preview::Presentation {
            projected_visible: node["visible"] != false,
            ..Default::default()
        };
        let Some(options) = self.preview else {
            return (at_rest, at_rest || self.sim.wireframe, presentation);
        };
        let parent = parent.map(|i| &self.scene.items[i]);
        let updates = self.overlays.properties.get(address);
        let scripted = updates.is_some_and(|p| p.get("Visible").is_some());
        let choice = options.visibility.get(address).copied();
        let own = choice.unwrap_or(at_rest || (options.editor && !scripted));
        let visible = own && parent.is_none_or(|p| p.visible);
        presentation.hidden_by_override =
            choice == Some(false) || parent.is_some_and(|p| p.presentation.hidden_by_override);
        presentation.outline =
            !visible && !presentation.hidden_by_override && options.show_hidden && !options.editor;
        if options.editor && updates.is_none_or(|p| p.get("Opacity").is_none()) {
            // Only a binding can turn a nonzero captured opacity into
            // zero at this point. Preserve authored and script zeroes.
            presentation.opacity = Some(number(&node["properties"]["Opacity"]).unwrap_or(1.));
        }
        (own, visible, presentation)
    }

    fn properties(
        &mut self,
        surface: &Surface<'_>,
        node: &Value,
        address: &Address,
    ) -> Result<(Value, BindingStatus)> {
        // Capture the binding itself, before localization, fallback and
        // masking. A write to Visible can hide the item from the final scene.
        let updates = self.overlays.properties.get(address);
        let mut inputs = BTreeMap::new();
        let mut status = BindingStatus::default();
        let observe = |key: &str, sample: Option<&Value>| {
            match key {
                "IsAlternateState" => status.toggle_unresolved |= sample.is_none(),
                "ProcessValue" => status.input_layout = sample.is_some(),
                "StartType" | "EndType" => {
                    let end = usize::from(key == "EndType");
                    status.invalid_ends[end] = sample.is_some_and(|v| line_end(v).is_none());
                }
                _ => {}
            }
            if updates.is_some_and(|writes| writes.get(key).is_some()) {
                let input = inputs.entry(key.to_owned()).or_default();
                if let Some(value) = sample {
                    *input = value.clone();
                }
            }
        };
        let props = if let Some(values) = &surface.plate {
            self.sim.plate_properties_in_frame(
                surface.source,
                node,
                values,
                &mut self.flash,
                observe,
            )
        } else {
            self.sim.properties_in_frame(
                surface.source,
                node,
                &self.tag_types,
                &mut self.flash,
                observe,
            )
        };
        if !inputs.is_empty() {
            let cost = inputs
                .iter()
                .map(|(key, value)| key.len() + size_of(value))
                .sum::<usize>();
            self.budget = self
                .budget
                .checked_sub(cost + 256)
                .context("Scene exceeds the memory limit")?;
            self.scene.binding_inputs.insert(address.clone(), inputs);
        }

        Ok((props, status))
    }

    fn apply_writes(kind: &str, props: &mut Value, updates: Option<&Value>) {
        if let Some(updates) = updates.and_then(Value::as_object)
            && let Some(map) = props.as_object_mut()
        {
            for (key, update) in updates {
                // A checkbox override only changes its selection. Keep the
                // current language's caption and all captured bindings.
                if kind == "HmiCheckBoxGroup" && key == "SelectionItems" {
                    if let Some(parts) = map.get_mut(key).and_then(Value::as_object_mut) {
                        for (choice, state) in update.as_object().into_iter().flatten() {
                            if let Some(part) = parts.get_mut(choice)
                                && part["ObjectType"] == "HmiSelectionItemPart"
                                && state["IsSelected"].is_boolean()
                            {
                                part["IsSelected"] = state["IsSelected"].clone();
                            }
                        }
                    }
                } else {
                    map.insert(key.clone(), update.clone());
                }
            }
        }
    }

    fn enter(&mut self, surface: &Surface<'_>, parent: Option<usize>, depth: usize) -> Result<()> {
        let root = surface.root();
        let plate = surface.plate.is_some();
        let id = if plate {
            element_id(&root["elementId"]).unwrap_or_else(|| "0".into())
        } else {
            text(&root["id"]).to_owned()
        };
        let name = if plate {
            root["properties"]["Name"]
                .as_str()
                .unwrap_or_else(|| text(&surface.source["type"]))
        } else {
            text(&surface.source["name"])
        };
        let address = Address {
            route: surface.route.clone(),
            id,
        };
        let mut props =
            if root["properties"]["Dynamics"].is_object() || root["dynamics"].is_object() {
                self.properties(surface, root, &address)?.0
            } else {
                root["properties"].clone()
            };
        Self::apply_writes(
            "HmiScreen",
            &mut props,
            self.overlays.properties.get(&address),
        );
        let at_rest = !off(&props["Visible"]) && root["visible"] != false;
        let (own_visible, visible, presentation) = self.visibility(root, &address, parent, at_rest);
        let operable = parent.is_none_or(|i| self.scene.items[i].operable)
            && at_rest
            && visible
            && !off(&props["Enabled"])
            && !restricted(root)
            && !surface.layout.duplicates.contains(&address.id);
        if let Some(i) = parent
            && !operable
        {
            self.scene.items[i].operable = false;
        }
        if !surface.layout.duplicates.is_empty() {
            self.problem("Ambiguous item IDs", name, "error", None);
        }
        if let Some(index) = surface.index
            && operable
        {
            self.scene.screens.insert(surface.route.clone(), index);
        }
        let viewport = &surface.viewport;
        let i = self.push(Hit {
            parent: parent.map(|i| self.scene.items[i].address.clone()),
            address,
            name: name.into(),
            kind: "HmiScreen".into(),
            field_type: None,
            bindings: BindingStatus::default(),
            properties: props,
            bounds: bounds(viewport.world, 0., 0., viewport.width, viewport.height),
            viewport: viewport.clone(),
            placement: Transform::IDENTITY,
            shape: None,
            role: if plate { Role::Plate } else { Role::Screen },
            subtree_end: 0,
            operable,
            visible,
            own_visible,
            presentation,
        })?;
        if visible || self.preview.is_some() {
            self.children(surface, i, None, Transform::IDENTITY, depth)?;
        }
        self.scene.items[i].subtree_end = self.scene.items.len();
        Ok(())
    }

    fn children(
        &mut self,
        surface: &Surface<'_>,
        parent: usize,
        current: Option<(&Value, usize)>,
        origin: Transform,
        depth: usize,
    ) -> Result<()> {
        ensure!(depth < 64, "Excessive group nesting");
        if surface.plate.is_some() {
            let layout = &surface.layout;
            let ids = match current {
                None => &layout.roots,
                Some((_, i)) => match layout.children.get(&i) {
                    Some(list) => list,
                    None => return Ok(()),
                },
            };
            for &i in ids {
                self.node(
                    surface,
                    parent,
                    (&surface.source["screenItems"][i], i),
                    origin,
                    depth,
                )?;
            }
        } else {
            let container = current.map_or_else(|| surface.root(), |(n, _)| n);
            let children = array(&container["children"]);
            if children.iter().any(|v| v["kind"] == "layer") {
                let mut ordered = children.iter().enumerate().collect::<Vec<_>>();
                ordered.sort_by_key(|(i, v)| {
                    let name = text(&v["name"]);
                    name[name.trim_end_matches(|c: char| c.is_ascii_digit()).len()..]
                        .parse::<usize>()
                        .unwrap_or(*i)
                });
                for (i, n) in ordered {
                    self.node(surface, parent, (n, i), origin, depth)?;
                }
            } else {
                for (i, n) in children.iter().enumerate() {
                    self.node(surface, parent, (n, i), origin, depth)?;
                }
            }
        }
        Ok(())
    }

    // Formatting needs the declared type to distinguish literal text such
    // as "0001" from a 64-bit integer stored losslessly as a string.
    fn field_type(
        &self,
        surface: &Surface<'_>,
        node: &Value,
        p: &Value,
        input: &mut bool,
    ) -> Option<String> {
        let typed = p
            .as_object()?
            .keys()
            .find_map(|k| k.strip_prefix("ProcessValue AS "));
        // This only chooses the visual input layout. Interactive callers
        // must validate write permissions and resolve targets independently.
        let mode = crate::render::typed(p, "IOFieldType");
        *input &= mode.is_null()
            || matches!(
                style::variant(mode).as_str(),
                "1" | "2" | "input" | "inout" | "inputoutput"
            );
        let kind = if let Some(values) = &surface.plate {
            let dynamic = &node["dynamics"]["ProcessValue"];
            let tag = &dynamic["tagDynamic"];
            *input &= dynamic["dynamicType"] == "TagDynamic"
                && dynamic["valueConverter"].is_null()
                && tag["isDirect"] != false
                && tag["twoWay"] != false
                && !controls::flag(&tag["affectsCurrentQuality"], false)
                && !text(&tag["direction"]).eq_ignore_ascii_case("bidirectional");
            if dynamic["valueConverter"].is_null() && tag["isDirect"] != false {
                plate::tag_name(surface.source, &tag["tag"])
                    .and_then(|n| values.types.get(n))
                    .map(String::as_str)
            } else {
                None
            }
        } else {
            let tag = p["Dynamics"]
                .as_object()
                .into_iter()
                .flatten()
                .find_map(|(key, b)| {
                    let target = b["Property"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .unwrap_or(key);
                    (target.trim_start_matches('.') == "ProcessValue"
                        && b["ObjectType"] == "HmiTagDynamic"
                        && identity_converter(
                            crate::render::typed(b, "ValueConverter"),
                            &surface.source["root"]["properties"]["ValueConverters"],
                        ))
                    .then(|| b["Tag"].as_str())
                    .flatten()
                });
            *input &= tag.is_some_and(|s| !s.is_empty());
            tag.and_then(|name| self.tag_types.get(name).map(String::as_str))
        };
        kind.or(typed).filter(|k| k.len() <= 256).map(str::to_owned)
    }

    fn node(
        &mut self,
        surface: &Surface<'_>,
        parent: usize,
        (node, i): (&Value, usize),
        origin: Transform,
        depth: usize,
    ) -> Result<()> {
        if !surface.route.is_empty() {
            self.embedded += 1;
            if self.embedded > MAX_EMBEDDED {
                if self.embedded == MAX_EMBEDDED + 1 {
                    self.problem(
                        "Embedded item limit exceeded",
                        surface.path(),
                        "error",
                        None,
                    );
                }
                return Ok(());
            }
        }
        let (id, kind) = if surface.plate.is_some() {
            (
                surface.layout.ids[i].as_str(),
                node["type"]
                    .as_str()
                    .unwrap_or_else(|| text(&node["$type"])),
            )
        } else {
            (text(&node["id"]), text(&node["objectType"]))
        };
        let address = Address {
            route: surface.route.clone(),
            id: id.into(),
        };
        let (mut props, mut bindings) = self.properties(surface, node, &address)?;
        if surface.plate.is_some() {
            self.sim.localize_labels(surface.source, &mut props);
            if node["dynamics"].is_object() {
                props["Dynamics"] = node["dynamics"].clone();
            }
        }
        // A VCI screen omits the PC Runtime default (12 o'clock), while
        // compiled faceplate arcs start at 3 o'clock. Hit testing uses the
        // same starting point as the SVG arc and its tangent markers.
        if surface.plate.is_none()
            && matches!(
                kind,
                "HmiCircularArc" | "HmiEllipticalArc" | "HmiCircleSegment" | "HmiEllipseSegment"
            )
            && props.is_object()
            && number(&props["StartAngle"]).is_none()
        {
            props["StartAngle"] = 270.into();
        }
        let updates = self.overlays.properties.get(&address);
        let first_issue = self.scene.problem_sources.len();
        if matches!(
            kind,
            "HmiLine" | "HmiPolyline" | "HmiCircularArc" | "HmiEllipticalArc"
        ) {
            for (key, invalid) in LINE_ENDS.into_iter().zip(&mut bindings.invalid_ends) {
                if *invalid {
                    // The initial frame has only the captured marker or the
                    // measured default. A valid manual write still wins.
                    props[key] = line_end(&node["properties"][key])
                        .unwrap_or_default()
                        .into();
                    *invalid = updates.is_none_or(|p| p.get(key).is_none());
                    self.problem(
                        &format!("invalid-enum-value · {key}"),
                        node["name"].as_str().unwrap_or(id),
                        "warning",
                        None,
                    );
                }
            }
        } else {
            bindings.invalid_ends = [false; 2];
        }
        let normalized = updates.and_then(|writes| {
            if !["Left", "Top", "Width", "Height"]
                .iter()
                .any(|key| writes.get(key).is_some())
            {
                return None;
            }
            let mut shape = normalized_shape(kind, &props)?;
            shape.override_bounds(writes);
            Some(shape)
        });
        Self::apply_writes(kind, &mut props, updates);
        let field_type = if matches!(kind, "HmiIOField" | "HmiSymbolicIOField") {
            self.field_type(surface, node, &props, &mut bindings.input_layout)
        } else {
            None
        };
        let at_rest = if self.preview.is_some() {
            // The producer projects inherited visibility onto every
            // descendant. Recover its own default when an ancestor was
            // hidden, so revealing the ancestor also reveals its contents.
            let inherited = !self.scene.items[parent].presentation.projected_visible;
            controls::flag(&props["Visible"], node["visible"] != false || inherited)
        } else {
            !off(&props["Visible"])
                && (node["visible"] != false
                    || !props["Dynamics"]["Visible"].is_null()
                    || props["Visible"] == true)
        };
        let (own_visible, visible, mut presentation) =
            self.visibility(node, &address, Some(parent), at_rest);
        if !visible && self.preview.is_none() {
            return Ok(());
        }
        let layer = node["kind"] == "layer";
        let group = node["kind"] == "group" || kind == "HmiGroup";
        let operable = self.scene.items[parent].operable
            && visible
            && at_rest
            && !off(&props["Enabled"])
            && !restricted(node)
            && (surface.plate.is_none() || element_id(&node["elementId"]).is_some())
            && !id.is_empty()
            && !surface.layout.duplicates.contains(id);
        bindings.input_layout &= operable;
        let name = node["name"]
            .as_str()
            .or_else(|| props["Name"].as_str())
            .unwrap_or(id)
            .to_owned();
        let (placed, local) = if layer {
            (origin, None)
        } else if let Some(shape) = normalized {
            (origin.rotate(&props, &shape), Some(shape))
        } else {
            origin.place(&props, kind)
        };
        let next = if layer {
            origin
        } else {
            placed.child_origin(&props)
        };
        presentation.marker = self.preview.is_some_and(|o| o.highlight_fallbacks)
            && (visible || presentation.outline)
            && !layer
            && preview::fallback(kind, &props, surface.plate.is_some(), local.is_none());
        let (placement, shape) = if local.is_some() {
            (placed, local)
        } else {
            (Transform::IDENTITY, Geometry::projected(&node["geometry"]))
        };
        // A path with missing points may still have a captured box.
        // Use it for a visible warning only, never for script activation.
        let missing_points = matches!(kind, "HmiPolygon" | "HmiPolyline")
            && shape
                .as_ref()
                .and_then(|g| g.points.as_ref())
                .is_none_or(|p| p.len() < if kind == "HmiPolygon" { 3 } else { 2 });
        let (placement, shape) = if missing_points && shape.is_none() && !self.sim.wireframe {
            origin.place(&props, "HmiRectangle")
        } else {
            (placement, shape)
        };
        if !layer && !group && !self.sim.wireframe {
            let definition = if surface.plate.is_some() {
                surface.path()
            } else {
                ""
            };
            let mut issues = Vec::new();
            presentation.placeholder = issues::inspect(
                kind,
                &props,
                |value| {
                    self.scene
                        .graphics
                        .prepare(self.sim.document, definition, value)
                },
                (shape.is_some(), missing_points),
                |reason| issues.push(reason),
            )?;
            for reason in issues {
                let item = format!("{:.128} ({:.128})", name, kind);
                let severity = if matches!(
                    reason,
                    "Graphic unavailable" | "Alternate graphic unavailable"
                ) {
                    "error"
                } else {
                    "warning"
                };
                self.problem(reason, &item, severity, None);
            }
        }
        let world = surface.viewport.world.compose(placement);
        let rect = shape
            .as_ref()
            .map(|g| bounds(world, g.x, g.y, g.width, g.height))
            .unwrap_or_default();
        ensure!(
            rect.iter().all(|n| n.is_finite()),
            "Unsupported object bounds"
        );
        let index = self.push(Hit {
            address,
            parent: Some(self.scene.items[parent].address.clone()),
            name,
            kind: kind.into(),
            properties: props,
            bindings,
            field_type,
            bounds: rect,
            operable: operable && !missing_points,
            visible,
            own_visible,
            presentation,
            viewport: surface.viewport.clone(),
            placement,
            shape,
            subtree_end: 0,
            role: if layer || group {
                Role::Structural
            } else {
                Role::Paint
            },
        })?;
        // An early return for a hidden item leaves its issues unlinked. The
        // next item in paint order must never inherit its diagnostics.
        if !id.is_empty() && !surface.layout.duplicates.contains(id) {
            for source in &mut self.scene.problem_sources[first_issue..] {
                source.item = Some(index);
            }
        }
        if matches!(kind, "HmiScreenWindow" | "HmiFaceplateContainer") && !self.sim.wireframe {
            self.embed(surface, node, index, depth + 1)?;
        }
        self.children(surface, index, Some((node, i)), next, depth + 1)?;
        self.scene.items[index].subtree_end = self.scene.items.len();
        Ok(())
    }

    fn embed(
        &mut self,
        surface: &Surface<'_>,
        node: &Value,
        index: usize,
        depth: usize,
    ) -> Result<()> {
        let parent = &self.scene.items[index];
        // An empty window is a valid target for a later ChangeScreen.
        let reference = &parent.properties["Screen"];
        if parent.kind == "HmiScreenWindow"
            && (reference.is_null() || reference == "")
            && parent
                .shape
                .as_ref()
                .is_some_and(|g| g.width > 0. && g.height > 0.)
        {
            return Ok(());
        }
        let resolved = self.embedded_surface(surface, node, parent);
        let Some(child) = resolved else {
            let name = parent.name.clone();
            let id = &parent.address.id;
            let source =
                (!id.is_empty() && !surface.layout.duplicates.contains(id)).then_some(index);
            self.scene.items[index].presentation.placeholder =
                Some(if parent.kind == "HmiScreenWindow" {
                    "Screen unavailable"
                } else {
                    "Faceplate unavailable"
                });
            self.problem(
                "Unavailable, ambiguous or recursive embedded target",
                &name,
                "warning",
                source,
            );
            self.scene.items[index].operable = false;
            return Ok(());
        };
        self.scene.items[index].role = Role::Embed;
        self.enter(&child, Some(index), depth)
    }

    fn embedded_surface(
        &self,
        surface: &Surface<'_>,
        node: &Value,
        parent: &Hit,
    ) -> Option<Surface<'a>> {
        let doc = self.sim.document;
        if surface.route.len() >= MAX_DEPTH
            || self.embedded >= MAX_EMBEDDED
            || surface.layout.duplicates.contains(&parent.address.id)
        {
            return None;
        }
        let mut route = surface.route.clone();
        let mut descend = |path: &str| {
            if path == self.root_path || route.iter().any(|s| s.target_path == path) {
                return None;
            }
            route.push(Step {
                item_id: parent.address.id.clone(),
                target_path: path.into(),
            });
            Some(())
        };
        let props = &parent.properties;
        let (source, index, width, height, vertical, plate, layout) = if parent.kind
            == "HmiScreenWindow"
        {
            let index = resolve_screen(doc, surface.index?, text(&props["Screen"]))?;
            let base = &doc.screens[index];
            descend(base["sourcePath"].as_str()?)?;
            let screen = self.overlays.screens.get(&route).unwrap_or(base);
            if screen["sourcePath"] != base["sourcePath"] {
                return None;
            }
            let alignment = &screen["root"]["properties"]["VerticalAlignment"];
            let vertical = if matches!(
                style::variant(&props["Adaption"]).as_str(),
                "0" | "1" | "none" | "windowtoscreen"
            ) {
                0.5
            } else {
                match style::variant(alignment).as_str() {
                    "1" | "3" | "center" | "stretch" => 0.5,
                    "2" | "bottom" => 1.,
                    _ => 0.,
                }
            };
            (
                screen,
                Some(index),
                size(screen, "width"),
                size(screen, "height"),
                vertical,
                None,
                Layout::screen(&screen["root"]),
            )
        } else {
            let path = if surface.plate.is_some() {
                child_definition(doc, surface.path(), node)?
            } else {
                let link = &node["faceplate"];
                if link["status"] != "resolved" {
                    return None;
                }
                link["path"].as_str()?
            };
            let def = doc.definitions.get(path)?;
            if props["ContainedType"].is_string() && props["ContainedType"] != def["compiledName"] {
                return None;
            }
            descend(path)?;
            let previous = surface.plate.as_ref().map(|p| (surface.source, p));
            let mut values = plate::scope(
                def,
                node,
                self.sim.tags,
                self.overlays.locals.get(&route),
                previous,
                Some((self.sim, surface.source)),
            )?;
            values.remappings = self.remappings.get(path).cloned();
            let p = &def["faceplate"]["properties"];
            (
                def,
                None,
                size(p, "Width").max(1.),
                size(p, "Height").max(1.),
                0.,
                Some(values),
                Layout::compiled(def),
            )
        };
        let stretch = self.preview.is_some_and(|options| options.stretch_embeds);
        let viewport = Arc::new(Viewport::fit(parent, width, height, vertical, stretch)?);
        Some(Surface {
            source,
            index,
            route,
            viewport,
            layout,
            plate,
        })
    }
}
