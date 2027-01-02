use super::{Source, collision_key};
use crate::editor::import::yaml;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Map, Value};
use std::collections::BTreeMap;

pub(super) const GROUPS: [&str; 3] = ["SimpleTags", "StructureTags", "ArrayTags"];
pub(super) const BINDINGS: [&str; 4] = ["Connection", "Address", "SymbolicAddress", "PlcTag"];

#[derive(Default)]
pub(super) struct Table {
    pub rows: Vec<Tag>,
    by_name: BTreeMap<String, usize>,
}

pub(super) struct Tag {
    pub name: String,
    pub key: String,
    group: &'static str,
    pub(super) fields: Map<String, Value>,
    annotations: yaml::Tags,
}

impl Table {
    pub fn read(file: Source<'_>) -> Result<Self> {
        let path = file.path;
        ensure!(
            !file.document.is_null(),
            "Could not read the SIMATIC SD tag table '{path}'."
        );
        // Compare SIMATIC scalar spellings, not the viewer's interpreted
        // booleans and numbers. Quoting alone does not change a value.
        let text = crate::vci::decode_text(file.bytes).context("Invalid tag table encoding.")?;
        let (mut root, mut annotations) = yaml::annotated(&text)?;
        if let Some(tables) = root.get("TagTables") {
            let name = file.name();
            ensure!(
                root.as_object().is_some_and(|m| m.len() == 1)
                    && tables.as_object().is_some_and(|m| m.len() == 1)
                    && matches!(
                        tables[name]["ObjectType"].as_str(),
                        Some("TagTable" | "HmiTagTable")
                    ),
                "'{path}' does not contain one tag table whose name matches the file."
            );
            root = root["TagTables"][name].take();
            annotations = annotations.take("TagTables").take(name);
        }
        ensure!(
            root.is_object() && !BINDINGS.iter().any(|key| root.get(*key).is_some()),
            "Could not read the SIMATIC SD tag table '{path}'."
        );

        let mut table = Table::default();
        for group in GROUPS {
            let Some(members) = root.get_mut(group) else {
                continue;
            };
            let Value::Object(members) = members.take() else {
                bail!("'{path}' has an invalid {group} mapping.");
            };
            let mut group_tags = annotations.take(group);
            for (name, value) in members {
                let key = collision_key(&name);
                let Value::Object(fields) = value else {
                    bail!("'{path}' contains an invalid or ambiguous HMI tag name.");
                };
                ensure!(
                    !name.is_empty()
                        && table
                            .by_name
                            .insert(key.clone(), table.rows.len())
                            .is_none(),
                    "'{path}' contains an invalid or ambiguous HMI tag name."
                );
                table.rows.push(Tag {
                    annotations: group_tags.take(&name),
                    name,
                    key,
                    group,
                    fields,
                });
            }
        }
        Ok(table)
    }

    pub fn get(&self, key: &str) -> Option<&Tag> {
        self.by_name.get(key).map(|&index| &self.rows[index])
    }
}

impl Tag {
    pub fn internal(&self) -> bool {
        self.group == "SimpleTags"
            && self.fields.get("ObjectType").and_then(Value::as_str) == Some("HmiSimpleTag")
            && BINDINGS
                .iter()
                .all(|key| self.fields.get(*key).is_none_or(|value| value == ""))
    }

    pub fn same(left: Option<&Self>, right: Option<&Self>) -> bool {
        let (Some(a), Some(b)) = (left, right) else {
            return left.is_none() && right.is_none();
        };
        if a.name != b.name || a.group != b.group {
            return false;
        }
        let matches = |a: &Self, b: &Self| {
            a.fields.iter().all(|(key, value)| {
                BINDINGS.contains(&key.as_str())
                    || (b.fields.get(key) == Some(value)
                        && a.annotations.get(key) == b.annotations.get(key))
            })
        };
        (a.fields == b.fields && a.annotations == b.annotations)
            || (a.internal() && b.internal() && matches(a, b) && matches(b, a))
    }

    fn actual_key<'a>(&self, field: &'a str) -> &'a str {
        if self.fields.contains_key(field) {
            return field;
        }
        match field {
            "InitialValue" => "StartValue",
            "StartValue" => "InitialValue",
            _ => field,
        }
    }

    pub(super) fn actual(&self, field: &str) -> Option<&Value> {
        self.fields.get(self.actual_key(field))
    }

    pub(super) fn same_annotation(&self, field: &str, read: &Self) -> bool {
        self.annotations.get(field) == read.annotations.get(read.actual_key(field))
    }

    pub fn valid_change(&self, previous: Option<&Self>) -> bool {
        self.internal()
            && !self.name.trim().is_empty()
            && self
                .fields
                .iter()
                .all(|(key, value)| !key.trim().is_empty() && value.is_string())
            && !(self.fields.contains_key("InitialValue") && self.fields.contains_key("StartValue"))
            && previous.is_none_or(|old| {
                old.internal()
                    && old.name == self.name
                    && old.fields.iter().all(|(key, value)| {
                        value == ""
                            || self
                                .actual(key)
                                .and_then(Value::as_str)
                                .is_some_and(|s| !s.is_empty())
                            || self.fields.get(key) == Some(value)
                    })
            })
    }
}
