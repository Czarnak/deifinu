//! Resolve exact declared interface keys for one verified placement. Keep
//! records out of the tag store and do not infer bindings from nested keys.
use super::*;
use deifinu::render::PlateValues;
use serde_json::json;

const DEPTH: usize = 24;
const PER_VALUE: usize = 256;
const PER_CALL: usize = 4096;

// Match the worker's plain JSON records. A malformed or over-budget record
// stays declared but unavailable, with no partially reconstructed children.
fn allowed(value: &Value, depth: usize, remaining: &mut usize) -> bool {
    if depth > DEPTH {
        return false;
    }
    if depth != 0 || value.is_object() {
        let Some(next) = remaining.checked_sub(1) else {
            return false;
        };
        *remaining = next;
    }
    match value {
        Value::Object(map) => map
            .iter()
            .all(|(k, v)| k.len() <= 1024 && allowed(v, depth + 1, remaining)),
        Value::Bool(_) => true,
        Value::Number(n) => n.as_f64().is_some_and(|v| {
            v.is_finite() && (v.fract() != 0. || v.abs() <= 9_007_199_254_740_991.)
        }),
        Value::String(s) => s.len() <= 65536,
        Value::Array(_) | Value::Null => false,
    }
}

fn placement<'a>(doc: &'a Document, screen: &'a Value, route: &Route) -> Option<&'a Value> {
    let (leaf, ancestors) = route.split_last()?;
    if let Some(parent) = ancestors.last() {
        let definition = doc.definitions.get(&parent.target_path)?;
        array(&definition["screenItems"])
            .iter()
            .find(|node| element(node).as_deref() == Some(&leaf.item_id))
    } else {
        owner(screen, &leaf.item_id)
    }
}

fn protected(field: &Value) -> bool {
    scope::restricted(field)
        || ["Authorization", "authorization"]
            .iter()
            .any(|k| !field[*k].is_null() && field[*k] != "None")
}

fn structured_default<'a>(container: &Value, property: &'a Value, name: &str) -> Option<&'a Value> {
    let default = property.get("defaultValue")?;
    if !default.is_object() || default.get("tag").is_some() {
        return None;
    }
    // An unresolved binding must not silently expose the fallback. Only
    // constants in the compiled definition can contribute nested records.
    for field in [".CustomProperties", "CustomProperties"] {
        let custom = &container["properties"][field];
        if custom.get(name).is_some() || custom.get(format!(".{name}")).is_some() {
            return None;
        }
    }
    if array(&container["parts"])
        .iter()
        .any(|part| part["dynamics"].get(name).is_some())
    {
        return None;
    }
    Some(default.get("text").unwrap_or(default))
}

pub(super) fn snapshot(
    doc: &Document,
    screen: &Value,
    route: &Route,
    def: &Value,
    sim: &Simulation<'_>,
    values: &mut PlateValues,
) -> Result<Values> {
    let container =
        placement(doc, screen, route).context("Missing verified faceplate placement")?;
    let mut inputs = Values::new();
    let mut remaining = PER_CALL;
    let mut bytes = 8 * 1024 * 1024usize;
    for property in array(&def["interface"]) {
        let Some(name) = property["name"].as_str().filter(|s| usable(s)) else {
            continue;
        };
        if protected(property) {
            values.properties.remove(name);
            continue;
        }
        let resolved = values.properties.get(name);
        let value = resolved.or_else(|| structured_default(container, property, name));
        let available = remaining.min(PER_VALUE);
        let mut budget = available;
        let mut result = Value::Null;
        if let Some(value) = value.filter(|v| allowed(v, 0, &mut budget)) {
            bytes = bytes
                .checked_sub(name.len() + 128 + serde_json::to_vec(value)?.len())
                .context("Faceplate inputs exceed 8 MiB")?;
            result = value.clone();
            if resolved.is_none() {
                // Linked display text uses one translation, whereas a script
                // can read all translations via the original property name.
                let mut label = json!({"Text":value});
                sim.localize_labels(&Value::Null, &mut label);
                if label["Text"].is_string() {
                    values.properties.insert(name.into(), label["Text"].take());
                }
            }
        }
        remaining -= available - budget;
        // JSON has no undefined. Null cannot be a legitimate interface value
        // and the private bridge translates it to undefined on read.
        inputs.insert(name.into(), result);
    }
    Ok(inputs)
}
