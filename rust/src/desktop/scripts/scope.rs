//! Simulator capability checks. Neither a script nor its worker is an
//! authority on which objects, tags or screens may be changed.
use super::catalog::{Binding, Trigger, device};
use super::protocol::{Call, Property, Report, Values};
use super::*;
use anyhow::ensure;
use serde_json::json;
use std::collections::BTreeSet;

const FIELDS: &[&str] = &[
    "Visible",
    "Enabled",
    "Text",
    "ProcessValue",
    "ForeColor",
    "BackColor",
    "AlternateBackColor",
    "AlternateText",
    "Left",
    "Top",
    "Width",
    "Height",
    "RotationAngle",
    "Opacity",
    "Graphic",
    "AlternateGraphic",
    "Screen",
    "LineColor",
    "StartType",
    "EndType",
    "FillDirection",
];

pub(super) use deifinu::render::restricted;

const BOX_FIELDS: [&str; 4] = ["Left", "Top", "Width", "Height"];

pub(super) fn normalized_fields(kind: &str, props: &mut Value, updates: Option<&Value>) {
    if let Some(bounds) = deifinu::render::script_bounds(kind, props) {
        for (key, n) in BOX_FIELDS.into_iter().zip(bounds) {
            props[key] = updates
                .and_then(|m| m.get(key))
                .cloned()
                .unwrap_or_else(|| json!(n));
        }
    }
}

pub(super) fn fields(p: &Value) -> Value {
    let mut result = json!({});
    for &key in FIELDS {
        let v = deifinu::render::typed(p, key);
        if matches!(key, "StartType" | "EndType") {
            if let Some(code) = line_end(v) {
                result[key] = code.into();
            }
        } else if v.is_string() || v.is_boolean() || v.is_number() {
            result[key] = v.clone();
        }
    }
    result
}

// Unified reserves code 4. A missing or invalid declaration cannot take
// over from a valid script write. VCI names may be qualified.
fn line_end(value: &Value) -> Option<u8> {
    if let Some(n) = value.as_f64() {
        return matches!(n, 0. | 1. | 2. | 3. | 5. | 6.).then_some(n as u8);
    }
    let raw = value.as_str()?.trim();
    let token = if raw.contains('.') {
        if !raw.split('.').all(|part| {
            part.starts_with(|c: char| c.is_ascii_alphabetic())
                && part.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
        }) {
            return None;
        }
        raw.rsplit('.').next()?
    } else {
        raw
    };
    Some(match token.to_ascii_lowercase().as_str() {
        "0" | "line" => 0,
        "1" | "emptyarrow" | "empty-arrow" => 1,
        "2" | "arrow" => 2,
        "3" | "reversedarrow" | "reversed-arrow" => 3,
        "5" | "emptycircle" | "empty-circle" => 5,
        "6" | "circle" => 6,
        _ => return None,
    })
}

pub(super) fn coerce(kind: &str, value: &Value) -> Option<Value> {
    let kind = kind.to_ascii_lowercase();
    let kind = kind.strip_prefix("chromdatatype_").unwrap_or(&kind);
    let s = text(value).trim();
    let (low, high): (i128, i128) = match kind {
        "bool" => {
            return match value {
                Value::Bool(_) => Some(value.clone()),
                _ if value == 0 || s == "0" || s.eq_ignore_ascii_case("false") => {
                    Some(json!(false))
                }
                _ if value == 1 || s == "1" || s.eq_ignore_ascii_case("true") => Some(json!(true)),
                _ => None,
            };
        }
        "real" | "lreal" => {
            let n = value.as_f64().or_else(|| s.parse().ok())?;
            return (n.is_finite() && (kind == "lreal" || (n as f32).is_finite()))
                .then(|| json!(n));
        }
        "sint" => (-128, 127),
        "byte" | "usint" => (0, 255),
        "int" => (-32768, 32767),
        "uint" | "word" => (0, 65535),
        "dint" | "time" => (i32::MIN.into(), i32::MAX.into()),
        "udint" | "dword" => (0, u32::MAX.into()),
        "lint" | "ltime" => (i64::MIN.into(), i64::MAX.into()),
        "ulint" | "lword" => (0, u64::MAX.into()),
        _ => {
            let (base, len) = match kind.split_once('[') {
                Some((name, len)) => (name, len.strip_suffix(']')?.parse::<usize>().ok()?),
                None => (
                    kind,
                    if matches!(kind, "char" | "wchar") {
                        1
                    } else {
                        65536
                    },
                ),
            };
            return (matches!(base, "string" | "wstring" | "char" | "wchar")
                && value.as_str()?.encode_utf16().count() <= len.min(65536))
            .then(|| value.clone());
        }
    };
    let n: i128 = if let Some(v) = value.as_f64() {
        if v.fract() != 0.0 || v.abs() > 9_007_199_254_740_991.0 {
            return None;
        }
        v as i128
    } else {
        s.parse().ok()?
    };
    if !(low..=high).contains(&n) {
        return None;
    }
    Some(if n.abs() > 9_007_199_254_740_991 {
        json!(n.to_string())
    } else {
        json!(n as i64)
    })
}

