use super::*;
use objects::Item;
const TAG: &str = "HmiTagDynamic";
const LIST: &str = "HmiResourceListDynamic";

pub(super) fn allowed(kind: &str, key: &str, mode: &str) -> bool {
    let Some(p) = property(kind, key) else {
        return false;
    };
    match (kind, key) {
        ("HmiGraphicView", "Graphic") => mode == "graphicList",
        ("HmiSymbolicIOField", "ProcessValue") => matches!(mode, "tag" | "textList"),
        ("HmiIOField", "ProcessValue") | ("HmiToggleSwitch", "IsAlternateState") => mode == "tag",
        (_, "Visible" | "Enabled") if p["kind"] == "boolean" => matches!(mode, "tag" | "bit"),
        _ => p["kind"] == "color" && matches!(mode, "range" | "bit"),
    }
}

fn direct(node: &Value) -> bool {
    node.get("Indirect")
        .is_none_or(|v| v == false || v == "False" || v == "false")
}
fn dynamic_key(item: &Value, key: &str, retarget: bool) -> Result<Option<String>> {
    let mut keys = entries(&item["Dynamics"]).filter(|(k, v)| {
        v["Property"] == key || (k.as_str() == key && (!retarget || v.get("Property").is_none()))
    });
    let result = keys.next().map(|(k, _)| k.clone());
    if keys.next().is_some() {
        return property_error(
            "ambiguous_binding",
            "Several dynamics target this property.",
            key,
        );
    }
    Ok(result)
}
pub(super) fn retarget(item: &mut Value, key: &str, value: &Value) -> Result<()> {
    let Some(current) = dynamic_key(item, key, true)? else {
        return property_error(
            "binding_not_found",
            "This property has no existing tag binding to retarget.",
            key,
        );
    };
    let dynamic = &mut item["Dynamics"][current];
    if dynamic["ObjectType"] != TAG || !direct(dynamic) {
        return property_error(
            "unsupported_binding",
            "This property does not have a supported direct tag binding.",
            key,
        );
    }
    if !scalar(&dynamic["Tag"]) {
        return property_error(
            "property_not_found",
            "The tag name is not an editable scalar.",
            key,
        );
    }
    dynamic["Tag"] = value.clone();
    Ok(())
}

