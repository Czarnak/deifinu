//! Faceplate data is per placement. An unmapped local never falls back to
//! a similarly named device tag. Only an explicit interface can pass values
//! across a faceplate boundary.
pub(super) mod lists;

use super::*;
use crate::bundle::Document;
use dynamics::{Kind, sample, typed};
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};

type Values = BTreeMap<String, Value>;

#[derive(Default, Debug)]
pub struct PlateValues {
    pub tags: Values,
    pub types: BTreeMap<String, String>,
    pub properties: Values,
    pub(super) remappings: Option<Arc<lists::Remappings>>,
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
            None,
        )?;
        parent = Some((def, values));
    }
    let (_, mut values) = parent?;
    let path = &route.last()?.target_path;
    values.remappings = unique(
        array(&doc.manifest["contents"]["faceplates"])
            .iter()
            .filter(|entry| entry["path"] == *path),
    )
    .and_then(lists::Remappings::from_entry);
    Some(values)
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

/// Display resolution can use the owning screen's language companion.
/// Script snapshots deliberately retain the scalar-only input contract.
pub(super) fn scope(
    def: &Value,
    item: &Value,
    device: &Values,
    locals: Option<&Values>,
    parent: Option<(&Value, &PlateValues)>,
    display: Option<(&Simulation<'_>, &Value)>,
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
            let explicit = typed(input, "Value");
            let default = &prop["defaultValue"];
            let literal = if explicit.is_null() {
                default
            } else {
                explicit
            };
            if let Some((sim, owner)) = display
                && (dynamics::is_text_reference(literal) || literal.is_object())
            {
                // A missing screen resource acts like an unset input, so
                // the captured default remains available to a child link.
                if let Some(label) = sim.localized(owner, literal, false).or_else(|| {
                    if !dynamics::is_text_reference(explicit) {
                        return None;
                    }
                    sim.localized(&Value::Null, default, false)
                        .or_else(|| default.as_str().map(|s| Value::String(s.into())))
                }) {
                    values.properties.insert(name.into(), label);
                }
                continue;
            }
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
        if display.is_none() && plate_scalar_type(tag).is_none() {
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

fn id(raw: &Value) -> Option<u64> {
    raw.as_u64().or_else(|| {
        let s = raw.as_str()?;
        s.bytes()
            .all(|c| c.is_ascii_digit())
            .then(|| s.parse::<u64>().ok())?
    })
}

// Compiled IDs are local to a definition. Never guess a member of a
// structured tag or fall back to a device value on a missing local.
fn local_name(definition: &Value, object: u64) -> Option<&str> {
    let local = unique(
        array(&definition["localTags"])
            .iter()
            .filter(|v| id(&v["objectId"]) == Some(object)),
    )?;
    if local["isArray"] == true
        || ["member", "members"]
            .iter()
            .any(|k| local[*k].is_object() || !array(&local[*k]).is_empty())
    {
        return None;
    }
    local["name"].as_str()
}

pub(super) fn tag_name<'a>(definition: &'a Value, tag: &'a Value) -> Option<&'a str> {
    if let Some(name) = tag["name"].as_str() {
        return Some(name);
    }
    let reference = tag.get("idRef").unwrap_or(tag);
    if id(&reference["systemId"])? != u64::from(u32::MAX) || id(&reference["elementId"])? != 1 {
        return None;
    }
    local_name(definition, id(&reference["objectId"])?)
}

fn property_sample(definition: &Value, scope: &PlateValues, name: &str) -> Option<(Value, Kind)> {
    let v = scope.properties.get(name)?;
    let kind = unique(
        array(&definition["interface"])
            .iter()
            .filter(|p| p["name"] == name),
    )
    .map_or(Kind::Other, |decl| {
        Kind::of(
            decl["dataType"]
                .as_str()
                .unwrap_or_else(|| text(&decl["typeSpecifier"])),
        )
    });
    sample(v, kind)
}

fn local_sample(scope: &PlateValues, name: &str) -> Option<(Value, Kind)> {
    let kind = scope.types.get(name).map_or(Kind::Other, |t| Kind::of(t));
    sample(scope.tags.get(name)?, kind)
}

fn presentation_parts(item: &Value, props: &mut Value) {
    for (kind, key) in [
        ("HmiFontPart", "Font"),
        ("HmiContentPart", "Content"),
        ("HmiPaddingPart", "Padding"),
    ] {
        let part = unique(array(&item["parts"]).iter().filter(|p| p["type"] == kind));
        if let Some(fields) = part.and_then(|p| p["properties"].as_object()) {
            if props[key].is_null() {
                props[key] = Value::Object(fields.clone());
            } else if key == "Content"
                && props[key].is_object()
                && props[key]["HorizontalTextAlignment"].is_null()
                && let Some(v) = fields.get("HorizontalTextAlignment")
            {
                props[key]["HorizontalTextAlignment"] = v.clone();
            }
        }
    }
}

impl Simulation<'_> {
    fn plate_sample(
        &self,
        definition: &Value,
        scope: &PlateValues,
        name: &str,
    ) -> Option<(Value, Kind)> {
        if name == "@CurrentLanguage" {
            return self.language_sample();
        }
        let Some(token) = name.strip_prefix('@').and_then(|s| s.strip_suffix(">@")) else {
            return local_sample(scope, name);
        };
        let (kind, address) = token.split_once('<')?;
        match kind {
            "p" | "P" => {
                let (owner, key) = address.split_once('.')?;
                if owner.is_empty()
                    || !owner.bytes().all(|c| c.is_ascii_digit())
                    || key.contains('@')
                {
                    return None;
                }
                property_sample(definition, scope, key)
            }
            "t" | "T" => {
                let (system, object) = address.split_once("::")?;
                if ![system, object]
                    .iter()
                    .all(|s| s.bytes().all(|c| c.is_ascii_digit()))
                    || system.parse::<u32>().ok()? != u32::MAX
                {
                    return None;
                }
                local_sample(scope, local_name(definition, object.parse().ok()?)?)
            }
            _ => None,
        }
    }

    fn plate_dynamic(
        &self,
        definition: &Value,
        scope: &PlateValues,
        key: &str,
        dynamic: &Value,
        flash: &mut flash::Frame,
    ) -> Option<Value> {
        let read = |name: &str| self.plate_sample(definition, scope, name);
        let tag = &dynamic["tagDynamic"];
        let converter = &dynamic["valueConverter"];
        let input = match text(&dynamic["dynamicType"]) {
            "PropertyLinkDynamic" => property_sample(
                definition,
                scope,
                text(&dynamic["propertyLinkDynamic"]["optionalName"]["name"]),
            ),
            "TagDynamic" if tag["isDirect"] != false => {
                tag_name(definition, &tag["tag"]).and_then(|name| local_sample(scope, name))
            }
            "ExpressionDynamic" => {
                if !converter["mappingTable"].is_null() {
                    return self.expression_table(&converter["mappingTable"], true, &read, flash);
                }
                if converter["expression"].is_null() {
                    return self.converted(&dynamic["expressionDynamic"], true, None, &read, flash);
                }
                None
            }
            "ResourceListDynamic" | "HmiResourceListDynamic" => {
                let data = &dynamic["resourceListDynamic"];
                let name = tag_name(definition, &data["tag"])?;
                let (v, _) = local_sample(scope, name)?;
                let list = scope.list(
                    &data["resourceList"],
                    key.to_ascii_lowercase().ends_with("graphic"),
                );
                return self.resource(key, list, &v);
            }
            "FlashingDynamic" | "HmiFlashingDynamic" => {
                let pattern = dynamic.get("flashingDynamic").unwrap_or(dynamic);
                if !pattern["condition"].is_null()
                    && !text(&pattern["condition"]).eq_ignore_ascii_case("always")
                {
                    return None;
                }
                return flash
                    .select(
                        &pattern["rate"],
                        &pattern["value"],
                        &pattern["alternateValue"],
                    )
                    .cloned();
            }
            _ => return None,
        };
        self.converted(converter, true, input, &read, flash)
    }

    pub fn plate_properties(
        &self,
        definition: &Value,
        item: &Value,
        values: &PlateValues,
    ) -> Value {
        self.plate_properties_at(definition, item, values, FlashPhases::still(self.alternate))
    }

    pub fn plate_properties_at(
        &self,
        definition: &Value,
        item: &Value,
        values: &PlateValues,
        phases: FlashPhases,
    ) -> Value {
        self.plate_properties_in_frame(
            definition,
            item,
            values,
            &mut flash::Frame::new(phases),
            |_, _| {},
        )
    }

    pub(super) fn plate_properties_in_frame(
        &self,
        definition: &Value,
        item: &Value,
        values: &PlateValues,
        flash: &mut flash::Frame,
        mut observe: impl FnMut(&str, Option<&Value>),
    ) -> Value {
        let mut result = item["properties"].clone();
        if !result.is_object() {
            result = json!({});
        }
        presentation_parts(item, &mut result);
        let mut process_resolved = true;
        for (key, dynamic) in item["dynamics"].as_object().into_iter().flatten() {
            let resolved = self.plate_dynamic(definition, values, key, dynamic, flash);
            if dynamic["dynamicType"] != "ScriptDynamic" {
                observe(key, resolved.as_ref());
            }
            if let Some(value) = resolved {
                result[key] = value;
            } else if key == "ProcessValue" {
                process_resolved = false;
            }
        }
        if item["type"] == "HmiSymbolicIOField" && process_resolved {
            if values.remappings.is_some() && result.get("ResourceList").is_some() {
                result["ResourceList"] = values.list(&result["ResourceList"], false).clone();
            }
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
        let doc = Document::default();
        let sim = Simulation {
            document: &doc,
            language: "en-US",
            tags: &doc.start,
            alternate: false,
            wireframe: false,
        };
        for display in [None, Some((&sim, &Value::Null))] {
            assert!(
                scope(
                    &def,
                    &container,
                    &Values::new(),
                    None,
                    Some((&parent, &parent_values)),
                    display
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
    #[test]
    fn compiled_expression_ids_and_property_links_stay_in_their_own_instance() {
        let doc = Document::default();
        let tags = Values::from([
            ("Count".to_owned(), json!(99)),
            ("Device".to_owned(), json!(true)),
        ]);
        let sim = Simulation {
            document: &doc,
            tags: &tags,
            language: "en-US",
            alternate: false,
            wireframe: false,
        };
        let def = json!({
            "interface":[{"name":"Caption","dataType":"WString"}],
            "localTags":[{"name":"Count","objectId":"12","dataType":"ChromDataType_LInt","startValue":"1"}]
        });
        let item = json!({"properties":{"Denied":"fallback","Wrong":"fallback","NoMember":"fallback"},
            "parts":[{"type":"HmiPaddingPart","properties":{"Top":4}},
                {"type":"HmiContentPart","properties":{"HorizontalTextAlignment":1}},
                {"type":"HmiFontPart","properties":{"Description":{"en-US":"Arial;14;0;0;0;400"}}}],
            "dynamics":{
                "Text":{"dynamicType":"ExpressionDynamic","expressionDynamic":{"expression":"@p<42.Caption>@"}},
                "Visible":{"dynamicType":"ExpressionDynamic","valueConverter":{"expression":"@t<4294967295::12>@ >= 2"}},
                "Color":{"dynamicType":"ExpressionDynamic","valueConverter":{"mappingTable":{
                    "defaultValue":"red","mappingEntry":[{"condition":"'Count' == 2","value":"blue"}]
                }}},
                "Enabled":{"dynamicType":"TagDynamic","tagDynamic":{"tag":{"name":"Count"}},"valueConverter":{"mappingTable":{
                    "conditionType":"Expression","mappingEntry":{"condition":{"expression":"'Count' * 3 == 6"},"value":true},"defaultValue":false
                }}},
                "Value":{"dynamicType":"TagDynamic","tagDynamic":{"tag":{"idRef":{"objectId":12,"elementId":"1","systemId":4294967295u32}}}},
                "Mask":{"dynamicType":"TagDynamic","tagDynamic":{"tag":{"name":"Count"}},"valueConverter":{"mappingTable":{
                    "conditionType":"SingleBit","mappingEntry":{"condition":"2","relevant":"2","value":"set"},"defaultValue":"clear"
                }}},
                "Denied":{"dynamicType":"ExpressionDynamic","expressionDynamic":{"expression":"'Device'"}},
                "Wrong":{"dynamicType":"ExpressionDynamic","valueConverter":{"expression":"@t<3::12>@"}},
                "NoMember":{"dynamicType":"ExpressionDynamic","valueConverter":{"expression":"@t<4294967295::12.2>@"}}
            }
        });
        let first = scope(
            &def,
            &Value::Null,
            &tags,
            None,
            None,
            Some((&sim, &Value::Null)),
        )
        .unwrap();
        let mut second = scope(
            &def,
            &Value::Null,
            &tags,
            None,
            None,
            Some((&sim, &Value::Null)),
        )
        .unwrap();
        second.properties.insert("Caption".into(), json!("Second"));
        second.tags.insert("Count".into(), json!(2));
        let p = sim.plate_properties(&def, &item, &first);
        assert_eq!(p["Value"], 1);
        assert_eq!(p["Visible"], false);
        assert_eq!(p["Color"], "red");
        assert_eq!(p["Enabled"], false);
        assert_eq!(p["Mask"], "clear");
        assert_eq!(p["Denied"], "fallback");
        assert_eq!(p["Wrong"], "fallback");
        assert_eq!(p["NoMember"], "fallback");
        assert_eq!(p["Padding"]["Top"], 4);
        assert_eq!(p["Content"]["HorizontalTextAlignment"], 1);
        assert_eq!(p["Font"]["Description"]["en-US"], "Arial;14;0;0;0;400");
        let p = sim.plate_properties(&def, &item, &second);
        assert_eq!(p["Value"], 2);
        assert_eq!(p["Visible"], true);
        assert_eq!(p["Color"], "blue");
        assert_eq!(p["Enabled"], true);
        assert_eq!(p["Mask"], "set");
        assert_eq!(p["Text"], "Second");
    }
}