pub(super) fn valid_property(key: &str, v: &Value) -> bool {
    let finite = |low: f64, high: f64| v.as_f64().is_some_and(|x| (low..=high).contains(&x));
    match key {
        "Visible" | "Enabled" | "Font.Italic" => v.is_boolean(),
        "Text" | "AlternateText" | "Graphic" | "AlternateGraphic" | "Screen" => {
            v.as_str().is_some_and(|s| s.len() <= 65536)
        }
        "ProcessValue" => {
            v.is_boolean() || v.is_number() || v.as_str().is_some_and(|s| s.len() <= 65536)
        }
        "Width" | "Height" => finite(0., 1e6),
        "Left" | "Top" | "RotationAngle" => finite(-1e6, 1e6),
        "Opacity" => finite(0., 100.),
        "LineColor" | "ForeColor" | "BackColor" | "AlternateBackColor" => {
            v.as_i64()
                .is_some_and(|n| (i64::from(i32::MIN)..=i64::from(u32::MAX)).contains(&n))
                || text(v).strip_prefix('#').is_some_and(|s| {
                    matches!(s.len(), 6 | 8) && s.bytes().all(|c| c.is_ascii_hexdigit())
                })
        }
        "StartType" | "EndType" => line_end(v).is_some(),
        "FillDirection" => {
            (finite(0., 255.) && v.as_f64().is_some_and(|n| n.fract() == 0.))
                || matches!(
                    text(v),
                    "BottomToTop" | "TopToBottom" | "LeftToRight" | "RightToLeft"
                )
        }
        _ => false,
    }
}

pub(super) fn tag_types(
    doc: &Document,
    screen: &Value,
) -> (BTreeMap<String, String>, BTreeSet<String>) {
    let mut ready = BTreeSet::new();
    let scope = device(text(&screen["sourcePath"]), "screens");
    let mut types = BTreeMap::new();
    let mut seen = BTreeSet::new();
    for (path, yaml) in &doc.libraries {
        let local = scope.is_some() && scope == device(path, "hmi tags");
        for table in yaml["TagTables"]
            .as_object()
            .into_iter()
            .flat_map(|m| m.values())
        {
            for (name, tag) in table["SimpleTags"].as_object().into_iter().flatten() {
                // The native tag store uses flat names. Never let a duplicate
                // alias another device, even when only one tag is in scope.
                if !seen.insert(name) {
                    types.remove(name);
                    continue;
                }
                if local
                    && !name.starts_with('@')
                    && (tag["Authorization"].is_null() || tag["Authorization"] == "None")
                    && tag["ReadOnly"] != true
                    && !text(&tag["ReadOnly"]).eq_ignore_ascii_case("true")
                {
                    if !tag["StartValue"].is_null() || !tag["InitialValue"].is_null() {
                        ready.insert(name.clone());
                    }
                    types.insert(name.clone(), text(&tag["DataType"]).to_owned());
                }
            }
        }
    }
    (types, ready)
}

pub(super) fn tag_name<'a>(binding: &'a Binding, local: &'a str) -> Option<&'a str> {
    match &binding.faceplate {
        None => Some(local),
        Some(fp) => fp.aliases.get(local).map(String::as_str),
    }
}

pub(super) fn screen<'a>(desk: &'a Desk, window: &Route, screen: usize) -> &'a Value {
    let preview = if window.is_empty() {
        desk.scripts.preview.as_ref()
    } else {
        desk.scripts.overlays.screens.get(window)
    };
    preview.unwrap_or(&desk.doc.screens[screen])
}