fn converter_name(screen: &Value) -> String {
    fn gather(node: &Value, used: &mut BTreeSet<String>) {
        if let Some(key) = node["ValueConverter"].as_str() {
            used.insert(key.to_lowercase());
        }
        for (_, v) in entries(node) {
            gather(v, used);
        }
        for v in array(node) {
            gather(v, used);
        }
    }
    let mut used = entries(&screen["ValueConverters"])
        .map(|(k, _)| k.to_lowercase())
        .collect();
    gather(screen, &mut used);
    let mut key = "ValueConverter".to_owned();
    for index in 1.. {
        if !used.contains(&key.to_lowercase()) {
            break;
        }
        key = format!("ValueConverter_{index}");
    }
    key
}
fn converted(v: &Value, boolean: bool, key: &str) -> Result<Value> {
    if boolean && v.is_boolean() {
        return Ok(v.clone());
    }
    if !boolean && let Some(s) = geometry::color(v) {
        return Ok(json!(s));
    }
    property_error(
        "invalid_binding_output",
        if boolean {
            "Supply boolean outputs and fallback."
        } else {
            "Supply valid colors for outputs and fallback."
        },
        key,
    )
}
fn color_entry(row: &mut Value, v: Value, fallback: &Value) {
    row["Value AS Color"] = v;
    row["Flashing"] = json!(false);
    row["AlternateValue AS Color"] = fallback.clone();
    row["Rate"] = json!("Medium");
}
fn converter(binding: &Value, key: &str) -> Result<(Value, Option<Value>)> {
    let mut definition = json!({"ObjectType":"HmiValueConverter","ConditionType":"Undefined"});
    let mode = text(&binding["kind"]);
    if !matches!(mode, "range" | "bit") {
        return Ok((definition, None));
    }
    let boolean = matches!(key, "Visible" | "Enabled");
    let fallback = converted(&binding["fallback"], boolean, key)?;
    definition[if boolean {
        "Default AS Bool"
    } else {
        "Default AS Color"
    }] = fallback.clone();
    if mode == "range" {
        definition["ConditionType"] = json!("Range");
        let input = text(&binding["inputType"]);
        let rows = array(&binding["rows"]);
        let mut ordered = rows.iter().collect::<Vec<_>>();
        let from = |v: &Value| v["from"].as_f64().unwrap();
        ordered.sort_by(|a, b| from(a).total_cmp(&from(b)));
        let mut end = f64::NEG_INFINITY;
        for row in ordered {
            let start = from(row);
            let stop = row["to"].as_f64().unwrap();
            if start > stop || input == "DInt" && (!integer(&row["from"]) || !integer(&row["to"])) {
                return property_error(
                    "invalid_binding_range",
                    "Supply ordered finite bounds using the selected input type.",
                    key,
                );
            }
            if start <= end {
                return property_error(
                    "overlapping_binding_ranges",
                    "Range converter rows must not overlap, including their endpoints.",
                    key,
                );
            }
            end = stop;
        }
        for (index, row) in rows.iter().enumerate() {
            let mut fields = json!({"ObjectType":"HmiRangeValueConverterEntry","RangeType":"Range",
                (format!("From AS {input}")):row["from"],(format!("To AS {input}")):row["to"]});
            color_entry(
                &mut fields,
                converted(&row["value"], false, key)?,
                &fallback,
            );
            definition["Entries"][format!("Entry_{index}")] = fields;
        }
    } else {
        definition["ConditionType"] = json!("SingleBit");
        for (i, k) in ["off", "on"].into_iter().enumerate() {
            let suffix = "X".repeat(binding["bit"].as_f64().unwrap() as usize);
            let mut row = json!({"ObjectType":"HmiBitValueConverterEntry","ConditionPattern":format!("b{i}{suffix}")});
            let value = converted(&binding[k], boolean, key)?;
            if boolean {
                row["Value AS Bool"] = value;
            } else {
                color_entry(&mut row, value, &fallback);
            }
            definition["Entries"][format!("Entry_{i}")] = row;
        }
    }
    Ok((definition, Some(fallback)))
}
fn write(item: &mut Value, key: &str, value: Value, property: &str) -> Result<()> {
    if item.get(key).is_some_and(|v| !scalar(v)) {
        return property_error(
            "invalid_binding_structure",
            format!("{key} must be a scalar."),
            property,
        );
    }
    item[key] = value;
    Ok(())
}
pub(super) fn bind(screen: &mut Value, target: &Item, op: &Value) -> Result<()> {
    let item = target.get(screen);
    let kind = text(&item["ObjectType"]);
    let key = text(&op["property"]);
    let b = &op["binding"];
    let mode = text(&b["kind"]);
    if !allowed(kind, key, mode) {
        return property_error(
            "unsupported_binding",
            format!("This binding is unavailable for {kind}.{key}."),
            key,
        );
    }
    let expected = if mode == "graphicList" { LIST } else { TAG };
    let existing = dynamic_key(item, key, false)?;
    let mut fields = json!({"ObjectType":expected,"Tag":b["tag"],"Property":key});
    let current = existing.as_ref().map(|k| &item["Dynamics"][k]);
    if let Some(node) = current
        && (node["ObjectType"] != expected
            || node.get("Property").is_some_and(|p| p != key)
            || expected == TAG && !direct(node))
    {
        return property_error(
            "unsupported_binding",
            "This property has a dynamization that cannot be changed here.",
            key,
        );
    }
    if expected == LIST {
        fields["ResourceList"] = b["list"].clone();
    } else {
        let (definition, fallback) = converter(b, key)?;
        let direction = if let Some(v) = current.and_then(|v| v.get("Direction")) {
            if !matches!(text(v), "toTag" | "fromTag" | "biDirectional") {
                return property_error(
                    "unsupported_binding",
                    "This binding has an unsupported direction.",
                    key,
                );
            }
            text(v)
        } else if matches!(key, "ProcessValue" | "IsAlternateState") {
            "biDirectional"
        } else {
            "toTag"
        };
        fields["Indirect"] = json!(false);
        fields["Direction"] = json!(direction);
        let previous = current
            .filter(|v| v["Tag"] == b["tag"])
            .and_then(|v| v["ValueConverter"].as_str());
        let reference =
            if let Some(k) = previous.filter(|k| screen["ValueConverters"][*k] == definition) {
                k.to_owned()
            } else {
                let k = converter_name(screen);
                ensure_map(screen, "ValueConverters", "invalid_binding_structure")?
                    .insert(k.clone(), definition);
                k
            };
        fields["ValueConverter"] = json!(reference);
        if let Some(value) = fallback {
            write(target.get_mut(screen), key, value, key)?;
        }
    }
    let item = target.get_mut(screen);
    if mode == "textList" {
        write(item, "ResourceList", b["list"].clone(), key)?;
    }
    if let Some(k) = existing {
        let node = &mut item["Dynamics"][k];
        for (field, v) in entries(&fields) {
            write(node, field, v.clone(), key)?;
        }
    } else {
        ensure_map(item, "Dynamics", "invalid_binding_structure")?.insert(key.to_owned(), fields);
    }
    Ok(())
}

