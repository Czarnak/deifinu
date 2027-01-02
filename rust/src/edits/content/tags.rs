use super::{Files, error};
use crate::edits::{
    check::{file_stem, read, tia_name},
    yaml,
};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

const SUFFIX: &str = ".hmi.yml";
const SIMPLE: &str = "SimpleTags";
const GROUPS: [&str; 3] = [SIMPLE, "StructureTags", "ArrayTags"];
const TYPES: [&str; 19] = [
    "Bool", "Byte", "SInt", "USInt", "Word", "Int", "UInt", "DWord", "DInt", "UDInt", "LWord",
    "LInt", "ULInt", "Real", "LReal", "Char", "WChar", "String", "WString",
];

fn info(path: &str) -> Option<(&str, String)> {
    let parts: Vec<_> = path.split('/').collect();
    let index = parts
        .iter()
        .position(|p| p.eq_ignore_ascii_case("hmi tags"))?;
    let file = parts.last()?;
    if parts[0] != "source"
        || index + 1 >= parts.len()
        || file.len() <= SUFFIX.len()
        || !file.to_ascii_lowercase().ends_with(SUFFIX)
        || parts.iter().any(|p| {
            p.is_empty()
                || p.ends_with([' ', '.'])
                || p.chars()
                    .any(|ch| ch.is_control() || "<>:\"|?*\\".contains(ch))
        })
    {
        return None;
    }
    let name = &file[..file.len() - SUFFIX.len()];
    let folder = parts[..=index].join("/").to_lowercase() + "/";
    Some((name, folder))
}