pub(super) fn snapshot_at(
    desk: &Desk,
    binding: &Binding,
    types: &BTreeMap<String, String>,
    window: &Route,
) -> Result<Call> {
    let screen = screen(desk, window, binding.screen);
    // Resolve item properties from exactly the same device-scoped values
    // exposed to Tags(). Never let a binding indirectly read another device.
    let mut budget = 8 * 1024 * 1024usize;
    fn charge(budget: &mut usize, name: &str, v: &Value) -> Result<()> {
        *budget = budget
            .checked_sub(name.len() + 128 + text(v).len())
            .context("Simulator snapshot exceeds 8 MiB")?;
        Ok(())
    }
    let mut local = Values::new();
    for (name, kind) in types {
        if let Some(value) = desk.tags.get(name) {
            charge(&mut budget, name, value)?;
            if let Some(normalized) = coerce(kind, value) {
                local.insert(name.clone(), normalized);
            }
        }
    }
    let user = if desk.scripts.explicit_user {
        json!(desk.scripts.user)
    } else {
        desk.tags.get("@UserName").cloned().unwrap_or(json!(""))
    };
    local.insert("@UserName".into(), user);
    local.insert(
        "@CurrentLanguage".into(),
        json!(deifinu::render::language_id(&desk.language)),
    );
    let sim = Simulation {
        tags: &local,
        ..desk.simulation()
    };
    let mut call = Call {
        screen: text(&screen["name"]).to_owned(),
        item: binding.name.clone(),
        function: binding.function.clone(),
        faceplate: binding.faceplate.is_some(),
        property: !matches!(binding.trigger, Trigger::Event(_)),
        roles: desk.scripts.roles.clone(),
        ..Call::default()
    };
    if let Some(fp) = &binding.faceplate {
        for (alias, target) in &fp.aliases {
            if let Some(kind) = types.get(target) {
                call.types.insert(alias.clone(), kind.clone());
            }
        }
        plate::snapshot(desk, binding, window, &local, &mut call)?;
        return Ok(call);
    }
    let mut duplicate = BTreeSet::new();
    let mut add = |name: String, props: &Value| -> Result<()> {
        charge(&mut budget, &name, &Value::Null)?;
        let fields = fields(props);
        for (key, v) in fields.as_object().unwrap() {
            charge(&mut budget, key, v)?;
        }
        if !duplicate.contains(&name) && call.items.insert(name.clone(), fields).is_some() {
            call.items.remove(&name);
            duplicate.insert(name);
        }
        Ok(())
    };
    {
        let mut stack = vec![&screen["root"]];
        let mut owner_in_scope = false;
        while let Some(node) = stack.pop() {
            if restricted(node) {
                continue;
            }
            if node["geometry"].is_object() || node["kind"] == "screen" {
                owner_in_scope |= node["id"] == binding.item;
                let mut properties =
                    sim.properties_with_types_at(screen, node, types, desk.flash_phases());
                let host = Address {
                    route: window.clone(),
                    id: text(&node["id"]).to_owned(),
                };
                let updates = desk.scripts.overlays.properties.get(&host);
                normalized_fields(text(&node["objectType"]), &mut properties, updates);
                // Render and read script overlays after display localization.
                // A literal caption can itself start with "TextLibrary.".
                if let Some(changes) = updates.and_then(Value::as_object)
                    && let Some(map) = properties.as_object_mut()
                {
                    map.extend(changes.clone());
                }
                add(text(&node["name"]).to_owned(), &properties)?;
            }
            stack.extend(array(&node["children"]));
        }
        ensure!(
            owner_in_scope,
            "Script owner is outside the simulator snapshot"
        );
        call.tags = local;
    }
    for name in call.tags.keys() {
        if let Some(kind) = tag_name(binding, name).and_then(|n| types.get(n)) {
            call.types.insert(name.clone(), kind.clone());
        }
    }
    ensure!(
        call.items.contains_key(&call.item),
        "Missing or ambiguous script object {}",
        call.item
    );
    Ok(call)
}

fn select_language(languages: &Value, id: i32) -> Result<String> {
    ensure!(id != 4096, "Custom language IDs are ambiguous");
    let mut candidates = array(languages)
        .iter()
        .filter_map(Value::as_str)
        .filter(|lang| deifinu::render::language_id(lang) == id);
    let lang = candidates.next().context("Unavailable language")?;
    ensure!(candidates.next().is_none(), "Ambiguous language");
    Ok(lang.to_owned())
}

