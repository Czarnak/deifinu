//! Evidence for an offline structure-tag assignment. A type spelling alone
//! cannot establish compatibility. Compare the complete ordered declaration
//! trees and keep the result separate from the simulator's scalar tag index.
use super::*;
use crate::bundle::{array, tags::device};

const LIMIT: usize = 65_536;
const DEPTH: usize = 12;
type Rows<'a> = BTreeMap<String, Option<(&'a str, &'a Value)>>;

#[derive(Eq, PartialEq, Ord, PartialOrd)]
enum Shape {
    Scalar(String),
    Structure(Vec<(String, Shape)>),
}

fn identifier(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && !s.starts_with(|c: char| c.is_ascii_digit())
        && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
}

pub(super) fn clear(value: &Value) -> bool {
    let Some(fields) = value.as_object() else {
        return false;
    };
    fields.iter().all(|(key, value)| {
        let name = key
            .split_once(" AS ")
            .map_or(key.as_str(), |(name, _)| name);
        match name.to_ascii_lowercase().as_str() {
            "authorization" => name == key && (value.is_null() || value == "None"),
            "readonly" | "isarray" | "indirect" => {
                name == key
                    && (value == false
                        || value
                            .as_str()
                            .is_some_and(|s| s.eq_ignore_ascii_case("false")))
            }
            "connection" | "address" | "symbolicaddress" | "plctag" => name == key && value == "",
            "flags" => name == key && value == 0,
            _ => true,
        }
    })
}

fn scalar(name: &str) -> Option<Shape> {
    let kind = name.to_ascii_uppercase();
    matches!(
        kind.as_str(),
        "BOOL"
            | "SINT"
            | "USINT"
            | "BYTE"
            | "INT"
            | "UINT"
            | "WORD"
            | "DINT"
            | "UDINT"
            | "DWORD"
            | "LINT"
            | "ULINT"
            | "LWORD"
            | "REAL"
            | "LREAL"
    )
    .then_some(Shape::Scalar(kind))
}

fn compiled_kind(value: &Value) -> Option<&str> {
    let kind = value.as_str()?;
    Some(kind.strip_prefix("ChromDataType_").unwrap_or(kind))
}

fn compiled(
    value: &Value,
    depth: usize,
    seen: &mut BTreeSet<u64>,
    remaining: &mut usize,
) -> Option<Shape> {
    *remaining = remaining.checked_sub(1)?;
    if depth >= DEPTH || !clear(value) || value.get("members").is_some() {
        return None;
    }
    let kind = compiled_kind(&value["dataType"])?;
    if kind != "Struct" {
        if depth == 0
            || value["$type"] != "VCS20LocalSimpleTagMember"
            || value.get("member").is_some()
        {
            return None;
        }
        return scalar(kind);
    }
    let expected = if depth == 0 {
        "VCS20LocalStructureTag"
    } else {
        "VCS20LocalStructureTagMember"
    };
    let rows = value["member"].as_array()?;
    if rows.is_empty() || value["$type"] != expected {
        return None;
    }
    let mut keys = BTreeSet::new();
    let mut fields = Vec::new();
    for row in rows {
        let name = row["name"].as_str()?;
        let name = name.strip_prefix('.').unwrap_or(name);
        let id = row["elementId"].as_u64()?;
        if !identifier(name)
            || !keys.insert(name.to_ascii_lowercase())
            || id > u32::MAX.into()
            || !seen.insert(id)
        {
            return None;
        }
        fields.push((name.to_owned(), compiled(row, depth + 1, seen, remaining)?));
    }
    Some(Shape::Structure(fields))
}

