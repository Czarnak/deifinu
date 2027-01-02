//! SIMATIC SD comparison keeps scalar text and explicit YAML types separate.
//! A tag annotation affects equality but does not change the retained field
//! value used to validate an internal tag or script identity.
use crate::edits;
use anyhow::{Context, Result, bail, ensure};
use serde_json::Value;
use std::collections::BTreeMap;
use tree_sitter::Node;
use yaml_rust2::parser::{Event, Parser};

pub(super) fn annotated(text: &str) -> Result<(Value, Tags)> {
    let value = document(text, None)?;
    let tags = if text.contains('!') {
        // The bounded reader already checked the depth and event count.
        // Walk the same node stream, in source order, only on documents
        // that might contain annotations. The parser resolves !! and %TAG.
        let mut parser = Parser::new_from_str(text.trim_start_matches('\u{feff}'));
        Tags::read(&value, &mut parser)?
    } else {
        Tags::default()
    };
    Ok((value, tags))
}

/// Only annotated keys and values occupy the comparison tree. Using field
/// names keeps mapping equality independent of the order of its entries.
#[derive(Debug, Default, PartialEq, Eq)]
pub(super) struct Tags {
    key: Option<String>,
    value: Option<String>,
    children: BTreeMap<String, Self>,
}

impl Tags {
    pub(super) fn take(&mut self, key: &str) -> Self {
        self.children.remove(key).unwrap_or_default()
    }

    pub(super) fn get(&self, key: &str) -> Option<&Self> {
        self.children.get(key)
    }

    fn read(value: &Value, parser: &mut Parser<std::str::Chars<'_>>) -> Result<Self> {
        let mut tags = Self {
            value: next_tag(parser)?,
            ..Self::default()
        };
        match value {
            Value::Object(fields) => {
                for (name, field) in fields {
                    let key = next_tag(parser)?;
                    let mut child = Self::read(field, parser)?;
                    child.key = key;
                    if child != Self::default() {
                        tags.children.insert(name.clone(), child);
                    }
                }
            }
            Value::Array(items) => {
                for (index, item) in items.iter().enumerate() {
                    let child = Self::read(item, parser)?;
                    if child != Self::default() {
                        tags.children.insert(index.to_string(), child);
                    }
                }
            }
            _ => {}
        }
        Ok(tags)
    }
}

fn next_tag(parser: &mut Parser<std::str::Chars<'_>>) -> Result<Option<String>> {
    loop {
        match parser.next_token().context("Invalid YAML annotation.")?.0 {
            Event::Scalar(_, _, _, tag)
            | Event::MappingStart(_, tag)
            | Event::SequenceStart(_, tag) => {
                return Ok(tag.map(|tag| tag.handle + &tag.suffix));
            }
            Event::StreamEnd => bail!("Missing YAML node."),
            _ => {}
        }
    }
}

// YamlDotNet reads the colon in "{Connection:}" as part of the plain
// key, unlike "{Connection: }" or "{Connection:, DataType: DInt}".
// Apply this distinction to both change detection and the reviewed stamp.
pub(super) fn document(text: &str, tree: Option<&tree_sitter::Tree>) -> Result<Value> {
    let mut value = edits::yaml_failsafe(text)?;
    if text.contains(":}") {
        let parsed;
        let tree = match tree {
            Some(tree) => tree,
            None => {
                parsed = edits::syntax(text, tree_sitter_yaml::LANGUAGE.into())?;
                &parsed
            }
        };
        restore_keys(text, tree.root_node(), &mut value)?;
    }
    Ok(value)
}

fn restore_keys(text: &str, node: Node<'_>, value: &mut Value) -> Result<()> {
    if !(value.is_object() || value.is_array()) || !text[node.byte_range()].contains(":}") {
        return Ok(());
    }
    // Reading omitted tags must not impose the emitter's restrictions on
    // anchors. The bounded SD parser has already rejected aliases.
    let mut node = node;
    while matches!(
        node.kind(),
        "stream" | "document" | "block_node" | "flow_node" | "block_sequence_item"
    ) {
        node = edits::yaml_children(node)
            .find(|child| !matches!(child.kind(), "anchor" | "tag"))
            .context("Missing tag collection.")?;
    }
    let children = edits::yaml_children(node).collect::<Vec<_>>();
    if let Some(items) = value.as_array_mut() {
        ensure!(
            items.len() == children.len(),
            "Unsupported tag sequence layout."
        );
        for (item, child) in items.iter_mut().zip(children) {
            restore_keys(text, child, item)?;
        }
    } else if let Some(fields) = value.as_object_mut() {
        ensure!(
            fields.len() == children.len(),
            "Unsupported tag mapping layout."
        );
        let mut trailing = None;
        for ((key, field), pair) in fields.iter_mut().zip(children) {
            if node.kind() == "flow_mapping"
                && field == ""
                && text[pair.start_byte()..]
                    .strip_prefix(key.as_str())
                    .is_some_and(|tail| tail.starts_with(":}"))
            {
                trailing = Some(key.clone());
            } else if let Some(child) = pair.child_by_field_name("value") {
                restore_keys(text, child, field)?;
            }
        }
        // Only the final field can immediately precede the closing brace.
        if let Some(key) = trailing {
            let empty = fields.shift_remove(&key).context("Missing tag field.")?;
            ensure!(
                fields.insert(format!("{key}:"), empty).is_none(),
                "Duplicate tag field."
            );
        }
    }
    Ok(())
}
