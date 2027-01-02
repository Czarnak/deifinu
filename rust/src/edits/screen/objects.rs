use super::*;
use anyhow::Context;
use tree_sitter::Node;

/// A location remains usable while editing another part of the same screen.
/// Paths are keyed by layer, then by each enclosing group, then by item name.
#[derive(Debug)]
pub(super) struct Item {
    pub layer: String,
    pub name: String,
    groups: Vec<String>,
    kind: String,
    pub position: usize,
}
impl Item {
    pub fn get<'a>(&self, screen: &'a Value) -> &'a Value {
        let mut parent = &screen["Layers"][&self.layer];
        for group in &self.groups {
            parent = &parent["Items"][group];
        }
        &parent["Items"][&self.name]
    }
    fn parent_mut<'a>(&self, screen: &'a mut Value) -> &'a mut Value {
        let mut parent = &mut screen["Layers"][&self.layer];
        for group in &self.groups {
            parent = &mut parent["Items"][group];
        }
        parent
    }
    pub fn siblings<'a>(&self, screen: &'a mut Value) -> &'a mut Object {
        self.parent_mut(screen)["Items"].as_object_mut().unwrap()
    }
    pub fn get_mut<'a>(&self, screen: &'a mut Value) -> &'a mut Value {
        &mut self.parent_mut(screen)["Items"][&self.name]
    }
    fn take(&self, screen: &mut Value) -> Value {
        let removed = self.siblings(screen).shift_remove(&self.name).unwrap();
        if self.siblings(screen).is_empty() {
            remove(self.parent_mut(screen), "Items");
        }
        removed
    }
    pub fn grouped(&self) -> bool {
        !self.groups.is_empty()
    }

    /// JSON keys retain the spelling but not the YAML type. A selector such as
    /// "123" can only address a string key, including after a rename or move.
    pub(super) fn check_choice(
        &self,
        source: &str,
        document: &Value,
        screen: &str,
        op: &Value,
        choice: &str,
    ) -> Result<()> {
        let item = self.get(&document["Screens"][screen]);
        if self.kind != "HmiCheckBoxGroup" || item["SelectionItems"].get(choice).is_none() {
            return Ok(());
        }
        let mut path = vec!["Screens", screen, "Layers", &self.layer];
        for group in &self.groups {
            path.extend(["Items", group]);
        }
        path.extend(["Items", &self.name, "SelectionItems", choice]);
        let tree = crate::edits::syntax(source, tree_sitter_yaml::LANGUAGE.into())?;
        if !string_key(yaml::source_pair(tree.root_node(), document, &path)?)? {
            let key = if op["op"] == "setItemTexts" {
                "Text"
            } else {
                "IsSelected"
            };
            localized::static_path(item, &["SelectionItems", choice, key])?;
            return property_error(
                "invalid_checkbox_choice",
                "Choose an existing checkbox selection item.",
                "SelectionItems",
            );
        }
        Ok(())
    }

    pub(super) fn check_scalar_geometry(&self, screen: &Value) -> Result<()> {
        if self.groups.len() > 1
            || self.kind == "HmiGroup"
                && entries(&self.get(screen)["Items"]).any(|(_, child)| {
                    let kind = text(&child["ObjectType"]);
                    kind == "HmiGroup" || !supported(kind)
                })
        {
            return fail(
                "locked_item",
                "A group contains an unsupported object or a nested group.",
            );
        }
        Ok(())
    }
}

#[derive(Default)]
pub(super) struct ScreenKeys {
    layers: BTreeSet<String>,
    items: BTreeSet<Vec<String>>,
}

pub(super) fn index(screen: &Value, keys: &ScreenKeys) -> Result<Vec<Item>> {
    index_items(screen, keys, true)
}