#[test]
fn language_changes_require_one_available_culture() {
    let langs = json!(["ja-JP", "de-DE", "fr-FR"]);
    assert_eq!(select_language(&langs, 1041).unwrap(), "ja-JP");
    assert!(select_language(&langs, 1033).is_err());
    assert!(select_language(&json!(["ja-JP", "ja-jp"]), 1041).is_err());
    assert!(select_language(&json!(["invalid-culture"]), 4096).is_err());
}

fn target(doc: &Document, current: usize, name: &str) -> Result<usize> {
    deifinu::render::resolve_screen(doc, current, name)
        .context("Unknown or ambiguous screen on this device")
}

pub(super) struct Effects {
    pub writes: Vec<(String, Value)>,
    pub destination: Option<usize>,
    pub redirect_root: bool,
    pub window: Option<WindowChange>,
    pub focus: Option<Address>,
    pub compiled: Vec<(Address, String, Value)>,
    pub locals: Vec<(Address, Value)>,
    pub language: Option<String>,
}

pub(super) fn equivalent(a: &Value, b: &Value) -> bool {
    a == b || (a.is_number() && b.is_number() && a.as_f64() == b.as_f64())
}

pub(super) fn validate_at(
    desk: &Desk,
    pending: &Pending,
    binding: &Binding,
    types: &BTreeMap<String, String>,
    report: &mut Report,
    window: &Route,
) -> Result<Effects> {
    ensure!(
        report.writes.len() <= 1024
            && report.properties.len() <= 1024
            && report.reads.len() <= 1024
            && report.bounded_messages(),
        "Too many script effects"
    );
    let mut staged = Values::new();
    let mut stale = BTreeSet::new();
    let mut writes = Vec::new();
    let mut local_writes = BTreeMap::<Address, Value>::new();
    for w in &report.writes {
        let original = pending
            .tags
            .get(&w.name)
            .context("Tag outside the simulator snapshot")?;
        if let Some((relative, key, kind, initial)) = plate::local(&desk.doc, binding, &w.name) {
            let mut route = window.clone();
            route.extend(relative);
            let current = desk
                .scripts
                .overlays
                .locals
                .get(&route)
                .and_then(|values| values.get(&key))
                .unwrap_or(&initial);
            let address = Address { route, id: key };
            let previous = local_writes.get(&address).unwrap_or(original);
            ensure!(
                equivalent(&w.previous, previous) && equivalent(current, original),
                "Stale faceplate tag write"
            );
            let value = coerce(&kind, &w.value).context("Invalid local tag value")?;
            local_writes.insert(address, value);
            continue;
        }
        let name = tag_name(binding, &w.name).context("Unknown tag alias")?;
        let kind = types
            .get(name)
            .context("Tag cannot be written in this context")?;
        let old = staged.get(name).unwrap_or(original);
        ensure!(
            equivalent(&w.previous, old),
            "Inconsistent prior value for {name}"
        );
        let v =
            coerce(kind, &w.value).with_context(|| format!("Invalid {kind} write to {name}"))?;
        staged.insert(name.to_owned(), v.clone());
        if !equivalent(desk.tags.get(name).context("Missing tag")?, original)
            || pending.changed.contains(name)
        {
            stale.insert(name.to_owned());
            continue;
        }
        writes.push((name.to_owned(), v));
    }
    for name in stale {
        report
            .issues
            .push(format!("Skipped stale writes to {name}"));
    }
    for r in &report.reads {
        ensure!(
            pending.tags.contains_key(r),
            "Read outside the simulator snapshot"
        );
    }
    // A nested font result is allowed for a declared property trigger only.
    // The worker has no general-purpose setter for nested item properties.
    ensure!(
        report
            .properties
            .iter()
            .all(|w| w.property != "Font.Italic"),
        "Font.Italic requires a property script"
    );
    if let Some(v) = report.result.take() {
        let key = match &binding.trigger {
            Trigger::Event(_) => None,
            Trigger::Automatic(k) | Trigger::Tags(k, _) | Trigger::Cyclic(k, _) => Some(k),
        };
        if let Some(key) = key {
            report.properties.push(Property {
                item: binding
                    .faceplate
                    .as_ref()
                    .map_or_else(|| binding.name.clone(), |fp| fp.name.clone()),
                property: key.clone(),
                value: v,
            });
        }
    }
    if binding.faceplate.is_some() {
        ensure!(
            report.navigation.is_none()
                && report.popup.is_none()
                && report.close.is_none()
                && report.language.is_none()
                && !report.login
                && !report.logoff,
            "Faceplate scripts cannot change navigation, language or login"
        );
    }
    let mut compiled = Vec::new();
    let mut change = None;
    let mut updates = vec![];
    for mut w in std::mem::take(&mut report.properties) {
        ensure!(
            pending.items.contains(&w.item) && valid_property(&w.property, &w.value),
            "Invalid item write to {}.{}",
            w.item,
            w.property
        );
        if matches!(w.property.as_str(), "StartType" | "EndType") {
            w.value = line_end(&w.value).context("Invalid line marker")?.into();
        }
        if binding.faceplate.is_some() {
            ensure!(
                w.property != "Screen",
                "A faceplate cannot navigate a window"
            );
            let address = plate::property(&desk.doc, binding, window, &w.item)
                .context("Unavailable faceplate item")?;
            compiled.push((address, w.property, w.value));
        } else if w.property == "Screen" {
            ensure!(change.is_none(), "Conflicting window assignments");
            let target = target(&desk.doc, binding.screen, text(&w.value))?;
            ensure!(
                !w.item.contains(['/', '\\']) && !matches!(w.item.as_str(), "." | ".." | "~"),
                "Invalid window name"
            );
            change = Some(placements::window_change(desk, window, &w.item, target)?);
        } else {
            updates.push(w);
        }
    }
    report.properties = updates;
    let mut destination = None;
    // A popup can set the root destination and dismiss itself in the
    // same report. These target separate surfaces and are validated together.
    let root_change = report.navigation.is_some()
        && desk.scripts.popup.is_some()
        && matches!(
            report
                .window
                .as_deref()
                .unwrap_or("")
                .replace('\\', "/")
                .as_str(),
            "" | "//"
        );
    ensure!(
        usize::from(report.popup.is_some())
            + usize::from(report.navigation.is_some())
            + usize::from(report.close.is_some() && !root_change)
            + usize::from(change.is_some())
            <= 1
            && (report.window.is_none() || report.navigation.is_some()),
        "Conflicting navigation requests"
    );
    let mut branch = desk.scripts.branch();
    if let Some(name) = &report.close {
        let (_, popup) = desk.scripts.popup.as_ref().context("No active popup")?;
        ensure!(
            !name.is_empty() && (name == &popup.name || desk.popup_path(name, window)? == branch),
            "Popup name mismatch"
        );
    }
    if let Some(name) = &report.navigation {
        let index = target(&desk.doc, binding.screen, name)?;
        let path = report.window.as_deref().unwrap_or("").replace('\\', "/");
        let root = matches!(path.as_str(), "" | "//");
        if root_change {
            ensure!(!desk.scripts.parents.is_empty(), "Missing popup caller");
            branch.clear();
            destination = Some(index);
        } else if root || matches!(path.as_str(), "~" | "~/") || (path == "." && window.is_empty())
        {
            // Changing the active surface to itself preserves module state,
            // timers, controls and pending input, just like a window change.
            if index != desk.screen {
                destination = Some(index);
            }
        } else {
            let path = popups::local_path(&path, &branch)?;
            change = Some(placements::window_change(desk, window, &path, index)?);
        }
    } else if let Some(mut popup) = report.popup.take() {
        desk.validate_popup(&mut popup, window)?;
        if let Some((from, _)) = &desk.scripts.popup
            && branch == popup.path()
        {
            if popup.toggle {
                destination = Some(*from);
                report.close = Some(branch);
                branch = desk.scripts.caller_branch();
            }
        } else {
            destination = Some(target(&desk.doc, binding.screen, &popup.screen)?);
            branch = popup.path();
            report.popup = Some(popup);
        }
    } else if report.close.is_some() {
        destination = Some(desk.scripts.popup.as_ref().context("No active popup")?.0);
        branch = desk.scripts.caller_branch();
    }
    let focus = if let Some(name) = &report.focus {
        let name = popups::local_path(name, &branch)?;
        if let Some(next) = destination {
            let mut overlays = Overlays::default();
            if branch.is_empty()
                && let Some(locals) = desk.scripts.instance_inputs.get(&next)
            {
                overlays.locals.clone_from(locals);
            }
            let scene = desk
                .simulation()
                .scene(&desk.doc.screens[next], &overlays)?;
            Some(placements::object_path(&scene, &vec![], &name)?)
        } else if let Some(change) = &change {
            Some(change.focus(desk, window, &name)?)
        } else {
            Some(placements::object_path(
                &desk.scene,
                &binding.address(window).route,
                &name,
            )?)
        }
    } else {
        None
    };
    let language = report
        .language
        .map(|id| select_language(&desk.doc.manifest["languages"], id))
        .transpose()?;
    Ok(Effects {
        writes,
        locals: local_writes.into_iter().collect(),
        compiled,
        window: change,
        destination,
        redirect_root: root_change,
        focus,
        language,
    })
}

