//! Faceplate data is per placement. An unmapped local never falls back to
//! a similarly named device tag. Only an explicit interface can pass values
//! across a faceplate boundary.
use super::*;
use crate::bundle::Document;
use crate::bundle::integer_value;
use dynamics::{range, range_value, typed};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};

type Values = BTreeMap<String, Value>;

#[derive(Default, Debug)]
pub struct PlateValues {
    pub tags: Values,
    pub types: BTreeMap<String, String>,
    pub properties: Values,
}

pub fn plate_start(tag: &Value) -> Value {
    let v = tag
        .get("startValue")
        .filter(|v| !v.is_null())
        .unwrap_or(&tag["initialValue"]);
    scalar(text(&tag["dataType"]), v)
}

fn scalar(kind: &str, v: &Value) -> Value {
    crate::bundle::starting_value(&json!({"DataType":kind,"InitialValue":v}))
}

fn unique<'a>(mut items: impl Iterator<Item = &'a Value>) -> Option<&'a Value> {
    let item = items.next()?;
    items.next().is_none().then_some(item)
}

/// Walk the plate suffix of a placement, starting with the containing screen.
/// The caller supplies its permitted upstream tags and any live screen edits.
pub fn plate_values(
    doc: &Document,
    screen: &Value,
    route: &Route,
    tags: &Values,
    overlays: &Overlays,
) -> Option<PlateValues> {
    let first = route
        .iter()
        .position(|step| doc.definitions.contains_key(&step.target_path))?;
    if route.len() > 8 || first > 0 && route[first - 1].target_path != screen["sourcePath"] {
        return None;
    }
    let mut parent = None;
    let mut seen = BTreeSet::new();
    for (index, step) in route.iter().enumerate().skip(first) {
        let path = &step.target_path;
        if !seen.insert(path) {
            return None;
        }
        let def = doc.definitions.get(path)?;
        if scene::restricted(&def["faceplate"]) {
            return None;
        }
        let item = if index == first {
            let mut candidates = vec![(&screen["root"], false)];
            let mut found = None;
            while let Some((node, ancestor)) = candidates.pop() {
                let blocked = ancestor || scene::restricted(node);
                if node["id"] == step.item_id && (blocked || found.replace(node).is_some()) {
                    return None;
                }
                candidates.extend(array(&node["children"]).iter().map(|n| (n, blocked)));
            }
            let item = found?;
            if item["objectType"] != "HmiFaceplateContainer"
                || item["faceplate"]["status"] != "resolved"
                || item["faceplate"]["path"] != *path
            {
                return None;
            }
            item
        } else {
            let parent_path = &route[index - 1].target_path;
            let source = doc.definitions.get(parent_path)?;
            let child = unique(array(&source["screenItems"]).iter().filter(|item| {
                scene::element_id(&item["elementId"]).as_ref() == Some(&step.item_id)
            }))?;
            if child_definition(doc, parent_path, child)? != path || plate_restricted(source, child)
            {
                return None;
            }
            child
        };
        let previous = parent.as_ref().map(|(d, p)| (*d, p));
        let values = scope(
            def,
            item,
            tags,
            overlays.locals.get(&route[..=index]),
            previous,
            true,
        )?;
        parent = Some((def, values));
    }
    parent.map(|(_, values)| values)
}

fn link<'a>(parent: &Value, part: &Value, key: &str, binding: &'a Value) -> Option<&'a str> {
    let reference = &binding["propertyLinkDynamic"];
    let id = reference["sourceScreenItemElemtId"].as_u64()?;
    let source = unique(
        array(&parent["faceplate"]["parts"])
            .iter()
            .filter(|p| p["elementId"] == id),
    )?;
    let name = reference["optionalName"]["name"].as_str()?;
    (!name.is_empty()
        && [source, part]
            .iter()
            .all(|p| p["type"] == "HmiDynamicPropertyPart" && p["property"] == 52)
        && binding["dynamicType"] == "PropertyLinkDynamic"
        && binding["valueConverter"].is_null()
        && binding["flags"] == 1
        && binding["optionalName"]["name"] == key
        && reference["flags"] == 1
        && reference["sourcePropertyId"] == "_NAMED_PROPERTY_")
        .then_some(name)
}

/// Only declared, unprotected scalar tags can enter a script snapshot.
pub fn plate_scalar_type(tag: &Value) -> Option<&str> {
    if scene::restricted(tag)
        || ["readOnly", "ReadOnly", "isArray"]
            .iter()
            .any(|k| tag[*k] == true)
        || ["authorization", "Authorization"]
            .iter()
            .any(|k| !tag[*k].is_null() && tag[*k] != "None")
        || tag["member"].is_object()
        || !array(&tag["member"]).is_empty()
        || !array(&tag["members"]).is_empty()
    {
        return None;
    }
    tag["dataType"].as_str()
}