pub(super) fn index_items(
    screen: &Value,
    keys: &ScreenKeys,
    structural: bool,
) -> Result<Vec<Item>> {
    fn gather(
        out: &mut Vec<Item>,
        layer: &str,
        groups: &mut Vec<String>,
        parent: &Value,
        keys: &ScreenKeys,
        structural: bool,
    ) -> Result<()> {
        for (position, (key, item)) in entries(&parent["Items"]).enumerate() {
            let typed = !keys.items.is_empty()
                && keys.items.contains(
                    &std::iter::once(layer.to_owned())
                        .chain(groups.iter().cloned())
                        .chain(std::iter::once(key.clone()))
                        .collect::<Vec<_>>(),
                );
            if typed || !item.is_object() {
                if !structural {
                    continue;
                }
                return fail(
                    "invalid_item",
                    "A screen item is not a named object mapping.",
                );
            }
            let kind = text(&item["ObjectType"]);
            out.push(Item {
                layer: layer.to_owned(),
                name: key.clone(),
                kind: kind.to_owned(),
                groups: groups.clone(),
                position,
            });
            if kind == "HmiGroup" {
                groups.push(key.clone());
                gather(out, layer, groups, item, keys, structural)?;
                groups.pop();
            }
        }
        Ok(())
    }
    let mut out = vec![];
    for (layer, object) in entries(&screen["Layers"]) {
        if !keys.layers.contains(layer) {
            gather(&mut out, layer, &mut vec![], object, keys, structural)?;
        }
    }
    Ok(out)
}

fn possibly_typed(name: &str) -> bool {
    name.is_empty()
        || name.starts_with(['+', '-', '.', '~'])
        || name.as_bytes()[0].is_ascii_digit()
        || ["true", "false", "null"]
            .iter()
            .any(|value| name.eq_ignore_ascii_case(value))
}

fn string_key(pair: Node<'_>) -> Result<bool> {
    let key = yaml::inner(pair.child_by_field_name("key").context("Missing name.")?)?;
    Ok(key.kind() != "plain_scalar"
        || key
            .named_child(0)
            .is_some_and(|node| node.kind() == "string_scalar"))
}

pub(super) fn choice_selector(op: &Value) -> Option<&str> {
    let choice = match text(&op["op"]) {
        "setItemTexts" => op["selectionItem"].as_str()?,
        "setTypedProperty" => match array(&op["path"]) {
            [choices, name, key] if choices == "SelectionItems" && key == "IsSelected" => {
                text(name)
            }
            _ => return None,
        },
        _ => return None,
    };
    possibly_typed(choice).then_some(choice)
}

// The projection preserves spelling. The editor looks up string keys only.
// A scalar batch skips malformed items, while structural edits reject them.
// None means the selected screen is not addressable by a string key.
pub(super) fn structural_layers(
    source: &str,
    document: &Value,
    screen: &str,
) -> Result<Option<ScreenKeys>> {
    fn check_items(parent: &Value) -> bool {
        entries(&parent["Items"]).any(|(name, item)| {
            possibly_typed(name) || (item["ObjectType"] == "HmiGroup" && check_items(item))
        })
    }

    // Only consult the original tokens when the YAML core schema might
    // assign a non-string type to one of the selected screen's keys.
    let value = &document["Screens"][screen];
    let mut skipped = ScreenKeys::default();
    if !possibly_typed(screen)
        && !entries(&value["Layers"])
            .any(|(name, layer)| possibly_typed(name) || check_items(layer))
    {
        return Ok(Some(skipped));
    }

    // Both readers preserve mapping order. Use the decoded names to locate
    // the selected screen, then the original tokens to distinguish quotes.
    fn pair<'a>(node: Node<'a>, parent: &Value, name: &str) -> Result<Node<'a>> {
        yaml::children(yaml::inner(node)?)
            .zip(entries(parent))
            .find(|(_, (key, _))| *key == name)
            .map(|(pair, _)| pair)
            .context("Missing screen mapping.")
    }

    fn child(pair: Node<'_>) -> Result<Node<'_>> {
        pair.child_by_field_name("value")
            .context("Missing screen mapping.")
    }

    fn mapping<'a>(node: Node<'a>, parent: &Value, name: &str) -> Result<Node<'a>> {
        let entry = pair(node, parent, name)?;
        yaml::inner(child(entry)?)
    }

    fn check(
        parent: Node<'_>,
        value: &Value,
        path: &mut Vec<String>,
        keys: &mut ScreenKeys,
    ) -> Result<()> {
        if !value["Items"].is_object() {
            return Ok(());
        }
        let items = mapping(parent, value, "Items")?;
        for (pair, (name, item)) in yaml::children(items).zip(entries(&value["Items"])) {
            path.push(name.clone());
            if !string_key(pair)? {
                keys.items.insert(path.clone());
            } else if item["ObjectType"] == "HmiGroup" {
                check(child(pair)?, item, path, keys)?;
            }
            path.pop();
        }
        Ok(())
    }

    let tree = crate::edits::syntax(source, tree_sitter_yaml::LANGUAGE.into())?;
    let screens = mapping(tree.root_node(), document, "Screens")?;
    let root = pair(screens, &document["Screens"], screen)?;
    if !string_key(root)? {
        return Ok(None);
    }
    if !value["Layers"].is_object() {
        return Ok(Some(skipped));
    }
    let layers = mapping(child(root)?, value, "Layers")?;
    for (pair, (name, layer)) in yaml::children(layers).zip(entries(&value["Layers"])) {
        if !string_key(pair)? {
            skipped.layers.insert(name.clone());
        } else if let Some(node) = pair.child_by_field_name("value") {
            check(node, layer, &mut vec![name.clone()], &mut skipped)?;
        }
    }
    Ok(Some(skipped))
}

