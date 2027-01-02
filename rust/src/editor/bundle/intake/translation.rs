//! Verify the exact retained source independently of the geometry plan. Undo
//! only accepted coordinate tokens, then compare every byte of the document.
use crate::edits;
use anyhow::{Context, Result, ensure};
use serde_json::Value;
use std::{collections::BTreeMap, ops::Range};
use tree_sitter::Node;

#[cfg(test)]
mod tests;

#[derive(Clone, Copy)]
struct Located<'a> {
    value: &'a Value,
    node: Node<'a>,
}

impl<'a> Located<'a> {
    // Both readers preserve mapping order. Use the SD reader's decoded keys
    // for identity and the retained YAML reader's byte ranges for comparison.
    fn fields(self) -> Result<BTreeMap<&'a str, Self>> {
        let Some(map) = self.value.as_object() else {
            return Ok(BTreeMap::new());
        };
        let mapping = edits::yaml_inner(self.node)?;
        let pairs = edits::yaml_children(mapping).collect::<Vec<_>>();
        ensure!(
            matches!(mapping.kind(), "block_mapping" | "flow_mapping") && pairs.len() == map.len(),
            "Unsupported mapping layout."
        );
        Ok(map
            .iter()
            .zip(pairs)
            .filter_map(|((key, value), pair)| {
                let node = pair.child_by_field_name("value")?;
                Some((key.as_str(), Self { value, node }))
            })
            .collect())
    }

    fn child(self, key: &str) -> Result<Self> {
        self.fields()?
            .remove(key)
            .context("Missing screen mapping.")
    }
}

struct Coordinate {
    span: Range<usize>,
    number: Option<f64>,
}

// A missing value is an allowed but unassigned axis. An absent key is an
// axis that the original object never authorized, even if inserting it
// would switch an ellipse from box coordinates to centered geometry.
type Layer = BTreeMap<(String, &'static str), Option<Coordinate>>;

fn positions(text: &str, screen: &str) -> Result<BTreeMap<String, Layer>> {
    let value = edits::read_source(text)?;
    let syntax = edits::syntax(text, tree_sitter_yaml::LANGUAGE.into())?;
    let root = Located {
        value: &value,
        node: syntax.root_node(),
    };
    let screens = root.child("Screens")?;
    let view = screens.child(screen)?;
    ensure!(
        screens.value.as_object().is_some_and(|map| map.len() == 1) && view.value.is_object(),
        "Expected one named screen."
    );
    let mut result = BTreeMap::new();
    for (layer_name, layer) in view.child("Layers")?.fields()? {
        let Some(items) = layer.fields()?.remove("Items") else {
            continue;
        };
        let mut positions = Layer::new();
        for (item_name, item) in items.fields()? {
            if !item.value.is_object() {
                continue;
            }
            let fields = item.fields()?;
            let axes = if edits::centered(item.value) {
                ["CenterX", "CenterY"]
            } else {
                ["Left", "Top"]
            };
            for axis in axes {
                let coordinate = if let Some(field) = fields.get(axis) {
                    let number = field
                        .value
                        .as_str()
                        .and_then(|s| s.trim().parse::<f64>().ok())
                        .filter(|value| value.is_finite());
                    let span = edits::yaml_inner(field.node)?.byte_range();
                    Some(Coordinate { span, number })
                } else {
                    None
                };
                positions.insert((item_name.to_owned(), axis), coordinate);
            }
        }
        result.insert(layer_name.to_owned(), positions);
    }
    Ok(result)
}

fn direct_export(text: &str) -> bool {
    text.split(['\r', '\n'])
        .map(str::trim)
        .take_while(|line| line.is_empty() || line.starts_with('#'))
        .any(|line| line == "#DirectExport")
}

// Missing coordinates may be prepended in flow notation or appended as
// complete block lines. Never consume a neighboring comment or token.
fn insertion(text: &str, axis: &str, span: Range<usize>) -> Option<Range<usize>> {
    let prefix = format!("{axis}: ");
    let preceding = text[..span.start].strip_suffix(&prefix)?;
    let tail = &text[span.end..];
    if tail.starts_with(", ") {
        return Some(preceding.len()..span.end + 2);
    }
    let line = preceding.rfind('\n').map_or(0, |i| i + 1);
    let newline = if tail.starts_with("\r\n") {
        "\r\n"
    } else {
        "\n"
    };
    (preceding[line..].trim_matches(' ').is_empty() && tail.starts_with(newline))
        .then_some(line..span.end + newline.len())
}

fn restorations<'a>(
    before: &'a str,
    after: &str,
    original: &Layer,
    updated: Layer,
    edits: &mut Vec<(Range<usize>, &'a str)>,
) {
    for (key, coordinate) in updated {
        let (Some(coordinate), Some(previous)) = (coordinate, original.get(&key)) else {
            continue;
        };
        let span = coordinate.span;
        let token = &after[span.clone()];
        let literal = token
            .strip_prefix('\'')
            .and_then(|s| s.strip_suffix('\''))
            .or_else(|| token.strip_prefix('"').and_then(|s| s.strip_suffix('"')))
            .unwrap_or(token);
        let Ok(number) = literal.parse::<i32>() else {
            continue;
        };
        if number.to_string() != literal {
            continue;
        }
        if let Some(old) = previous {
            if old.number.is_some_and(|prior| prior != f64::from(number)) {
                edits.push((span, &before[old.span.clone()]));
            }
        } else if number != 0
            && let Some(range) = insertion(after, key.1, span)
        {
            edits.push((range, ""));
        }
    }
}

pub(super) fn validate(path: &str, screen: &str, before: &str, after: &str) -> Result<()> {
    let invalid = || format!("The adjusted screen '{path}' is invalid.");
    ensure!(direct_export(before) == direct_export(after), invalid());
    let original = positions(before, screen).with_context(invalid)?;
    let updated = positions(after, screen).with_context(invalid)?;
    let mut edits = Vec::new();
    for (name, layer) in updated {
        if let Some(previous) = original.get(&name) {
            restorations(before, after, previous, layer, &mut edits);
        }
    }
    edits.sort_unstable_by_key(|(span, _)| span.start);
    let mut restored = String::with_capacity(after.len());
    let mut cursor = 0;
    for (span, previous) in &edits {
        ensure!(span.start >= cursor, "Position changes overlap.");
        restored.push_str(&after[cursor..span.start]);
        restored.push_str(previous);
        cursor = span.end;
    }
    restored.push_str(&after[cursor..]);
    // An insertion at EOF also had to terminate the previous line.
    if !before.ends_with('\n')
        && edits
            .last()
            .is_some_and(|(span, old)| span.end == after.len() && old.is_empty())
    {
        let newline = if before.contains("\r\n") {
            "\r\n"
        } else {
            "\n"
        };
        if restored.ends_with(newline) {
            restored.truncate(restored.len() - newline.len());
        }
    }
    ensure!(
        !edits.is_empty() && restored == before,
        "Only object positions may change during intake of '{path}'."
    );
    Ok(())
}