pub(super) fn apply_properties(
    screen: &mut Value,
    writes: Vec<Property>,
    window: &Route,
    overlays: &mut BTreeMap<Address, Value>,
) {
    // Name checks alone cannot prove an overlay belongs to a unique
    // item ID. Count all nodes, including inaccessible subtrees.
    let mut duplicates = BTreeSet::new();
    if !writes.is_empty() {
        let mut ids = BTreeSet::new();
        let mut pending = vec![&screen["root"]];
        while let Some(node) = pending.pop() {
            let id = text(&node["id"]);
            if !ids.insert(id) {
                duplicates.insert(id.to_owned());
            }
            pending.extend(array(&node["children"]));
        }
    }
    let mut by_item: BTreeMap<String, Values> = BTreeMap::new();
    for w in writes {
        by_item
            .entry(w.item)
            .or_default()
            .insert(w.property, w.value);
    }
    fn walk(
        node: &mut Value,
        writes: &BTreeMap<String, Values>,
        window: &Route,
        overlays: &mut BTreeMap<Address, Value>,
        duplicates: &BTreeSet<String>,
    ) {
        // Match the exact traversal used for the snapshot. A protected
        // subtree or layer may contain the same name as an admitted item.
        if restricted(node) {
            return;
        }
        if (node["geometry"].is_object() || node["kind"] == "screen")
            && let Some(props) = writes.get(text(&node["name"]))
        {
            let derived = props.keys().any(|k| BOX_FIELDS.contains(&k.as_str()))
                && deifinu::render::script_bounds(text(&node["objectType"]), &node["properties"])
                    .is_some();
            for (key, value) in props {
                let bound = node["properties"]["Dynamics"]
                    .as_object()
                    .into_iter()
                    .flatten()
                    .any(|(name, binding)| {
                        binding["ObjectType"] != "HmiScriptDynamic"
                            && binding["Property"]
                                .as_str()
                                .filter(|s| !s.is_empty())
                                .unwrap_or(name)
                                .trim_start_matches('.')
                                == key
                    });
                if bound || (derived && BOX_FIELDS.contains(&key.as_str())) {
                    // Keep original bindings, points and radii. Apply the
                    // write after evaluating each placement's current inputs.
                    let id = text(&node["id"]);
                    if !id.is_empty() && !duplicates.contains(id) {
                        overlays
                            .entry(Address {
                                route: window.clone(),
                                id: id.to_owned(),
                            })
                            .or_insert_with(|| json!({}))[key] = value.clone();
                    }
                    continue;
                }
                if key == "Visible" {
                    node["visible"] = value.clone();
                }
                // A library lookup uses the first dot as a separator.
                // A script result is already the literal display string.
                node["properties"][key] = if matches!(key.as_str(), "Text" | "AlternateText")
                    && text(value).contains('.')
                {
                    json!({"text": value})
                } else {
                    value.clone()
                };
            }
        }
        for child in node["children"].as_array_mut().into_iter().flatten() {
            walk(child, writes, window, overlays, duplicates);
        }
    }
    walk(&mut screen["root"], &by_item, window, overlays, &duplicates);
    deifinu::projection::refresh_bounds(screen);
}