fn supported(kind: &str) -> bool {
    catalogue(kind).is_some_and(|p| matches!(text(&p["group"]), "base" | "additional-control"))
}
fn editable(kind: &str, op: &Value) -> bool {
    match text(&op["op"]) {
        "moveItem" | "setProperty" | "setText" | "bindTag" => {
            catalogue(kind).is_some_and(|p| p["group"] == "base")
                || matches!(
                    kind,
                    "HmiEllipse" | "HmiCircularArc" | "HmiCircleSegment" | "HmiEllipseSegment"
                )
                || (op["op"] == "bindTag"
                    && kind == "HmiToggleSwitch"
                    && op["property"] == "IsAlternateState")
        }
        "setEvent" => catalogue(kind).is_some(),
        _ => supported(kind),
    }
}
pub(super) fn find<'a>(items: &'a [Item], op: &Value) -> Result<&'a Item> {
    let scalar = scalar_operation(op);
    let key = text(&op["item"]);
    let mut found = items
        .iter()
        .filter(|i| i.name == key && op["layer"].as_str().is_none_or(|l| i.layer == l));
    let item = found.next().ok_or_else(|| {
        error(
            "item_not_found",
            if scalar {
                "No object with this name exists in the requested screen or layer.".to_owned()
            } else {
                format!("No item named {key} exists in this location.")
            },
        )
    })?;
    if found.next().is_some() {
        return fail(
            "ambiguous_item",
            if scalar {
                "Several objects have this name.".to_string()
            } else {
                format!("Several items are named {key}. Supply its layer.")
            },
        );
    }
    if scalar {
        if !editable(&item.kind, op) {
            return fail(
                "locked_item",
                "This object type is read-only in the editor.",
            );
        }
        return Ok(item);
    }
    if item.groups.len() > 1
        || !editable(&item.kind, op)
        || item.kind == "HmiGroup"
            && items.iter().any(|i| {
                i.layer == item.layer
                    && i.groups.first() == Some(&item.name)
                    && (i.groups.len() > 1 || i.kind == "HmiGroup" || !supported(&i.kind))
            })
    {
        return fail(
            "locked_item",
            if item.groups.len() > 1 || item.kind == "HmiGroup" {
                "A group contains an unsupported object or a nested group.".into()
            } else {
                format!("{key} uses an unsupported object type or an unsupported nested group.")
            },
        );
    }
    Ok(item)
}
pub(super) fn reserve(occupied: &mut BTreeSet<String>, key: &str, code: &str) -> Result<()> {
    if let Some(msg) = super::super::check::tia_name(key) {
        return fail("invalid_tia_name", msg);
    }
    if !occupied.insert(normalized(key)) {
        return fail(
            code,
            if code == "duplicate_series_item" {
                format!("An item with the name '{key}' would already exist in the screen.")
            } else {
                format!("An item with the name {key} already exists in this screen.")
            },
        );
    }
    Ok(())
}
impl Edit<'_> {
    pub(super) fn layer_mut<'a>(&self, screen: &'a mut Value, key: &str) -> Result<&'a mut Value> {
        if self.keys.layers.contains(key) || screen["Layers"][key]["ObjectType"] != "HmiLayerPart" {
            return fail(
                "layer_not_found",
                format!("No layer named {key} exists in the screen."),
            );
        }
        Ok(&mut screen["Layers"][key])
    }
}
pub(super) fn append(layer: &mut Value, name: &str, item: Value) -> Result<()> {
    ensure_map(layer, "Items", "unsupported_yaml_layout")?.insert(name.to_owned(), item);
    Ok(())
}