const COLLECTION: &str = ".CustomProperties";
const COLLECTION_TYPE: &str = "HmiFaceplateInterfacePropertyCollection";
const UNSUPPORTED: &str = "unsupported_faceplate_interface";
fn member_scalar(member: &mut Value, key: &str, value: Value, field: &str) -> Result<()> {
    if !scalar(&member[key]) {
        return property_error(
            UNSUPPORTED,
            "This interface assignment is not an editable scalar.",
            field,
        );
    }
    member[key] = value;
    Ok(())
}
pub(super) fn faceplate(item: &mut Value, layer: &str, op: &Value) -> Result<Value> {
    if item["ObjectType"] != "HmiFaceplateContainer" || !name(&item["ContainedType"]) {
        return fail(
            "invalid_faceplate_container",
            "Select a faceplate container with an existing compiled type.",
        );
    }
    let field = text(&op["interfaceName"]);
    let key = format!(".{field}");
    let assignment = &op["assignment"];
    let kind = text(&assignment["kind"]);
    let member_type = match kind {
        "simple" => "HmiFaceplateSimpleProperty",
        "tag" => "HmiFaceplateTagProperty",
        _ => "HmiFaceplateStructureTagProperty",
    };
    let mut report = json!({"item":op["item"],"layer":layer,"faceplateType":item["ContainedType"],"interfaceName":field,"bindingKind":kind});
    if let Some(tag) = assignment.get("tag") {
        report["tag"] = tag.clone();
    }
    if kind == "structureTag"
        && (item.get("CustomProperties").is_some()
            || assignment.as_object().is_none_or(|a| a.len() != 2))
    {
        return property_error(
            UNSUPPORTED,
            "Use one direct structured tag assignment.",
            field,
        );
    }
    let collection = ensure_map(item, COLLECTION, UNSUPPORTED)?;
    if collection
        .keys()
        .any(|k| k != &key && k.to_lowercase() == key.to_lowercase())
    {
        return property_error(
            "faceplate_interface_name_mismatch",
            "Use the captured spelling of this member.",
            field,
        );
    }
    if collection.is_empty() {
        collection.insert("ObjectType".into(), json!(COLLECTION_TYPE));
    }
    let present = collection.contains_key(&key);
    if kind == "structureTag"
        && (collection
            .get("ObjectType")
            .is_none_or(|ty| ty != COLLECTION_TYPE)
            || collection
                .keys()
                .any(|k| k != &key && normalized(k.trim_start_matches('.')) == normalized(field))
            || present
                && (collection[&key].as_object().is_none_or(|m| m.len() != 2)
                    || !name(&collection[&key]["Tag"])))
    {
        return property_error(
            UNSUPPORTED,
            "The existing structured assignment is ambiguous or has additional bindings.",
            field,
        );
    }
    if collection
        .get("ObjectType")
        .is_some_and(|t| t != COLLECTION_TYPE)
        || !present && !collection.contains_key("ObjectType")
    {
        return property_error(
            UNSUPPORTED,
            "Expected a faceplate interface property collection.",
            COLLECTION,
        );
    }
    let member = collection
        .entry(key)
        .or_insert_with(|| json!({"ObjectType":member_type}));
    if member["ObjectType"] != member_type {
        return property_error(
            UNSUPPORTED,
            format!("The existing .{field} assignment does not use a supported VCI layout."),
            &format!(".{field}"),
        );
    }
    if kind != "simple" {
        if present {
            member_scalar(member, "Tag", assignment["tag"].clone(), field)?;
        } else {
            member["Tag"] = assignment["tag"].clone();
        }
        return Ok(report);
    }
    report["dataType"] = assignment["dataType"].clone();
    let value = if assignment["dataType"] == "Color" {
        if present && geometry::color(&member["Value"]) == geometry::color(&assignment["value"]) {
            member["Value"].clone()
        } else {
            json!(geometry::color(&assignment["value"]))
        }
    } else {
        assignment["value"].clone()
    };
    if present {
        if member["DataType"] != assignment["dataType"] {
            return property_error(
                "faceplate_interface_type_mismatch",
                "The captured data type differs.",
                field,
            );
        }
        member_scalar(member, "Value", value, field)?;
    } else {
        member["Value"] = value;
        member["DataType"] = assignment["dataType"].clone();
    }
    if let Some(tag) = assignment.get("tag") {
        let current = dynamic_key(member, field, false)
            .map_err(|_| issue(UNSUPPORTED, "Ambiguous interface assignment.", Some(field)))?;
        if let Some(key) = current {
            let old = &mut member["Dynamics"][key];
            if old["ObjectType"] != TAG
                || old["Indirect"] == true
                || text(&old["Indirect"]).eq_ignore_ascii_case("true")
                || old.get("Property").is_some_and(|p| p != field)
            {
                return property_error(
                    UNSUPPORTED,
                    "Cannot replace a script, indirect binding or ambiguous assignment.",
                    field,
                );
            }
            member_scalar(old, "Tag", tag.clone(), field)?;
        } else {
            ensure_map(member,"Dynamics",UNSUPPORTED)?.insert(field.to_owned(),json!({"ObjectType":TAG,"Tag":tag,"Indirect":false,"Direction":"toTag","Property":field}));
        }
    }
    Ok(report)
}