#[test]
fn shape_box_writes_stay_on_the_calling_placement_and_keep_original_points() {
    let source = json!({"root":{"id":"root","children":[
        {"id":"p","name":"Triangle","objectType":"HmiPolygon","geometry":{},
         "properties":{"Left":10,"Top":10,"Points":[[10,20],[30,20],[10,40]]}}
    ]}});
    let mut screen = source.clone();
    let route = vec![deifinu::render::Step {
        item_id: "operator".into(),
        target_path: "Screen".into(),
    }];
    let address = Address {
        route: route.clone(),
        id: "p".into(),
    };
    let write = |key: &str, n: i32| Property {
        item: "Triangle".into(),
        property: key.into(),
        value: json!(n),
    };
    let mut overlays = BTreeMap::new();
    apply_properties(
        &mut screen,
        vec![write("Left", 80), write("Width", 90)],
        &route,
        &mut overlays,
    );
    let p = &screen["root"]["children"][0]["properties"];
    assert_eq!(p, &source["root"]["children"][0]["properties"]);
    assert_eq!(overlays.len(), 1);
    let mut snapshot = p.clone();
    normalized_fields("HmiPolygon", &mut snapshot, overlays.get(&address));
    assert_eq!(snapshot["Left"], 80);
    assert_eq!(snapshot["Width"], 90);
    assert_eq!(snapshot["Top"].as_f64(), Some(30.));
    let mut sibling = p.clone();
    normalized_fields("HmiPolygon", &mut sibling, None);
    assert_eq!(sibling["Left"].as_f64(), Some(20.));
    assert_eq!(sibling["Width"].as_f64(), Some(20.));
    screen["root"]["children"]
        .as_array_mut()
        .unwrap()
        .push(json!({
            "id":"p","name":"Hidden","properties":{"Authorization":"Protected"}
        }));
    apply_properties(&mut screen, vec![write("Left", 11)], &route, &mut overlays);
    assert_eq!(overlays[&address]["Left"], 80);
}