fn threshold_parts() -> Value {
    let mut fields = json!({});
    for (mode, color) in [
        ("Maximum", "0xFFD01200"),
        ("Upper", "0xFFFFBC00"),
        ("Normal", "0xFF249196"),
        ("Lower", "0xFF00A3F7"),
        ("Minimum", "0xFF264D70"),
    ] {
        fields[format!("{mode}_1")] = json!({"ObjectType":"HmiThresholdPart","Color":color,"Enable":false,"ThresholdMode":mode});
    }
    fields
}
fn point(value: &Value) -> bool {
    let Some((x, y)) = text(value).split_once(',') else {
        return false;
    };
    [x, y]
        .iter()
        .all(|n| !n.starts_with('+') && n.parse::<i32>().is_ok_and(|v| v != i32::MIN))
}
fn initial_value(kind: &str, key: &str, value: &Value) -> Option<Value> {
    let p = property(kind, key)?;
    let choices = array(&p["choices"]["values"]);
    if matches!(key, "Text" | "AlternateText") {
        return None;
    }
    if matches!(kind, "HmiSlider" | "HmiBar") && key == "ProcessValue" {
        return if value == "" || numeric(value).is_some() {
            Some(if let Some(number) = value.as_f64() {
                json!(yaml::js_number(number))
            } else {
                json!(text(value).trim())
            })
        } else {
            None
        };
    }
    let ok = match text(&p["kind"]) {
        "integer" => integer(value),
        "number" => value.is_number(),
        "boolean" => value.is_boolean(),
        "choice" => choices.contains(value),
        "flags" => return geometry::flags(choices, value.as_str()?).map(Value::String),
        "color" if catalogue(kind)?["group"] == "additional-control" => {
            return geometry::color(value).map(Value::String);
        }
        "color" | "text" => name(value),
        "reference" => valid_resource(key, value),
        "value" => scalar(value),
        "structured" => key == "Points" && value.is_array() && array(value).iter().all(point),
        _ => false,
    };
    ok.then(|| value.clone())
}