fn input<'a>(item: &'a Value, name: &str) -> Option<&'a Value> {
    let custom = item["properties"]
        .get(".CustomProperties")
        .or_else(|| item["properties"].get("CustomProperties"))?;
    custom.get(format!(".{name}")).or_else(|| custom.get(name))
}

/// A malformed or ambiguous alias rejects resolution. An omitted alias is valid
/// and leaves the tag local, unless a default alias is explicitly declared.
pub fn plate_alias<'a>(container: &'a Value, property: &'a Value) -> Option<Option<&'a str>> {
    let name = property["name"].as_str()?;
    let target = match input(container, name) {
        None => property["defaultValue"].get("tag"),
        Some(field) => {
            let dynamic = &field["Dynamics"][name];
            if dynamic.get("Indirect").is_some_and(|v| {
                v != false && v != 0 && v != "0" && !text(v).eq_ignore_ascii_case("false")
            }) {
                return None;
            }
            let direct = field.get("Tag");
            if direct.is_some() && dynamic.get("Tag").is_some() && direct != dynamic.get("Tag") {
                return None;
            }
            direct.or_else(|| dynamic.get("Tag"))
        }
    };
    let Some(tag) = target else { return Some(None) };
    // A linked parent property and a device/local tag alias cannot both
    // own an input. An alias in defaultValue counts even without a field.
    if array(&container["parts"])
        .iter()
        .any(|part| part["dynamics"][name]["dynamicType"] == "PropertyLinkDynamic")
    {
        return None;
    }
    let name = tag.as_str()?;
    (!name.is_empty()
        && name.len() <= 1024
        && name.trim() == name
        && !name.starts_with('@')
        && !name.chars().any(char::is_control))
    .then_some(Some(name))
}

