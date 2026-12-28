//! Simulator capability checks. Neither a script nor its worker is an
//! authority on which objects, tags or screens may be changed.
use super::catalog::{Binding, Trigger, device};
use super::protocol::{Call, Property, Report, Values};
use super::*;
use anyhow::{bail, ensure};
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

fn restricted(node: &Value, depth: usize) -> bool {
    let auth = &node["properties"]["Authorization"];
    if !auth.is_null() && auth != "None" {
        return true;
    }
    match &node["parts"] {
        Value::Null => false,
        Value::Array(parts) => {
            !parts.is_empty()
                && (depth >= 8
                    || parts
                        .iter()
                        .any(|child| !child.is_object() || restricted(child, depth + 1)))
        }
        _ => true,
    }
}

fn disabled(p: &Value) -> bool {
    ["Enabled", "Visible"].iter().any(|key| {
        let v = &p[*key];
        v == false || v == 0 || text(v).eq_ignore_ascii_case("false") || v == "0"
    })
}

pub(super) fn allowed(sim: &Simulation<'_>, screen: &Value, id: &str) -> bool {
    fn visit(sim: &Simulation<'_>, screen: &Value, node: &Value, id: &str) -> bool {
        let p = sim.properties(screen, node);
        if restricted(node, 0)
            || disabled(&p)
            || node["visible"] == false && p["Dynamics"]["Visible"].is_null()
        {
            return false;
        }
        if node["id"] == id {
            if node["objectType"] == "HmiFaceplateContainer" {
                let Some(def) = sim
                    .document
                    .definitions
                    .get(text(&node["faceplate"]["path"]))
                else {
                    return false;
                };
                if restricted(&def["faceplate"], 0) || disabled(&def["faceplate"]["properties"]) {
                    return false;
                }
                // We can only route a pointer to a unique, unrestricted child
                // until full inner hit testing is available.
                if array(&def["screenItems"]).iter().any(|item| {
                    restricted(item, 0) || disabled(&sim.faceplate_properties(&p, item))
                }) {
                    return false;
                }
            }
            return true;
        }
        array(&node["children"])
            .iter()
            .any(|child| visit(sim, screen, child, id))
    }
    visit(sim, screen, &screen["root"], id)
}