impl Edit<'_> {
    fn new_item(&mut self, op: &Value) -> Result<Value> {
        let kind = text(&op["type"]);
        if kind == "HmiGroup" {
            return fail(
                "unsupported_item_creation",
                "Use groupItems to create a group containing at least two items.",
            );
        }
        if !supported(kind) {
            return fail(
                "unsupported_item_creation",
                format!("Creation is not available for {kind}."),
            );
        }
        let mut fields = json!({"ObjectType":kind});
        let description = catalogue(kind).unwrap();
        for p in array(&description["properties"]) {
            if p["default"]["kind"] == "creation"
                && let [Value::String(key)] = array(&p["vciPath"])
            {
                fields[key] = p["default"]["value"].clone();
            }
        }
        match kind {
            "HmiPolyline" | "HmiPolygon" => fields["Points"] = json!(["0,0", "96,0", "96,48"]),
            "HmiFaceplateContainer" => fields["Adaption"] = json!("ScreenToWindow"),
            "HmiIOField" | "HmiBar" | "HmiSlider" => fields["Thresholds"] = threshold_parts(),
            _ => (),
        }
        if kind == "HmiCheckBoxGroup" {
            // Choices get generated labels, independent of any user-supplied Text.
            self.new_text(&mut fields, &json!({"type":kind}))?;
        }
        for (key, value) in entries(&op["set"]) {
            let next = initial_value(kind, key, value).ok_or_else(|| {
                issue(
                    "invalid_item_property",
                    format!("{key} cannot be set to that value when creating {kind}."),
                    Some(key),
                )
            })?;
            if matches!(
                key.as_str(),
                "Width" | "Height" | "Radius" | "RadiusX" | "RadiusY"
            ) && numeric(&next).is_some_and(|n| n <= 0.)
            {
                return property_error(
                    "invalid_item_property",
                    format!("{key} must be positive."),
                    key,
                );
            }
            fields[key] = next;
        }
        if kind == "HmiFaceplateContainer" {
            if !name(&fields["ContainedType"]) {
                return property_error(
                    "required_item_property",
                    "Select an existing faceplate type.",
                    "ContainedType",
                );
            }
            if fields.get("Width").is_none() || fields.get("Height").is_none() {
                return fail(
                    "required_item_property",
                    "Supply the faceplate container's Width and Height.",
                );
            }
        }
        if matches!(kind, "HmiPolyline" | "HmiPolygon")
            && array(&fields["Points"]).len() < if kind == "HmiPolygon" { 3 } else { 2 }
        {
            return property_error(
                "invalid_item_property",
                "This shape needs more points.",
                "Points",
            );
        }
        if op.get("text").is_some() {
            if property(kind, "Text").is_none() {
                return property_error(
                    "invalid_item_property",
                    format!("{kind} does not have a Text property."),
                    "Text",
                );
            }
            self.new_text(&mut fields, op)?;
        }
        Ok(fields)
    }

    pub(super) fn create(&mut self, screen: &mut Value, items: &[Item], op: &Value) -> Result<()> {
        match text(&op["op"]) {
            "createLayer" => {
                let index = op["index"].as_f64().unwrap() as usize;
                if index > 31 {
                    return fail(
                        "invalid_layer_index",
                        "Use a PC Runtime layer number from 0 to 31.",
                    );
                }
                let name = format!("Layer_{index}");
                let layers = screen["Layers"].as_object_mut().unwrap();
                if layers.contains_key(&name) {
                    return fail("duplicate_layer", format!("{name} already exists."));
                }
                let position = layers
                    .keys()
                    .position(|k| {
                        k.strip_prefix("Layer_")
                            .and_then(|n| n.parse::<usize>().ok())
                            .is_some_and(|v| v > index)
                    })
                    .unwrap_or(layers.len());
                layers.shift_insert(position, name, json!({"ObjectType":"HmiLayerPart"}));
            }
            "setLayerVisibility" => {
                let layer = self.layer_mut(screen, text(&op["layer"]))?;
                let before = &layer["Visible"];
                let visible = before != false && !text(before).eq_ignore_ascii_case("false");
                if op["visible"] != visible {
                    if layer.get("Visible").is_some_and(|v| !scalar(v)) {
                        return property_error(
                            "invalid_layer_visibility",
                            "The layer's Visible property is malformed.",
                            "Visible",
                        );
                    }
                    layer["Visible"] = op["visible"].clone();
                }
            }
            _ => {
                let new_name = text(&op["name"]);
                reserve(
                    &mut items.iter().map(|i| normalized(&i.name)).collect(),
                    new_name,
                    "duplicate_item",
                )?;
                if op["op"] == "groupItems" {
                    return self.group(screen, items, op);
                }
                let layer = self.layer_mut(screen, op["layer"].as_str().unwrap_or("Layer_0"))?;
                append(layer, new_name, self.new_item(op)?)?;
            }
        }
        Ok(())
    }
}