pub(super) fn scope(
    def: &Value,
    item: &Value,
    device: &Values,
    locals: Option<&Values>,
    parent: Option<(&Value, &PlateValues)>,
    snapshot: bool,
) -> Option<PlateValues> {
    let upstream = parent.map_or(device, |(_, v)| &v.tags);
    let mut values = PlateValues::default();
    let mut links = BTreeMap::new();
    if let Some((source, inputs)) = parent {
        for part in array(&item["parts"]) {
            for (key, binding) in part["dynamics"].as_object().into_iter().flatten() {
                let Some(name) = link(source, part, key, binding) else {
                    continue;
                };
                if links
                    .insert(key.as_str(), inputs.properties.get(name))
                    .is_some()
                {
                    return None;
                }
            }
        }
    }
    let mut aliases = BTreeMap::new();
    let mut seen = BTreeSet::new();
    for prop in array(&def["interface"]) {
        let Some(name) = prop["name"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        if !seen.insert(name) {
            return None;
        }
        let input = input(item, name).unwrap_or(&Value::Null);
        let alias = plate_alias(item, prop)?;
        let value = if let Some(source) = links.get(name) {
            if !input.is_null() {
                return None;
            }
            source.cloned()
        } else if let Some(tag) = alias {
            if let Some(local) = prop["localTagName"].as_str()
                && aliases.insert(local, tag).is_some()
            {
                return None;
            }
            upstream.get(tag).cloned()
        } else {
            let literal = typed(input, "Value");
            let literal = if literal.is_null() {
                &prop["defaultValue"]
            } else {
                literal
            };
            let kind = prop["dataType"]
                .as_str()
                .unwrap_or_else(|| text(&prop["typeSpecifier"]));
            (literal.is_number() || literal.is_string() || literal.is_boolean()).then(|| {
                if kind.is_empty() {
                    literal.clone()
                } else {
                    scalar(kind, literal)
                }
            })
        };
        if let Some(v) = value {
            values.properties.insert(name.into(), v);
        }
    }
    for tag in array(&def["localTags"]) {
        let (Some(name), Some(kind)) = (tag["name"].as_str(), tag["dataType"].as_str()) else {
            continue;
        };
        if snapshot && plate_scalar_type(tag).is_none() {
            continue;
        }
        if name.is_empty() || values.types.insert(name.into(), kind.into()).is_some() {
            return None;
        }
        let value = if let Some(alias) = aliases.get(name) {
            let Some(v) = upstream.get(*alias) else {
                continue;
            };
            v.clone()
        } else {
            locals
                .and_then(|m| m.get(name))
                .cloned()
                .unwrap_or_else(|| plate_start(tag))
        };
        values.tags.insert(name.into(), value);
    }
    Some(values)
}

fn tag_name<'a>(definition: &'a Value, tag: &'a Value) -> Option<&'a str> {
    if let Some(name) = tag["name"].as_str() {
        return Some(name);
    }
    let id = &tag["idRef"];
    if display(&id["systemId"]) != "4294967295" || display(&id["elementId"]) != "1" {
        return None;
    }
    let object = display(&id["objectId"]).parse::<u64>().ok()?;
    unique(
        array(&definition["localTags"])
            .iter()
            .filter(|v| v["objectId"] == object),
    )?["name"]
        .as_str()
}

pub(super) fn convert<'a>(value: &'a Value, table: &'a Value) -> Option<&'a Value> {
    if value.is_null() {
        return None;
    }
    if table.is_null() || matches!(text(&table["conditionType"]), "" | "None" | "Undefined") {
        return Some(value);
    }
    let entries = &table["mappingEntry"];
    let rows = if entries.is_object() {
        std::slice::from_ref(entries)
    } else {
        array(entries)
    };
    for row in rows {
        if match text(&table["conditionType"]) {
            "Range" => range(
                range_value(value)?,
                &row["rangeType"],
                &row["from"],
                &row["to"],
            )?,
            "SingleBit" => {
                let bit = u64::try_from(integer_value(&row["relevant"])?).ok()?;
                let expected = u64::try_from(integer_value(&row["condition"])?).ok()?;
                if !bit.is_power_of_two() || (expected != 0 && expected != bit) {
                    return None;
                }
                integer_value(value)? as u64 & bit == expected
            }
            _ => return None,
        } {
            return row.get("value");
        }
    }
    table.get("defaultValue")
}

impl Simulation<'_> {
    pub fn plate_properties(
        &self,
        definition: &Value,
        item: &Value,
        values: &PlateValues,
    ) -> Value {
        let mut result = item["properties"].clone();
        if !result.is_object() {
            return json!({});
        }
        for (key, dynamic) in item["dynamics"].as_object().into_iter().flatten() {
            let tag = &dynamic["tagDynamic"];
            let v = match text(&dynamic["dynamicType"]) {
                "PropertyLinkDynamic" => values.properties.get(text(
                    &dynamic["propertyLinkDynamic"]["optionalName"]["name"],
                )),
                "TagDynamic" if tag["isDirect"] != false => {
                    tag_name(definition, &tag["tag"]).and_then(|name| values.tags.get(name))
                }
                "FlashingDynamic" => dynamic["flashingDynamic"].get(if self.alternate {
                    "alternateValue"
                } else {
                    "value"
                }),
                _ => None,
            };
            if let Some(value) =
                v.and_then(|v| convert(v, &dynamic["valueConverter"]["mappingTable"]))
            {
                result[key] = value.clone();
            }
        }
        if item["type"] == "HmiSymbolicIOField" {
            self.symbolic_text(&mut result);
        }
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn named_parent_link_cannot_compete_with_an_explicit_or_default_alias() {
        let parent = json!({"faceplate":{"parts":[{"type":"HmiDynamicPropertyPart","property":52,"elementId":7}]}});
        let mut container = json!({"parts":[{"type":"HmiDynamicPropertyPart","property":52,
            "dynamics":{"Input":{"dynamicType":"PropertyLinkDynamic","flags":1,"optionalName":{"name":"Input"},
                "propertyLinkDynamic":{"sourceScreenItemElemtId":7,"flags":1,"sourcePropertyId":"_NAMED_PROPERTY_",
                    "optionalName":{"name":"Caption"}}}}}]});
        let mut binding =
            json!({"name":"Input","localTagName":"Signal","defaultValue":{"tag":"DeviceFlag"}});
        assert_eq!(plate_alias(&container, &binding), None);
        let def = json!({"interface":[binding]});
        let parent_values = PlateValues::default();
        for snapshot in [false, true] {
            assert!(
                scope(
                    &def,
                    &container,
                    &Values::new(),
                    None,
                    Some((&parent, &parent_values)),
                    snapshot
                )
                .is_none()
            );
        }
        binding["defaultValue"] = Value::Null;
        assert_eq!(plate_alias(&container, &binding), Some(None));
        container["properties"] = json!({".CustomProperties":{".Input":{"Tag":"Local"}}});
        assert_eq!(plate_alias(&container, &binding), None);
        container["parts"][0]["dynamics"] = json!({"Other":{"dynamicType":"PropertyLinkDynamic"}});
        assert_eq!(plate_alias(&container, &binding), Some(Some("Local")));
    }
}