fn expected(def: &Value, name: &str) -> Option<Shape> {
    let entries = array(&def["interface"]);
    let mut members = entries.iter().filter(|row| {
        row["name"]
            .as_str()
            .is_some_and(|n| n.eq_ignore_ascii_case(name))
    });
    let port = members.next()?;
    if !identifier(name)
        || members.next().is_some()
        || port["name"] != name
        || port["$type"] != "VCS20FaceplateTagProperty"
        || port["tagPropertyType"] != "ComplexTag"
        || compiled_kind(&port["tagType"])? != "Struct"
        || !clear(port)
        || !port["defaultValue"].is_null()
    {
        return None;
    }
    // Nonempty compiled type references require nominal identity data which
    // this export cannot verify against a VCI structure definition.
    if port.get("supportedStructerdTagType").is_some()
        && port.get("supportedStructuredTagType").is_some()
    {
        return None;
    }
    for field in ["supportedStructerdTagType", "supportedStructuredTagType"] {
        if port.get(field).is_some_and(|v| v != &json!({"flags":0})) {
            return None;
        }
    }
    let id = port["localTag"].as_u64()?;
    let local = port["localTagName"].as_str()?;
    if id > u32::MAX.into() || !identifier(local) {
        return None;
    }
    let same = |row: &Value, id_key: &str, name_key: &str| {
        row[id_key]
            .as_u64()
            .or_else(|| row[id_key].as_str()?.parse().ok())
            == Some(id)
            || row[name_key]
                .as_str()
                .is_some_and(|n| n.eq_ignore_ascii_case(local))
    };
    if entries
        .iter()
        .filter(|row| same(row, "localTag", "localTagName"))
        .count()
        != 1
    {
        return None;
    }
    let mut locals = array(&def["localTags"])
        .iter()
        .filter(|row| same(row, "objectId", "name"));
    let tag = locals.next()?;
    if locals.next().is_some()
        || tag["name"] != local
        || tag["objectId"] != id
        || tag["isPublic"] != true
    {
        return None;
    }
    // Element 1 denotes the structure itself in the compiled local ID space.
    let mut remaining = LIMIT;
    compiled(tag, 0, &mut BTreeSet::from([1]), &mut remaining)
}

fn children(value: &Value) -> Option<Vec<(&str, &Value)>> {
    let mut fields = Vec::new();
    if let Some(map) = value.get("Members") {
        for (name, row) in map.as_object()? {
            fields.push((name.as_str(), row));
        }
    }
    for (name, row) in value.as_object()? {
        let field = name
            .split_once(" AS ")
            .map_or(name.as_str(), |(field, _)| field);
        if ["Members", "StructureType", "DataType", "ObjectType"]
            .iter()
            .any(|k| field.eq_ignore_ascii_case(k) && name != k)
        {
            return None;
        }
        if let Some(name) = name.strip_prefix('.') {
            if value.get("Members").is_some() {
                return None;
            }
            fields.push((name, row));
        }
    }
    Some(fields)
}

struct Types<'a> {
    names: Rows<'a>,
    remaining: usize,
}

impl Types<'_> {
    fn fields(&mut self, value: &Value, depth: usize) -> Option<Shape> {
        // Charge every scanned field even when an early malformed entry
        // rejects a named type that is referenced repeatedly.
        let count =
            value.as_object()?.len() + value["Members"].as_object().map_or(0, |map| map.len());
        self.remaining = self.remaining.saturating_sub(count);
        if self.remaining == 0 || depth >= DEPTH || !clear(value) {
            return None;
        }
        let fields = children(value)?;
        if fields.is_empty() {
            return None;
        }
        let mut keys = BTreeSet::new();
        let mut result = Vec::new();
        for (name, row) in fields {
            if !identifier(name) || !keys.insert(name.to_ascii_lowercase()) {
                return None;
            }
            result.push((name.to_owned(), self.shape(row, depth + 1)?));
        }
        Some(Shape::Structure(result))
    }

    fn shape(&mut self, value: &Value, depth: usize) -> Option<Shape> {
        self.remaining = self.remaining.checked_sub(1)?;
        if depth >= DEPTH || !clear(value) {
            return None;
        }
        let kind = match value.get("DataType") {
            None => "Struct",
            Some(v) => v.as_str()?,
        };
        let object = value.get("ObjectType");
        if !matches!(kind, "Struct" | "StructRef") {
            if depth == 0
                || object.is_some_and(|v| v != "HmiSimpleTag")
                || value.get("StructureType").is_some()
                || !children(value)?.is_empty()
            {
                return None;
            }
            return scalar(kind);
        }
        if object.is_some_and(|v| v != "HmiStructureTag") {
            return None;
        }
        if let Some(target) = value.get("StructureType") {
            let name = target.as_str()?;
            if !identifier(name) {
                return None;
            }
            let &(actual, definition) = self.names.get(&name.to_ascii_lowercase())?.as_ref()?;
            if actual != name
                || definition.get("StructureType").is_some()
                || definition.get("DataType").is_some_and(|v| v != "Struct")
                || definition
                    .get("ObjectType")
                    .is_some_and(|v| v != "HmiStructureTagType")
            {
                return None;
            }
            let shape = self.fields(definition, depth)?;
            if !children(value)?.is_empty() && self.fields(value, depth)? != shape {
                return None;
            }
            Some(shape)
        } else if kind == "StructRef" {
            None
        } else {
            self.fields(value, depth)
        }
    }
}