fn check_references(
    node: &Value,
    names: &[&str],
    ignored: Option<&Value>,
    property: &str,
) -> Result<()> {
    if ignored.is_some_and(|n| std::ptr::eq(n, node)) {
        return Ok(());
    }
    if let Some(raw) = node.as_str()
        && names.iter().any(|name| {
            let qualified = format!("Items.{name}");
            let matches = |v: &str| v.is_empty() || v.starts_with(['.', '#']);
            raw.match_indices(&qualified)
                .any(|(i, _)| matches(&raw[i + qualified.len()..]))
                || (property == "Source" && raw.strip_prefix(name).is_some_and(matches))
        })
    {
        return fail(
            "item_reference_found",
            format!("An item is referenced by the screen value {raw}."),
        );
    }
    for (key, v) in entries(node) {
        check_references(v, names, ignored, key)?;
    }
    for v in array(node) {
        check_references(v, names, ignored, "")?;
    }
    Ok(())
}
fn coordinate(item: &Value, key: &str) -> Result<f64> {
    item.get(key).map_or(Ok(0.), |value| {
        numeric(value).ok_or_else(|| {
            issue(
                "invalid_geometry",
                format!("The item has no valid {key}."),
                Some(key),
            )
        })
    })
}
fn static_position(item: &Value) -> Result<()> {
    for (key, dynamic) in entries(&item["Dynamics"]) {
        for key in [key.as_str(), text(&dynamic["Property"])] {
            if matches!(
                key,
                "Left"
                    | "Top"
                    | "CenterX"
                    | "CenterY"
                    | "RotationAngle"
                    | "RotationCenterPlacement"
                    | "RotationCenterX"
                    | "RotationCenterY"
            ) {
                return property_error(
                    "dynamic_position",
                    format!("Cannot reparent an item with dynamic {key}."),
                    key,
                );
            }
        }
    }
    if item
        .get("RotationAngle")
        .is_some_and(|v| numeric(v) != Some(0.))
    {
        return fail(
            "unsupported_group_transform",
            "Remove rotation before grouping or ungrouping.",
        );
    }
    Ok(())
}
fn translate(item: &mut Value, dx: f64, dy: f64) -> Result<()> {
    static_position(item)?;
    let centered = matches!(
        text(&item["ObjectType"]),
        "HmiCircle"
            | "HmiEllipse"
            | "HmiCircularArc"
            | "HmiEllipticalArc"
            | "HmiCircleSegment"
            | "HmiEllipseSegment"
    );
    for (key, delta) in [
        (if centered { "CenterX" } else { "Left" }, dx),
        (if centered { "CenterY" } else { "Top" }, dy),
    ] {
        if delta == 0. {
            continue;
        }
        let v = coordinate(item, key)? + delta;
        if v.fract() != 0. || v < i32::MIN as f64 || v > i32::MAX as f64 {
            return property_error(
                "invalid_geometry",
                format!("{key} cannot be shifted to the new container."),
                key,
            );
        }
        item[key] = json!(v as i32);
    }
    Ok(())
}