fn fields(p: &Value) -> Value {
    let mut result = json!({});
    for &key in FIELDS {
        if let Some(v) = p
            .get(key)
            .filter(|v| v.is_string() || v.is_boolean() || v.is_number())
        {
            result[key] = v.clone();
        }
    }
    result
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

fn valid_property(key: &str, v: &Value) -> bool {
    let finite = |low: f64, high: f64| v.as_f64().is_some_and(|x| (low..=high).contains(&x));
    match key {
        "Visible" | "Enabled" => v.is_boolean(),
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
        "StartType" | "EndType" | "FillDirection" => {
            finite(0., 255.)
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

pub(super) fn snapshot(
    desk: &Desk,
    binding: &Binding,
    types: &BTreeMap<String, String>,
) -> Result<Call> {
    let screen = desk
        .scripts
        .preview
        .as_ref()
        .unwrap_or(&desk.doc.screens[desk.screen]);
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
    if let Some((id, _)) = LANGUAGES.iter().find(|(_, s)| *s == desk.language) {
        local.insert("@CurrentLanguage".into(), json!(id));
    }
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
    let mut duplicate = BTreeSet::new();
    let mut add = |name: String, props: &Value| -> Result<()> {
        charge(&mut budget, &name, &Value::Null)?;
        for key in FIELDS {
            if let Some(v) = props.get(*key) {
                charge(&mut budget, key, v)?;
            }
        }
        if !duplicate.contains(&name) && call.items.insert(name.clone(), fields(props)).is_some() {
            call.items.remove(&name);
            duplicate.insert(name);
        }
        Ok(())
    };
    if let Some(fp) = &binding.faceplate {
        call.item = fp.name.clone();
        let container = nodes(screen)
            .into_iter()
            .find(|node| node["id"] == binding.item)
            .context("Faceplate is missing")?;
        let def = desk
            .doc
            .definitions
            .get(text(&container["faceplate"]["path"]))
            .context("Unresolved faceplate")?;
        for item in array(&def["screenItems"]) {
            let p = sim.faceplate_properties(&container["properties"], item);
            add(text(&p["Name"]).to_owned(), &p)?;
        }
        for (property, input) in container["properties"][".CustomProperties"]
            .as_object()
            .into_iter()
            .flatten()
        {
            let name = property.trim_start_matches('.');
            let tag = input["Tag"]
                .as_str()
                .or_else(|| input["Dynamics"][name]["Tag"].as_str());
            let value = if let Some(tag) = tag {
                local.get(tag)
            } else {
                input.as_object().and_then(|props| {
                    props
                        .iter()
                        .find(|(k, _)| k.split(" AS ").next() == Some("Value"))
                        .map(|(_, v)| v)
                })
            };
            if let Some(value) = value.filter(|v| v.is_string() || v.is_number() || v.is_boolean())
            {
                charge(&mut budget, name, value)?;
                call.faceplate_properties.insert(name.into(), value.clone());
            }
        }
        for (alias, name) in &fp.aliases {
            if let Some(value) = local.get(name) {
                charge(&mut budget, alias, value)?;
                call.tags.insert(alias.clone(), value.clone());
            }
        }
    } else {
        let mut stack = vec![&screen["root"]];
        let mut owner_in_scope = false;
        while let Some(node) = stack.pop() {
            if restricted(node, 0) {
                continue;
            }
            if node["geometry"].is_object() || node["kind"] == "screen" {
                owner_in_scope |= node["id"] == binding.item;
                add(
                    text(&node["name"]).to_owned(),
                    &sim.properties(screen, node),
                )?;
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

const LANGUAGES: &[(i32, &str)] = &[
    (1033, "en-US"),
    (1045, "pl-PL"),
    (1031, "de-DE"),
    (1036, "fr-FR"),
    (3082, "es-ES"),
    (1040, "it-IT"),
];

fn target(doc: &Document, current: usize, name: &str) -> Result<usize> {
    let owner = |s: &Value| device(text(&s["sourcePath"]), "screens");
    let scope = owner(&doc.screens[current]).context("Unknown device")?;
    let mut matches = doc
        .screens
        .iter()
        .enumerate()
        .filter(|(_, s)| s["name"] == name && owner(s).as_ref() == Some(&scope));
    let (index, _) = matches
        .next()
        .context("Screen not available on this device")?;
    ensure!(matches.next().is_none(), "Ambiguous screen name");
    Ok(index)
}

pub(super) struct Effects {
    pub writes: Vec<(String, Value)>,
    pub destination: Option<usize>,
    pub focus: Option<usize>,
    pub language: Option<String>,
}

fn equivalent(a: &Value, b: &Value) -> bool {
    a == b || (a.is_number() && b.is_number() && a.as_f64() == b.as_f64())
}

pub(super) fn validate(
    desk: &Desk,
    pending: &Pending,
    binding: &Binding,
    types: &BTreeMap<String, String>,
    report: &mut Report,
) -> Result<Effects> {
    ensure!(
        report.writes.len() <= 1024
            && report.properties.len() <= 1024
            && report.reads.len() <= 1024
            && report.issues.len() <= 256
            && report.trace.len() <= 256
            && report
                .issues
                .iter()
                .chain(&report.trace)
                .all(|s| s.len() <= 2048),
        "Too many script effects"
    );
    let mut staged = Values::new();
    let mut stale = BTreeSet::new();
    let mut writes = Vec::new();
    for w in &report.writes {
        let name = tag_name(binding, &w.name).context("Unknown tag alias")?;
        let kind = types
            .get(name)
            .context("Tag cannot be written in this context")?;
        let original = pending
            .tags
            .get(&w.name)
            .context("Tag outside the simulator snapshot")?;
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
    if let Some(v) = report.result.take() {
        let key = match &binding.trigger {
            Trigger::Event(_) => None,
            Trigger::Automatic(k) | Trigger::Tags(k, _) | Trigger::Cyclic(k, _) => Some(k),
        };
        if let Some(key) = key {
            report.properties.push(Property {
                item: binding.name.clone(),
                property: key.clone(),
                value: v,
            });
        }
    }
    if binding.faceplate.is_some() {
        ensure!(
            report.properties.is_empty()
                && report.navigation.is_none()
                && report.popup.is_none()
                && report.close.is_none()
                && report.language.is_none()
                && !report.login
                && !report.logoff,
            "Faceplate scripts cannot change screen items, navigation, language or login"
        );
    }
    for w in &report.properties {
        ensure!(
            pending.items.contains(&w.item) && valid_property(&w.property, &w.value),
            "Invalid item write to {}.{}",
            w.item,
            w.property
        );
        if w.property == "Screen" {
            let name = text(&w.value);
            target(&desk.doc, desk.screen, name)?;
            // The renderer still resolves nested windows by unqualified name.
            // Avoid displaying a different device with a matching screen.
            ensure!(
                desk.doc
                    .screens
                    .iter()
                    .filter(|s| s["name"] == name)
                    .count()
                    == 1
                    && nodes(&desk.doc.screens[desk.screen])
                        .into_iter()
                        .any(|n| n["name"] == w.item && n["objectType"] == "HmiScreenWindow"),
                "Expected a screen window and a unique target"
            );
        }
    }
    let mut destination = None;
    ensure!(
        usize::from(report.popup.is_some())
            + usize::from(report.navigation.is_some())
            + usize::from(report.close.is_some())
            <= 1,
        "Conflicting navigation requests"
    );
    if let Some(name) = &report.navigation {
        destination = Some(target(&desk.doc, desk.screen, name)?);
    } else if let Some(popup) = &report.popup {
        ensure!(
            desk.scripts.popup.is_none()
                && !popup.name.is_empty()
                && popup.name.len() <= 256
                && popup.title.len() <= 1024,
            "Invalid or nested popup"
        );
        destination = Some(target(&desk.doc, desk.screen, &popup.screen)?);
    } else if let Some(name) = &report.close {
        let (from, popup) = desk.scripts.popup.as_ref().context("No active popup")?;
        ensure!(
            name.trim_start_matches('/') == popup.name,
            "Popup name mismatch"
        );
        destination = Some(*from);
    }
    let focus = if let Some(name) = &report.focus {
        let name = name.strip_prefix("./").unwrap_or(name);
        let s = &desk.doc.screens[destination.unwrap_or(desk.screen)];
        let mut matches = nodes(s)
            .into_iter()
            .enumerate()
            .filter(|(_, n)| n["name"] == name);
        let (index, _) = matches.next().context("Unknown focus target")?;
        ensure!(matches.next().is_none(), "Ambiguous focus target");
        Some(index)
    } else {
        None
    };
    let language = if let Some(id) = report.language {
        let Some((_, lang)) = LANGUAGES.iter().find(|(code, _)| *code == id) else {
            bail!("Unsupported language")
        };
        ensure!(
            array(&desk.doc.manifest["languages"])
                .iter()
                .any(|v| v == lang),
            "Unavailable language"
        );
        Some(lang.to_string())
    } else {
        None
    };
    Ok(Effects {
        writes,
        destination,
        focus,
        language,
    })
}

pub(super) fn apply_properties(screen: &mut Value, writes: Vec<Property>) {
    let mut by_item: BTreeMap<String, Values> = BTreeMap::new();
    for w in writes {
        by_item
            .entry(w.item)
            .or_default()
            .insert(w.property, w.value);
    }
    fn walk(node: &mut Value, writes: &BTreeMap<String, Values>) {
        // Match the exact traversal used for the snapshot. A protected
        // subtree or layer may contain the same name as an admitted item.
        if restricted(node, 0) {
            return;
        }
        if (node["geometry"].is_object() || node["kind"] == "screen")
            && let Some(props) = writes.get(text(&node["name"]))
        {
            for (key, value) in props {
                if key == "Visible" {
                    node["visible"] = value.clone();
                }
                let p = &mut node["properties"];
                if let Some(d) = p.get_mut("Dynamics").and_then(Value::as_object_mut) {
                    d.retain(|name, v| {
                        v["Property"]
                            .as_str()
                            .unwrap_or(name)
                            .trim_start_matches('.')
                            != key
                    });
                }
                p[key] = value.clone();
            }
        }
        for child in node["children"].as_array_mut().into_iter().flatten() {
            walk(child, writes);
        }
    }
    walk(&mut screen["root"], &by_item);
    deifinu::projection::refresh_bounds(screen);
}