fn tag_name(name: &str) -> Result<()> {
    ensure!(
        name.trim() == name && tia_name(name).is_none(),
        error(
            "invalid_internal_tag_name",
            format!(r#"Invalid internal tag name "{name}"."#)
        )
    );
    Ok(())
}

fn scalar_type(input: &str) -> String {
    let name = input.trim().to_ascii_lowercase();
    name.strip_prefix("chromdatatype_")
        .unwrap_or(&name)
        .to_owned()
}

fn canonical(input: &str) -> Result<&'static str> {
    let key = scalar_type(input);
    TYPES
        .into_iter()
        .find(|t| t.eq_ignore_ascii_case(&key))
        .ok_or_else(|| {
            error(
                "unsupported_internal_tag_type",
                format!(r#"Unsupported internal tag type "{input}"."#),
            )
        })
}

fn length(kind: &str) -> usize {
    match kind {
        "Word" | "Int" | "UInt" => 2,
        "DWord" | "DInt" | "UDInt" | "Real" => 4,
        "LWord" | "LInt" | "ULInt" | "LReal" => 8,
        "String" | "WString" => 254,
        _ => 1,
    }
}

// Siemens permits decimal, JS-style integer literals and tagged IEC radices.
// Use a wider signed intermediate so ULInt values never pass through f64.
fn integer(value: &str) -> Option<i128> {
    if value.len() > 128 {
        return None;
    }
    if let Ok(n) = value.parse::<i128>() {
        return Some(n);
    }
    let lower = value.to_ascii_lowercase();
    for (prefix, radix) in [("0x", 16), ("0b", 2), ("0o", 8)] {
        if let Some(digits) = lower.strip_prefix(prefix) {
            return digits
                .chars()
                .all(|c| c.is_digit(radix))
                .then(|| i128::from_str_radix(digits, radix).ok())
                .flatten();
        }
    }
    let mut parts = lower.rsplit('#');
    let digits = parts.next()?.replace('_', "");
    let base = match parts.next()? {
        "16" => 16,
        "8" => 8,
        "2" => 2,
        _ => return None,
    };
    if let Some(prefix) = parts.next()
        && (prefix.is_empty()
            || !prefix.chars().all(|c| c.is_ascii_alphabetic())
            || parts.next().is_some())
    {
        return None;
    }
    if !digits.chars().all(|c| c.is_digit(base)) {
        return None;
    }
    i128::from_str_radix(&digits, base).ok()
}

fn decimal(value: &str) -> Option<f64> {
    value.trim().parse::<f64>().ok().filter(|v| v.is_finite())
}

fn validated(kind: &str, name: &str, value: &str, max: f64) -> Result<String> {
    let text = value.trim();
    let invalid = || {
        error(
            "invalid_internal_tag_value",
            format!(r#"Invalid {kind} initial value for "{name}"."#),
        )
    };
    let valid = match kind {
        "Bool" => {
            return match text.to_ascii_lowercase().as_str() {
                "1" | "true" => Ok("True".into()),
                "0" | "false" => Ok("False".into()),
                _ => Err(invalid()),
            };
        }
        "Real" | "LReal" => {
            decimal(text).is_some_and(|v| kind == "LReal" || (v as f32).is_finite())
        }
        "String" | "WString" | "Char" | "WChar" => {
            let count = value.encode_utf16().count();
            return if count as f64 <= max && (!kind.ends_with("Char") || count == 1) {
                Ok(value.to_owned())
            } else {
                Err(invalid())
            };
        }
        _ => {
            let signed = matches!(kind, "SInt" | "Int" | "DInt" | "LInt");
            let limit = 1i128 << (length(kind) * 8 - usize::from(signed));
            let min = if signed { -limit } else { 0 };
            integer(text).is_some_and(|n| (min..limit).contains(&n))
        }
    };
    ensure!(valid, invalid());
    Ok(text.to_owned())
}

fn new_row(input: &Value, name: &str) -> Result<Value> {
    let kind = canonical(input["dataType"].as_str().unwrap_or_default())?;
    let len = length(kind);
    let mut row = json!({"ObjectType":"HmiSimpleTag","DataType":kind,"AcquisitionCycle":"T1s","AccessMode":"SymbolicAccess","MaxLength":len.to_string()});
    if let Some(value) = input["initialValue"].as_str() {
        row["InitialValue"] = json!(validated(kind, name, value, len as f64)?);
    }
    if !input["comment"].is_null() {
        row["Comment"] = input["comment"].clone();
    }
    Ok(row)
}

fn initial(row: &Value) -> Result<&'static str> {
    if row.get("StartValue").is_some() {
        ensure!(
            row.get("InitialValue").is_none(),
            error(
                "ambiguous_internal_tag_value",
                "A tag contains both InitialValue and StartValue."
            )
        );
        Ok("StartValue")
    } else {
        Ok("InitialValue")
    }
}

fn set(row: &mut Value, key: &str, value: Value) -> Result<()> {
    ensure!(
        row.get(key).is_none_or(Value::is_string),
        error(
            "unsupported_yaml_layout",
            format!(r#""{key}" is not a scalar internal tag property."#)
        )
    );
    if value.is_null() {
        row.as_object_mut().unwrap().shift_remove(key);
    } else {
        row[key] = value;
    }
    Ok(())
}

fn edit_row(row: &mut Value, input: &Value, name: &str, baseline: Option<&Value>) -> Result<()> {
    let key = initial(row)?;
    let current = row["DataType"].as_str().unwrap_or_default();
    let kind = input["dataType"]
        .as_str()
        .map(canonical)
        .transpose()?
        .unwrap_or(current)
        .to_string();
    let changed = scalar_type(&kind) != scalar_type(current);
    if changed {
        set(row, "DataType", json!(kind))?;
        set(row, "MaxLength", json!(length(&kind).to_string()))?;
    }
    let existing = row[key].as_str().map(|s| json!(s));
    if let Some(value) = input
        .get("initialValue")
        .or_else(|| existing.as_ref().filter(|_| changed))
    {
        let previous = baseline
            .map(|b| initial(b).map(|k| b[k].as_str()))
            .transpose()?
            .flatten();
        ensure!(
            !((value.is_null() || value == "") && previous.is_some_and(|s| !s.is_empty())),
            error(
                "tia_tag_value_cannot_clear",
                format!(r#"The initial value of "{name}" must be cleared in TIA."#)
            )
        );
        let next = if let Some(value) = value.as_str() {
            let kind = canonical(&kind)?;
            let len = row["MaxLength"]
                .as_str()
                .and_then(decimal)
                .unwrap_or_else(|| length(kind) as f64);
            json!(validated(kind, name, value, len)?)
        } else {
            Value::Null
        };
        set(row, key, next)?;
    }
    if let Some(comment) = input.get("comment") {
        let previous = baseline.and_then(|b| b["Comment"].as_str());
        ensure!(
            !((comment.is_null() || comment == "") && previous.is_some_and(|s| !s.is_empty())),
            error(
                "tia_tag_value_cannot_clear",
                format!(r#"The comment of "{name}" must be cleared in TIA."#)
            )
        );
        set(row, "Comment", comment.clone())?;
    }
    Ok(())
}

fn invalid(message: impl Into<String>) -> anyhow::Error {
    error("invalid_tag_table_source", message)
}

fn names(map: &Value) -> Result<&Files> {
    map.as_object()
        .filter(|m| m.iter().all(|(k, v)| !k.is_empty() && v.is_object()))
        .ok_or_else(|| invalid("Expected named YAML mappings in the tag source."))
}

fn tables<'a>(path: &str, root: &'a Value) -> Result<Vec<(Option<&'a str>, &'a Value)>> {
    let mut result = Vec::new();
    if root["TagTables"].is_object() {
        for (name, fields) in names(&root["TagTables"])? {
            result.push((Some(name.as_str()), fields));
        }
    } else if root.get("TagTables").is_none() && GROUPS.iter().any(|g| root.get(g).is_some()) {
        result.push((None, root));
    }
    ensure!(
        !result.is_empty(),
        invalid(format!(r#"No tag table found in "{path}"."#))
    );
    for (_, table) in &result {
        for group in GROUPS {
            if let Some(entries) = table.get(group) {
                ensure!(
                    entries.is_object(),
                    invalid(format!(r#"Expected a mapping for "{group}" in "{path}"."#))
                );
                names(entries)?;
            }
        }
    }
    Ok(result)
}

fn named<'a>(path: &str, name: &str, root: &'a Value) -> Result<(Option<&'a str>, &'a Value)> {
    let tables = tables(path, root)?;
    if tables.len() == 1 {
        return Ok(tables[0]);
    }
    tables
        .into_iter()
        .find(|(key, _)| *key == Some(name))
        .ok_or_else(|| {
            error(
                "ambiguous_tag_table",
                format!(r#"No unique table matching "{name}" was found in the tag source."#),
            )
        })
}

fn parse(source: &str) -> Result<Value> {
    read(source).map_err(|e| invalid(e.to_string()))
}

fn occupied(
    files: &Files,
    folder: &str,
    path: &str,
    selected: Option<&str>,
) -> Result<HashSet<String>> {
    let mut used = HashSet::new();
    for (other, source) in files {
        let lower = other.to_lowercase();
        if !lower.starts_with(folder) || !lower.ends_with(SUFFIX) {
            continue;
        }
        ensure!(
            info(other).is_some(),
            error(
                "invalid_tag_table_path",
                format!(r#"Invalid HMI tag table path "{other}"."#)
            )
        );
        let root = parse(source.as_str().unwrap_or_default())?;
        for (key, table) in tables(other, &root)? {
            if other == path && key == selected {
                continue;
            }
            for group in GROUPS {
                if let Some(rows) = table[group].as_object() {
                    used.extend(rows.keys().map(|n| n.to_lowercase()));
                }
            }
        }
    }
    Ok(used)
}

struct Row<'a> {
    name: &'a str,
    group: &'static str,
    fields: &'a Value,
}
#[derive(Default)]
struct Index<'a>(HashMap<String, Option<Row<'a>>>);
impl<'a> Index<'a> {
    fn new(table: &'a Value) -> Self {
        let mut rows = HashMap::new();
        for group in GROUPS {
            if let Some(entries) = table[group].as_object() {
                for (name, fields) in entries {
                    rows.entry(name.to_lowercase())
                        .and_modify(|v| *v = None)
                        .or_insert(Some(Row {
                            name,
                            group,
                            fields,
                        }));
                }
            }
        }
        Self(rows)
    }
    fn find(&self, name: &str) -> Result<Option<&Row<'a>>> {
        match self.0.get(&name.to_lowercase()) {
            Some(Some(row)) => Ok(Some(row)),
            Some(None) => Err(error(
                "ambiguous_internal_tag",
                format!(r#"The tag "{name}" has multiple matching rows."#),
            )),
            None => Ok(None),
        }
    }
}

fn editable(row: &Row<'_>) -> Result<()> {
    ensure!(
        row.group == SIMPLE
            && row.fields["ObjectType"] == "HmiSimpleTag"
            && ["Connection", "Address", "SymbolicAddress", "PlcTag"]
                .iter()
                .all(|key| row.fields.get(key).is_none_or(|v| v == "")),
        error(
            "unsupported_internal_tag",
            format!(
                r#"Only simple internal tags can be edited. "{}" is read-only."#,
                row.name
            )
        )
    );
    Ok(())
}

fn taken(name: &str) -> anyhow::Error {
    error(
        "internal_tag_name_taken",
        format!(r#"The tag name "{name}" is already in use on this device."#),
    )
}

fn layout_error() -> anyhow::Error {
    error(
        "unsupported_yaml_layout",
        "Internal tag edits require block YAML mappings.",
    )
}

// An empty SimpleTags: {} placeholder can expand to a block. Retained
// nonempty flow mappings have no independent lines for tag or field edits.
// Follow only branches that changed, leaving unrelated inline data intact.
fn check_layout(source: &str, before: &Value, after: &Value) -> Result<()> {
    if !source.contains('{') || before == after {
        return Ok(());
    }
    let tree = crate::edits::syntax(source, tree_sitter_yaml::LANGUAGE.into())
        .map_err(|_| layout_error())?;
    let mut pending = vec![(tree.root_node(), before, after)];
    while let Some((mut node, old, new)) = pending.pop() {
        let Some(fields) = old.as_object().filter(|m| !m.is_empty()) else {
            continue;
        };
        while matches!(
            node.kind(),
            "stream" | "document" | "block_node" | "flow_node"
        ) {
            let mut cursor = node.walk();
            node = node
                .named_children(&mut cursor)
                .find(|c| !c.is_extra())
                .ok_or_else(layout_error)?;
        }
        ensure!(node.kind() == "block_mapping", layout_error());
        let mut cursor = node.walk();
        let pairs = node
            .named_children(&mut cursor)
            .filter(|n| n.kind() == "block_mapping_pair");
        for ((key, previous), pair) in fields.iter().zip(pairs) {
            if previous.is_object()
                && let Some(next) = new.get(key)
                && next != previous
            {
                let child = pair.child_by_field_name("value").ok_or_else(layout_error)?;
                pending.push((child, previous, next));
            }
        }
    }
    Ok(())
}

fn update(
    files: &Files,
    baseline: &Value,
    path: &str,
    name: &str,
    folder: &str,
    op: &Value,
) -> Result<String> {
    let source = files.get(path).and_then(Value::as_str).ok_or_else(|| {
        error(
            "tag_table_not_found",
            format!(r#"Tag table "{path}" is unavailable."#),
        )
    })?;
    let before = parse(source)?;
    let (key, table) = named(path, name, &before)?;
    let rows = Index::new(table);
    let captured = baseline[path].as_str().map(parse).transpose()?;
    let original = match &captured {
        Some(root) => Index::new(named(path, name, root)?.1),
        None => Index::default(),
    };
    let mut reserved = occupied(files, folder, path, key)?;
    let mut after = before.clone();
    let table = if let Some(key) = key {
        &mut after["TagTables"][key]
    } else {
        &mut after
    };
    if op["op"] == "upsertInternalTags" {
        for input in op["rows"].as_array().unwrap() {
            let name = input["name"].as_str().unwrap();
            tag_name(name)?;
            ensure!(reserved.insert(name.to_lowercase()), taken(name));
            if let Some(row) = rows.find(name)? {
                editable(row)?;
                let base = original.find(row.name)?.map(|r| r.fields);
                edit_row(&mut table[SIMPLE][row.name], input, name, base)?;
            } else {
                table[SIMPLE][name] = new_row(input, name)?;
            }
        }
    } else {
        let name = op["name"].as_str().unwrap();
        let row = rows.find(name)?.ok_or_else(|| {
            error(
                "internal_tag_not_found",
                format!(r#"No tag named "{name}" exists in this table."#),
            )
        })?;
        editable(row)?;
        ensure!(
            original.find(row.name)?.is_none(),
            error(
                "original_tia_tag",
                format!(
                    r#"Rename or delete the original tag "{}" in TIA."#,
                    row.name
                )
            )
        );
        let entries = table[SIMPLE].as_object_mut().unwrap();
        if op["op"] == "renameInternalTag" {
            let new = op["newName"].as_str().unwrap();
            tag_name(new)?;
            if new == row.name {
                return Ok(source.into());
            }
            ensure!(
                !reserved.contains(&new.to_lowercase())
                    && (new.to_lowercase() == row.name.to_lowercase() || rows.find(new)?.is_none()),
                taken(new)
            );
            let pos = entries.keys().position(|key| key == row.name).unwrap();
            let value = entries.shift_remove(row.name).unwrap();
            entries.shift_insert(pos, new.into(), value);
        } else {
            entries.shift_remove(row.name);
        }
    }
    check_layout(source, &before, &after)?;
    let updated = yaml::update_failsafe(source, &before, &after).map_err(|_| layout_error())?;
    named(path, name, &parse(&updated)?)?;
    Ok(updated)
}

fn validate(op: &Value) -> Result<()> {
    match op["op"].as_str() {
        Some("createTagTable") => return Ok(()),
        Some("deleteInternalTag") if op["name"].is_string() => return Ok(()),
        Some("renameInternalTag") if op["name"].is_string() && op["newName"].is_string() => {
            return Ok(());
        }
        Some("upsertInternalTags")
            if op["rows"].as_array().is_some_and(|rows| !rows.is_empty()) =>
        {
            for row in op["rows"].as_array().unwrap() {
                ensure!(
                    row["name"].is_string()
                        && row.get("dataType").is_none_or(Value::is_string)
                        && ["initialValue", "comment"]
                            .iter()
                            .all(|k| row[k].is_null() || row[k].is_string())
                        && row.as_object().is_some_and(|m| m.keys().all(|k| matches!(
                            k.as_str(),
                            "name" | "dataType" | "initialValue" | "comment"
                        ))),
                    error(
                        "invalid_internal_tag_row",
                        "Expected a name and optional DataType, InitialValue and Comment fields for each tag."
                    )
                );
            }
            return Ok(());
        }
        _ => (),
    }
    Err(error(
        "invalid_internal_tag_operation",
        "Invalid internal tag operation.",
    ))
}

pub(super) fn apply(original: &Files, baseline: &Value, ops: Vec<&Value>) -> Result<Files> {
    let mut files = original.clone();
    let mut changes = Files::new();
    for op in ops {
        let path = op["path"].as_str().unwrap_or_default();
        let (name, folder) = info(path).ok_or_else(|| {
            error(
                "invalid_tag_table_path",
                "An internal tag operation needs a valid project HMI tag table path.",
            )
        })?;
        validate(op)?;
        let text = if op["op"] == "createTagTable" {
            let key = path.to_lowercase();
            ensure!(
                !files
                    .keys()
                    .chain(baseline.as_object().into_iter().flat_map(|m| m.keys()))
                    .any(|p| p.to_lowercase() == key),
                error(
                    "tag_table_exists",
                    format!(r#"A tag table already uses "{path}"."#)
                )
            );
            if let Some(problem) = file_stem(name) {
                return Err(error("invalid_tag_table_name", problem));
            }
            format!(
                "#Version: 2.0\n#DirectExport\n\n{}",
                yaml::dump(
                    &json!({"TagTables":{(name):{"ObjectType":"TagTable","SimpleTags":{}}}})
                )
            )
        } else {
            update(&files, baseline, path, name, &folder, op)?
        };
        files.insert(path.into(), json!(text));
        changes.insert(path.into(), Value::String(text));
    }
    // Keep first-touch order even when a later row temporarily restores a table.
    changes.retain(|path, text| original.get(path) != Some(text));
    Ok(changes)
}