#[test]
fn typed_script_captions_read_after_localization_and_later_overrides_are_literal() -> Result<()> {
    let mut desk = Desk {
        language: "pl-PL".into(),
        ..Default::default()
    };
    let mut source = json!({"name":"Main","sourcePath":"Device/Screens/Main.screen.hmi.yml",
    "width":200,"height":80,"root":{"id":"root","children":[
        {"id":"button","name":"Start","objectType":"HmiButton","geometry":{},
            "properties":{"Text AS String":{"text":{"en-US":"Ready","pl-PL":"Gotowy"}},"AlternateText":"Stopped"}}
    ]}});
    let binding = Binding {
        screen: 0,
        item: "button".into(),
        name: "Start".into(),
        module: String::new(),
        function: String::new(),
        faceplate: None,
        trigger: Trigger::Automatic("Text".into()),
    };
    desk.doc.screens.push(source.clone());
    let read = |desk: &Desk| snapshot_at(desk, &binding, &BTreeMap::new(), &vec![]);
    assert_eq!(read(&desk)?.items["Start"]["Text"], "Gotowy");
    desk.scripts.overlays.properties.insert(
        Address {
            route: vec![],
            id: "button".into(),
        },
        json!({"Text":"TextLibrary.literal"}),
    );
    assert_eq!(read(&desk)?.items["Start"]["Text"], "TextLibrary.literal");
    source["root"]["children"][0]["properties"]["Text"] = json!({"text":"TextLibrary.literal"});
    desk.scripts.overlays.properties.clear();
    desk.scripts.preview = Some(source);
    assert_eq!(read(&desk)?.items["Start"]["Text"], "TextLibrary.literal");
    assert!(valid_property("Font.Italic", &json!(true)));
    assert!(valid_property("Font.Italic", &json!(false)));
    for bad in [json!("true"), json!(1), json!({"value":true})] {
        assert!(!valid_property("Font.Italic", &bad));
    }
    Ok(())
}

#[test]
fn line_markers_require_a_known_integer_or_named_end() {
    for (name, code) in [
        ("Line", 0),
        ("EmptyArrow", 1),
        ("Arrow", 2),
        ("ReversedArrow", 3),
        ("EmptyCircle", 5),
        ("Circle", 6),
    ] {
        for value in [
            json!(name),
            json!(format!("HmiLineEnd.{name}")),
            json!(code),
            json!(code.to_string()),
        ] {
            assert!(valid_property("StartType", &value));
            assert_eq!(fields(&json!({"EndType":value}))["EndType"], code);
        }
    }
    for value in [
        json!(4),
        json!(3.5),
        json!("4"),
        json!("BottomToTop"),
        json!("x..Arrow"),
        json!(false),
    ] {
        assert!(!valid_property("EndType", &value));
        assert!(
            fields(&json!({"StartType":value}))
                .get("StartType")
                .is_none()
        );
    }
    assert!(valid_property("FillDirection", &json!("BottomToTop")));
}