impl Edit<'_> {
    fn group(&self, screen: &mut Value, items: &[Item], op: &Value) -> Result<()> {
        let mut selection = Vec::new();
        for name in array(&op["items"]) {
            let mut query = json!({"item":name});
            if let Some(layer) = op.get("layer") {
                query["layer"] = layer.clone();
            }
            selection.push(find(items, &query)?);
        }
        selection.sort_by_key(|i| i.position);
        let first = selection[0];
        if selection.iter().any(|item| {
            item.grouped()
                || item.layer != first.layer
                || matches!(item.kind.as_str(), "HmiGroup" | "HmiScreenWindow")
                || catalogue(&item.kind).is_none_or(|d| d["group"] != "base")
        }) {
            return fail(
                "unsupported_group_items",
                "Select supported basic objects from the same layer. Groups cannot be nested.",
            );
        }
        if selection.last().unwrap().position - first.position + 1 != selection.len() {
            return fail(
                "noncontiguous_group_items",
                "Order the selected items next to each other before grouping to preserve stacking.",
            );
        }
        let names = selection
            .iter()
            .map(|item| item.name.as_str())
            .collect::<Vec<_>>();
        check_references(screen, &names, None, "")?;
        self.script_references(screen, &names)?;
        let (mut left, mut top, mut right, mut bottom) = (
            f64::INFINITY,
            f64::INFINITY,
            f64::NEG_INFINITY,
            f64::NEG_INFINITY,
        );
        for item in &selection {
            let (x, y, w, h) = geometry::bounds(item.get(screen)).ok_or_else(|| {
                error(
                    "invalid_geometry",
                    format!("{} has no usable geometry.", item.name),
                )
            })?;
            left = left.min(x.floor());
            top = top.min(y.floor());
            right = right.max((x + w).ceil());
            bottom = bottom.max((y + h).ceil());
        }
        let (width, height) = (right - left, bottom - top);
        if [left, top, width, height]
            .iter()
            .any(|n| !n.is_finite() || n.abs() > i32::MAX as f64)
        {
            return fail(
                "invalid_geometry",
                "Grouped bounds exceed the supported coordinate range.",
            );
        }
        let mut group = json!({"ObjectType":"HmiGroup","Left":left as i32,"Top":top as i32,"Width":width as i32,"Height":height as i32,"Items":{}});
        let siblings = first.siblings(screen);
        for child in selection {
            let mut value = siblings.shift_remove(&child.name).unwrap();
            translate(&mut value, -left, -top)?;
            group["Items"][&child.name] = value;
        }
        siblings.shift_insert(first.position, text(&op["name"]).to_owned(), group);
        Ok(())
    }

    pub(super) fn rearrange(
        &mut self,
        screen: &mut Value,
        all: &[Item],
        target: &Item,
        op: &Value,
    ) -> Result<()> {
        let item = target.get(screen);
        let action = text(&op["op"]);
        let next = text(&op["name"]);
        let key = &target.name;
        let mut names = vec![key.as_str()];
        if target.kind == "HmiGroup" {
            names.extend(entries(&item["Items"]).map(|(name, _)| name.as_str()));
        }
        let mut occupied = all
            .iter()
            .filter(|i| action != "renameItem" || !std::ptr::eq(*i, target))
            .map(|i| normalized(&i.name))
            .collect::<BTreeSet<_>>();
        match action {
            "renameItem" | "copyItem" => {
                let rename = action == "renameItem";
                if rename && next == key {
                    return Ok(());
                }
                reserve(&mut occupied, next, "duplicate_item")?;
                if rename {
                    names.truncate(1);
                }
                check_references(if rename { screen } else { item }, &names, None, "")?;
                self.script_references(screen, &names)?;
                let mut copy = item.clone();
                if !rename {
                    if target.kind == "HmiGroup" {
                        let mut children = Object::new();
                        for (name, node) in entries(&copy["Items"]) {
                            let name = format!("{next}_{name}");
                            reserve(&mut occupied, &name, "duplicate_item")?;
                            children.insert(name, node.clone());
                        }
                        copy["Items"] = Value::Object(children);
                    }
                    self.copy_text(&mut copy)?;
                }
                let siblings = target.siblings(screen);
                if rename {
                    siblings.shift_remove(key);
                }
                siblings.shift_insert(
                    target.position + usize::from(!rename),
                    next.to_owned(),
                    copy,
                );
            }
            "deleteItem" => {
                check_references(screen, &names, Some(item), "")?;
                self.script_references(screen, &names)?;
                target.take(screen);
            }
            "orderItem" => {
                let index = op["index"].as_f64().unwrap() as usize;
                let siblings = target.siblings(screen);
                if index >= siblings.len() {
                    return fail(
                        "invalid_item_order",
                        "Select an index within this item's siblings.",
                    );
                }
                let value = siblings.shift_remove(key).unwrap();
                siblings.shift_insert(index, key.to_owned(), value);
            }
            "moveItemToLayer" => {
                if target.grouped() {
                    return fail(
                        "grouped_item",
                        "Ungroup the item before moving it to another layer.",
                    );
                }
                let to = text(&op["toLayer"]);
                if to == target.layer {
                    return Ok(());
                }
                check_references(screen, &names, None, "")?;
                self.script_references(screen, &names)?;
                let value = target.take(screen);
                let layer = self.layer_mut(screen, to)?;
                if layer["Items"].get(key).is_some() {
                    return fail(
                        "duplicate_item",
                        "An item with this name exists on the destination layer.",
                    );
                }
                append(layer, key, value)?;
            }
            "ungroupItem" => {
                if target.kind != "HmiGroup" || target.grouped() || names.len() == 1 {
                    return fail("invalid_group", "Select a nonempty top-level group.");
                }
                check_references(screen, &names, None, "")?;
                self.script_references(screen, &names)?;
                static_position(item)?;
                for (field, v) in entries(item) {
                    if !matches!(
                        field.as_str(),
                        "ObjectType"
                            | "Items"
                            | "Left"
                            | "Top"
                            | "Width"
                            | "Height"
                            | "RotationAngle"
                            | "RotationCenterPlacement"
                            | "RotationCenterX"
                            | "RotationCenterY"
                    ) && !(field == "Visible"
                        && (v == true || text(v).eq_ignore_ascii_case("true")))
                    {
                        return fail(
                            "unsupported_group_transform",
                            "Ungrouping would discard group properties or dynamizations.",
                        );
                    }
                }
                let (x, y) = (coordinate(item, "Left")?, coordinate(item, "Top")?);
                let siblings = target.siblings(screen);
                let mut group = siblings.shift_remove(key).unwrap();
                for (i, (name, mut child)) in
                    std::mem::take(group["Items"].as_object_mut().unwrap())
                        .into_iter()
                        .enumerate()
                {
                    if siblings.contains_key(&name) {
                        return fail(
                            "duplicate_item",
                            "A sibling already uses this child's name.",
                        );
                    }
                    translate(&mut child, x, y)?;
                    siblings.shift_insert(target.position + i, name, child);
                }
            }
            _ => return fail("invalid_operation", "Unknown object operation."),
        }
        Ok(())
    }
}