/// A device-scoped index for the assignment picker and final batch checks.
#[derive(Default)]
pub struct StructureTags(BTreeMap<Shape, Vec<String>>);

impl StructureTags {
    pub fn read(screen: &str, resources: &BTreeMap<String, Value>) -> Self {
        Self::index(screen, resources).unwrap_or_default()
    }

    fn index(screen: &str, resources: &BTreeMap<String, Value>) -> Option<Self> {
        let selected = device(screen, "screens")?;
        let mut types = Types {
            names: Rows::new(),
            remaining: LIMIT,
        };
        let mut tags = Rows::new();
        for (path, doc) in resources {
            if !path.starts_with("source/") || !path.to_ascii_lowercase().ends_with(".hmi.yml") {
                continue;
            }
            if let Some(definitions) = doc.get("StructureTagTypes")
                && ["types", "hmi types"]
                    .iter()
                    .any(|key| device(path, key).as_ref() == Some(&selected))
            {
                for (name, row) in definitions.as_object()? {
                    if types.names.len() >= LIMIT {
                        return None;
                    }
                    types
                        .names
                        .entry(name.to_ascii_lowercase())
                        .and_modify(|v| *v = None)
                        .or_insert(Some((name, row)));
                }
            }
            if device(path, "hmi tags").as_ref() != Some(&selected) {
                continue;
            }
            let tables = doc.get("TagTables")?.as_object()?;
            for table in tables.values() {
                let allowed = clear(table);
                for group in ["SimpleTags", "StructureTags", "ArrayTags"] {
                    let Some(rows) = table.get(group) else {
                        continue;
                    };
                    for (name, row) in rows.as_object()? {
                        if tags.len() >= LIMIT {
                            return None;
                        }
                        // A flat declaration can also claim a dotted member
                        // path, so the parent would not have one unique shape.
                        if let Some((parent, _)) = name.split_once(['.', '[']) {
                            tags.insert(parent.to_ascii_lowercase(), None);
                        }
                        let eligible = group == "StructureTags" && allowed && identifier(name);
                        tags.entry(name.to_ascii_lowercase())
                            .and_modify(|v| *v = None)
                            .or_insert(eligible.then_some((name, row)));
                    }
                }
            }
        }
        let mut choices = Self::default();
        for (name, row) in tags.into_values().flatten() {
            if let Some(shape) = types.shape(row, 0) {
                choices.0.entry(shape).or_default().push(name.to_owned());
            }
            if types.remaining == 0 {
                return None;
            }
        }
        Some(choices)
    }

    /// None means an unsupported, ambiguous or protected port. An empty
    /// slice means the declaration is valid but no matching tag was found.
    pub fn options(&self, definition: &Value, port: &str) -> Option<&[String]> {
        let shape = expected(definition, port)?;
        Some(self.0.get(&shape).map_or(&[], Vec::as_slice))
    }
}

#[cfg(test)]
mod tests;
