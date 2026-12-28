//! Schema 0.6 maps a captured list identity to a verified equivalent in
//! this bundle. Keep names distinct from numeric IDs, including "7" vs 7,
//! and never reuse a mapping across definition paths or list kinds.
use super::*;

#[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
enum Reference {
    Named(String),
    Element(Option<i32>, i32),
}

fn numeric(value: &Value) -> Option<i32> {
    let n = value.as_f64()?;
    (n.fract() == 0. && (0.0..=f64::from(i32::MAX)).contains(&n)).then_some(n as i32)
}

fn reference(raw: &Value) -> Option<Reference> {
    if let Some(name) = raw.as_str() {
        return Some(Reference::Named(name.into()));
    }
    if raw.is_number() {
        return Some(Reference::Element(None, numeric(raw)?));
    }
    let owner = match raw.get("objectId") {
        Some(id) => Some(numeric(id)?),
        None => None,
    };
    Some(Reference::Element(owner, numeric(&raw["elementId"])?))
}

fn manifest_value(raw: &Value) -> &Value {
    if !raw["name"].is_null() {
        &raw["name"]
    } else if raw["objectId"].is_null() {
        &raw["elementId"]
    } else {
        raw
    }
}

#[derive(Debug, Default)]
pub(in crate::render) struct Remappings(BTreeMap<(bool, Reference), Value>);

impl Remappings {
    pub(in crate::render) fn from_entry(entry: &Value) -> Option<Arc<Self>> {
        let rows = array(&entry["listRemappings"]);
        if rows.is_empty() {
            return None;
        }
        let mut remaps = Self::default();
        for row in rows {
            let graphic = match text(&row["kind"]) {
                "text" => false,
                "graphic" => true,
                _ => continue,
            };
            let Some(source) = reference(manifest_value(&row["source"])) else {
                continue;
            };
            // Normalized duplicate identities fail closed even in a
            // hand-built document that skipped structural validation.
            remaps
                .0
                .entry((graphic, source))
                .and_modify(|slot| *slot = Value::Null)
                .or_insert_with(|| manifest_value(&row["target"]).clone());
        }
        Some(Arc::new(remaps))
    }
}

impl PlateValues {
    pub(super) fn list<'a>(&'a self, raw: &'a Value, graphic: bool) -> &'a Value {
        self.remappings
            .as_ref()
            .and_then(|map| map.0.get(&(graphic, reference(raw)?)))
            .unwrap_or(raw)
    }
}