#[cfg(test)]
mod creation_tests {
    use super::*;

    #[test]
    fn new_item_diagnostics_identify_the_specific_creation_rule() {
        let source = "Screens:\n  Demo:\n    ObjectType: HmiScreen\n    Layers:\n      Layer_0:\n        ObjectType: HmiLayerPart\n";
        for (mut op, code, property, message) in [
            (
                json!({"type":"HmiGroup"}),
                "unsupported_item_creation",
                Value::Null,
                "Use groupItems to create a group containing at least two items.",
            ),
            (
                json!({"type":"HmiRectangle","set":{"Width":0}}),
                "invalid_item_property",
                json!("Width"),
                "Width must be positive.",
            ),
            (
                json!({"type":"HmiCheckBoxGroup","text":{"en-US":"Choice"}}),
                "invalid_item_property",
                json!("Text"),
                "HmiCheckBoxGroup does not have a Text property.",
            ),
        ] {
            op["op"] = json!("addItem");
            op["name"] = json!("Item1");
            let result = super::super::edit(&json!({
                "source":source, "batch":{"screen":"Demo","operations":[op]}
            }))
            .unwrap();
            let diagnostic = &result["diagnostics"][0];
            assert_eq!(diagnostic["code"], code);
            assert_eq!(diagnostic["property"], property);
            assert_eq!(diagnostic["message"], message);
            assert_eq!(result["source"], source);
            assert!(result.get("textLibrary").is_none());
        }
    }

    #[test]
    fn creating_a_numeric_control_uses_javascript_process_value_spelling() {
        for (value, expected) in [(json!(2.0), "2"), (json!(1e-7), "1e-7")] {
            assert_eq!(
                initial_value("HmiBar", "ProcessValue", &value),
                Some(json!(expected))
            );
        }
    }
}
