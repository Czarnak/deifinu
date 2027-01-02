//! Preserve the export rather than serializing the entire YAML document.
//! The bounded SIMATIC reader supplies ordered values. Tree-sitter supplies
//! byte ranges for the original tokens, including CRLF and non-ASCII input.
use anyhow::{Context, Result, ensure};
use serde_json::{Map, Value};
use std::{collections::BTreeSet, ops::Range};
use tree_sitter::Node;
use yaml_rust2::scanner::TScalarStyle;

const MAX_BYTES: usize = 32 * 1024 * 1024;

pub(crate) fn failsafe(source: &str) -> Result<Value> {
    ensure!(
        source.len() <= MAX_BYTES,
        "SIMATIC SD source exceeds 32 MiB"
    );
    crate::projection::parse_with(source, &mut 2_000_000, |_, text, _| Value::String(text))
}

pub(super) fn parse(source: &str) -> Result<Value> {
    ensure!(
        source.len() <= MAX_BYTES,
        "SIMATIC SD source exceeds 32 MiB"
    );
    crate::projection::parse_with(source, &mut 2_000_000, |_, text, style| {
        if style != TScalarStyle::Plain {
            return Value::String(text);
        }
        match text.as_str() {
            "" | "~" | "null" | "NULL" | "Null" => Value::Null,
            "true" | "True" | "TRUE" => Value::Bool(true),
            "false" | "False" | "FALSE" => Value::Bool(false),
            _ => {
                if let Ok(n) = text.parse::<i64>() {
                    return n.into();
                }
                if let Ok(n) = text.parse::<u64>() {
                    return n.into();
                }
                if let Ok(n) = text.parse::<f64>()
                    && n.is_finite()
                {
                    return n.into();
                }
                Value::String(text)
            }
        }
    })
}

fn plain(text: &str, flow: bool, raw: bool) -> bool {
    if text.is_empty()
        || text.trim() != text
        || text
            .chars()
            .any(|c| c.is_control() && !(raw && c == '\t') || matches!(c, '\u{2028}' | '\u{2029}'))
        || text.starts_with([
            '!', '&', '*', '{', '[', '}', ']', ',', '#', '|', '>', '@', '%', '`', '"', '\'',
        ])
        || ["- ", "? ", ": ", "---", "..."]
            .iter()
            .any(|p| text.starts_with(p))
        || text.contains(" #")
        || text.contains("\t#")
        || text.contains(":\t")
        || text.contains(": ")
        || text.ends_with(':')
        || matches!(text, "-" | "?")
        || flow && text.contains(['[', ']', '{', '}', ','])
    {
        return false;
    }
    raw || !(matches!(
        text,
        "~" | "null" | "Null" | "NULL" | "True" | "False" | "true" | "false" | "TRUE" | "FALSE"
    ) || text.parse::<f64>().is_ok()
        || text.starts_with("0x")
        || text.starts_with("0o"))
}

fn quote(s: &str) -> String {
    let source = serde_json::to_string(s).unwrap();
    let mut out = String::new();
    for c in source.chars() {
        if c.is_control() || matches!(c, '\u{2028}' | '\u{2029}') {
            use std::fmt::Write;
            write!(out, "\\u{:04x}", c as u32).unwrap();
        } else {
            out.push(c);
        }
    }
    out
}

/// JavaScript uses exponential notation outside [1e-6, 1e21) and treats -0 as 0.
pub(super) fn js_number(value: f64) -> String {
    if value == 0. {
        "0".into()
    } else if value.abs() >= 1e21 {
        format!("{value:e}").replace('e', "e+")
    } else if value.abs() < 1e-6 {
        format!("{value:e}")
    } else {
        value.to_string()
    }
}

fn scalar_text(value: &Value, old: &str, raw: bool) -> String {
    let word = match value {
        Value::String(s) => s.clone(),
        Value::Bool(b) => {
            let previous = old.trim_matches(['\'', '"']);
            if matches!(previous, "TRUE" | "FALSE") {
                b.to_string().to_uppercase()
            } else if old.is_empty()
                || matches!(previous, "True" | "False")
                || old.starts_with(['\'', '"']) && !matches!(previous, "true" | "false")
            {
                if *b { "True".into() } else { "False".into() }
            } else {
                b.to_string()
            }
        }
        Value::Number(n) if n.is_f64() => js_number(n.as_f64().unwrap()),
        _ => value.to_string(),
    };
    if old.starts_with('\'')
        && !word
            .chars()
            .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
    {
        return format!("'{}'", word.replace('\'', "''"));
    }
    if old.starts_with(['"', '|', '>', '\''])
        || value.is_string() && !plain(&word, !old.is_empty(), raw)
    {
        return quote(&word);
    }
    word
}

fn block(value: &Value, column: usize, out: &mut String, raw: bool) {
    let indent = " ".repeat(column);
    let mut field = |key: Option<&String>, v: &Value| {
        out.push_str(&indent);
        if let Some(key) = key {
            if plain(key, false, false) {
                out.push_str(key)
            } else {
                out.push_str(&quote(key))
            }
            out.push(':');
        } else {
            out.push('-');
        }
        if v.as_object().is_some_and(|m| !m.is_empty())
            || v.as_array().is_some_and(|a| !a.is_empty())
        {
            out.push('\n');
            let step = if key.is_some() && v.is_array() { 0 } else { 2 };
            block(v, column + step, out, raw);
        } else {
            out.push(' ');
            out.push_str(&scalar_text(v, "", raw));
            out.push('\n');
        }
    };
    match value {
        Value::Object(m) if !m.is_empty() => {
            for (k, v) in m {
                field(Some(k), v)
            }
        }
        Value::Array(a) if !a.is_empty() => {
            for v in a {
                field(None, v)
            }
        }
        _ => {
            out.push_str(&indent);
            out.push_str(&scalar_text(value, "", raw));
            out.push('\n');
        }
    }
}

pub(super) fn dump(value: &Value) -> String {
    let mut out = String::new();
    block(value, 0, &mut out, false);
    out
}

// Object equality in serde_json ignores insertion order. Layer and item
// ordering is meaningful in an HMI, including an otherwise unchanged map.
pub(super) fn same(a: &Value, b: &Value, coerce: bool) -> bool {
    match (a, b) {
        (Value::Object(a), Value::Object(b))
            if coerce && a.get("ObjectType").is_some_and(Value::is_string) =>
        {
            // Inline objects put new coordinates first. Child collections
            // (Items, Layers, etc.) still require exact ordering.
            a.len() == b.len()
                && a.iter()
                    .all(|(key, value)| b.get(key).is_some_and(|other| same(value, other, true)))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .zip(b)
                    .all(|((ak, av), (bk, bv))| ak == bk && same(av, bv, coerce))
        }
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same(a, b, coerce))
        }
        (Value::String(s), Value::Bool(b)) if coerce => s.eq_ignore_ascii_case(&b.to_string()),
        (Value::String(s), Value::Number(n)) if coerce => s.parse::<f64>().ok() == n.as_f64(),
        (Value::Number(a), Value::Number(b)) if coerce => {
            a == b || (a.is_f64() || b.is_f64()) && a.as_f64() == b.as_f64()
        }
        _ => a == b,
    }
}

type Patch = (Range<usize>, String);
type Originals<'a> = std::collections::HashMap<&'a str, Option<(Node<'a>, &'a Value)>>;
struct Layout<'a> {
    items: Originals<'a>,
    inline_entries: &'a BTreeSet<String>,
    source: &'a str,
    nl: &'static str,
    raw: bool,
    typed: bool,
}

pub(crate) fn children(node: Node<'_>) -> impl Iterator<Item = Node<'_>> {
    let mut cursor = node.walk();
    node.named_children(&mut cursor)
        .filter(|n| n.kind() != "comment")
        .collect::<Vec<_>>()
        .into_iter()
}

pub(crate) fn inner(mut node: Node<'_>) -> Result<Node<'_>> {
    while matches!(
        node.kind(),
        "stream" | "document" | "block_node" | "flow_node" | "block_sequence_item"
    ) {
        let mut it = children(node);
        let child = it.next().context("Expected a YAML value")?;
        ensure!(
            it.next().is_none() && !matches!(child.kind(), "tag" | "anchor" | "alias"),
            "Cannot change a tagged, anchored or aliased value"
        );
        node = child;
    }
    Ok(node)
}

// A block collection can span comments and blank lines outside the
// collection. Limit edits to the final meaningful descendant.
fn end(mut node: Node<'_>) -> usize {
    while matches!(
        node.kind(),
        "block_node"
            | "block_mapping"
            | "block_sequence"
            | "block_mapping_pair"
            | "block_sequence_item"
    ) {
        let Some(last) = children(node).last() else {
            break;
        };
        node = last;
    }
    node.end_byte()
}

impl<'a> Layout<'a> {
    fn new(source: &'a str, inline_entries: &'a BTreeSet<String>) -> Self {
        Self {
            items: Default::default(),
            inline_entries,
            source,
            raw: false,
            typed: false,
            nl: if source.contains("\r\n") {
                "\r\n"
            } else {
                "\n"
            },
        }
    }

    // Keep an item's original spelling and comments when it changes parents.
    // Ambiguous names cannot be used as source locations.
    fn index_items(&mut self, node: Node<'a>, value: &'a Value, items: bool) -> Result<()> {
        let Some(map) = value.as_object() else {
            return Ok(());
        };
        let node = inner(node)?;
        for ((key, child), pair) in map.iter().zip(children(node)) {
            if !child.is_object() {
                continue;
            }
            if items && pair.kind() == "block_mapping_pair" {
                self.items
                    .entry(key)
                    .and_modify(|previous| *previous = None)
                    .or_insert(Some((pair, child)));
            }
            if let Some(n) = pair.child_by_field_name("value") {
                self.index_items(n, child, key == "Items")?;
            }
        }
        Ok(())
    }

    fn with_comments(&self, node: Node<'_>) -> usize {
        let mut start = node.start_byte();
        let indent = node.start_position().column;
        if indent == 0 || !matches!(node.kind(), "block_mapping_pair" | "block_mapping") {
            return start;
        }
        let prefix = format!("{}#", " ".repeat(indent));
        while self.line_start(start) > 0 {
            let top = self.line_start(start);
            let line = self.line_start(top - 1);
            if !self.source[line..top].starts_with(&prefix) {
                break;
            }
            start = line + indent;
        }
        start
    }

    fn added(&self, key: &str, next: &Value, indent: usize) -> Result<String> {
        let pad = " ".repeat(indent);
        if let Some(Some((pair, previous))) = self.items.get(key)
            && next["ObjectType"].is_string()
            && previous["ObjectType"] == next["ObjectType"]
        {
            let child = pair
                .child_by_field_name("value")
                .context("Missing mapping value")?;
            let old_indent = pair.start_position().column;
            let range = self.with_comments(*pair) - old_indent..self.line_end(end(*pair));
            let patched = self.patch(range, vec![self.value(child, previous, next)?])?;
            let original = " ".repeat(old_indent);
            let mut out = String::new();
            for line in patched.lines() {
                if !line.trim().is_empty() {
                    out.push_str(&pad);
                    out.push_str(
                        line.strip_prefix(&original)
                            .context("Unsupported item indentation")?,
                    );
                }
                out.push_str(self.nl);
            }
            return Ok(out);
        }
        let mut out = String::new();
        let key = if plain(key, false, false) {
            key.to_owned()
        } else {
            quote(key)
        };
        if let Some(map) = next.as_object().filter(|m| !m.is_empty()) {
            out.push_str(&format!("{pad}{key}:{}", self.nl));
            for (child, v) in map {
                if matches!(child.as_str(), "Text" | "FontDescription")
                    && self.inline_entries.contains(&key)
                    && let Some(values) = v.as_array()
                    && values.iter().all(Value::is_string)
                {
                    let cells = values
                        .iter()
                        .map(|s| quote(s.as_str().unwrap()))
                        .collect::<Vec<_>>()
                        .join(", ");
                    out.push_str(&format!("{pad}  {child}: [{cells}]{}", self.nl));
                } else {
                    out.push_str(&self.added(child, v, indent + 2)?);
                }
            }
        } else {
            let mut entry = String::new();
            if next.as_array().is_some_and(|v| !v.is_empty()) {
                block(next, indent, &mut entry, self.raw);
                out.push_str(&format!(
                    "{pad}{key}:{}{}",
                    self.nl,
                    entry.replace('\n', self.nl)
                ));
            } else {
                // Generated YAML uses native booleans. Existing scalars keep their spelling.
                let value = if next.is_boolean()
                    && (self.typed || matches!(key.as_str(), "Enable" | "IsSelected" | "Visible"))
                {
                    next.to_string()
                } else {
                    scalar_text(next, "", self.raw)
                };
                out.push_str(&format!("{pad}{key}: {value}{}", self.nl));
            }
        }
        Ok(out)
    }

    fn line_start(&self, offset: usize) -> usize {
        self.source[..offset].rfind('\n').map_or(0, |i| i + 1)
    }
    fn line_end(&self, offset: usize) -> usize {
        let rest = &self.source[offset..];
        offset + rest.find(['\n', '\r']).unwrap_or(rest.len())
    }
    fn patch(&self, span: Range<usize>, mut patches: Vec<Patch>) -> Result<String> {
        patches.sort_by_key(|(r, _)| (r.start, r.end));
        let mut pos = span.start;
        let mut output = String::new();
        for (r, value) in patches {
            ensure!(
                r.start >= pos && r.end <= span.end && r.start <= r.end,
                "Overlapping YAML edits"
            );
            output.push_str(&self.source[pos..r.start]);
            output.push_str(&value);
            ensure!(output.len() <= MAX_BYTES, "Edited YAML exceeds 32 MiB");
            pos = r.end;
        }
        output.push_str(&self.source[pos..span.end]);
        Ok(output)
    }
    fn value(&self, node: Node<'_>, before: &Value, after: &Value) -> Result<Patch> {
        let node = inner(node)?;
        let stop = if node.kind() == "block_mapping" {
            self.line_end(end(node))
        } else {
            end(node)
        };
        // Change an empty inline mapping into an indented block when the
        // first child is added. Reverse that edit when deleting the last child.
        if let (Value::Object(a), Value::Object(b)) = (before, after)
            && a.is_empty() != b.is_empty()
            && let Some(pair) = node.parent().and_then(|p| p.parent())
            && pair.kind() == "block_mapping_pair"
            && let Some(key) = pair.child_by_field_name("key")
        {
            let from = key.end_byte()
                + self.source[key.end_byte()..node.start_byte()]
                    .find(':')
                    .context("Missing mapping separator")?
                + 1;
            let to = self.line_end(stop);
            if b.is_empty() {
                return Ok((from..to, " {}".to_owned()));
            }
            let mut out = String::new();
            block(after, key.start_position().column + 2, &mut out, self.raw);
            let comment = &self.source[stop..to];
            let fields = out.trim_end_matches('\n').replace('\n', self.nl);
            return Ok((from..to, format!("{comment}{}{fields}", self.nl)));
        }
        let start = if before
            .as_object()
            .zip(after.as_object())
            .is_some_and(|(a, b)| !a.keys().eq(b.keys().take(a.len())))
        {
            self.with_comments(node)
        } else {
            node.start_byte()
        };
        let range = start..stop;
        let old = &self.source[range.clone()];
        let result = match (before, after) {
            (Value::Object(a), Value::Object(b)) => self.mapping(node, a, b)?,
            (Value::Array(a), Value::Array(b)) => self.sequence(node, a, b)?,
            (_, Value::Array(_) | Value::Object(_)) => after.to_string(),
            _ => {
                let mut value = scalar_text(after, old, self.raw);
                if node.kind() == "block_scalar" {
                    let head = old.lines().next().unwrap_or("");
                    if let Some((_, comment)) = head.split_once('#') {
                        value.push_str(" #");
                        value.push_str(comment);
                    }
                }
                value
            }
        };
        Ok((range, result))
    }

    fn sequence(&self, node: Node<'_>, a: &[Value], b: &[Value]) -> Result<String> {
        let entries: Vec<_> = children(node).collect();
        ensure!(a.len() == entries.len(), "Unsupported sequence layout");
        if a.len() == b.len() {
            let mut patches = vec![];
            for ((before, after), node) in a.iter().zip(b).zip(entries) {
                if !same(before, after, false) {
                    patches.push(self.value(node, before, after)?);
                }
            }
            return self.patch(node.start_byte()..end(node), patches);
        }
        let flow = node.kind() == "flow_sequence";
        if b.is_empty() {
            return Ok("[]".into());
        }
        let mut originals =
            std::collections::HashMap::<String, std::collections::VecDeque<_>>::new();
        for (old, entry) in a.iter().zip(entries) {
            let last = end(entry);
            let stop = if flow {
                last
            } else {
                self.line_end(last).min(end(node))
            };
            originals
                .entry(old.to_string())
                .or_default()
                .push_back(&self.source[entry.start_byte()..stop]);
        }
        let items: Vec<_> = b
            .iter()
            .map(|new| {
                if let Some(raw) = originals
                    .get_mut(&new.to_string())
                    .and_then(|q| q.pop_front())
                {
                    return raw.to_owned();
                }
                if flow {
                    new.to_string()
                } else {
                    format!("- {}", scalar_text(new, "", false))
                }
            })
            .collect();
        if flow {
            Ok(format!("[ {} ]", items.join(", ")))
        } else {
            Ok(items.join(&format!(
                "{}{}",
                self.nl,
                " ".repeat(node.start_position().column)
            )))
        }
    }
    fn mapping(
        &self,
        node: Node<'_>,
        a: &Map<String, Value>,
        b: &Map<String, Value>,
    ) -> Result<String> {
        let pairs: Vec<_> = children(node).collect();
        ensure!(a.len() == pairs.len(), "Unsupported mapping layout");
        let flow = node.kind() == "flow_mapping";
        let append = a.keys().eq(b.keys().take(a.len()));
        let start = if append {
            node.start_byte()
        } else {
            self.with_comments(node)
        };
        let span = start..if flow {
            end(node)
        } else {
            self.line_end(end(node))
        };
        let mut changes = Vec::new();
        // Scalar changes and appends do not require reformatting the parent.
        let rename = flow
            && a.len() == b.len()
            && a.keys()
                .zip(b.keys())
                .all(|(old, new)| old == new || (!a.contains_key(new) && !b.contains_key(old)));
        if append || rename {
            for (((old, previous), key), pair) in a.iter().zip(b.keys()).zip(&pairs) {
                if old != key {
                    let range = pair
                        .child_by_field_name("key")
                        .context("Missing mapping key")?
                        .byte_range();
                    let replacement = scalar_text(
                        &Value::String(key.clone()),
                        &self.source[range.clone()],
                        false,
                    );
                    changes.push((range, replacement));
                }
                if !same(previous, &b[key], false) {
                    let child = pair
                        .child_by_field_name("value")
                        .context("Missing mapping value")?;
                    changes.push(self.value(child, previous, &b[key])?);
                }
            }
            if b.len() > a.len() {
                let added: Map<_, _> = b
                    .iter()
                    .skip(a.len())
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect();
                if flow {
                    // On an inline item, insert new coordinates before the first
                    // key. Existing trailing commas and comments stay in place.
                    if !self.typed
                        && let Some(first) = pairs.first()
                        && a.get("ObjectType").is_some_and(Value::is_string)
                        && added
                            .keys()
                            .all(|k| super::geometry::is_geometry(k) || k == "BackColor")
                    {
                        let fields = added
                            .iter()
                            .map(|(k, v)| format!("{k}: {v}, "))
                            .collect::<String>();
                        let at = first.start_byte();
                        changes.push((at..at, fields));
                        return self.patch(span, changes);
                    }
                    let right = node.end_byte() - 1;
                    let field = added
                        .iter()
                        .map(|(k, v)| format!("{}: {v}", quote(k)))
                        .collect::<Vec<_>>()
                        .join(", ");
                    let last = pairs.last().map_or(node.start_byte() + 1, |p| p.end_byte());
                    let tail = &self.source[last..right];
                    let comma = tail
                        .lines()
                        .any(|line| line.split('#').next().unwrap_or("").contains(','));
                    if !pairs.is_empty() && !comma {
                        changes.push((last..last, ",".into()));
                    }
                    if tail.contains('\n') {
                        let close = " ".repeat(right - self.line_start(right));
                        changes.push((right..right, format!("  {field}{}{close}", self.nl)));
                    } else {
                        let prefix = if !pairs.is_empty() && !tail.ends_with(char::is_whitespace) {
                            " "
                        } else {
                            ""
                        };
                        changes.push((right..right, format!("{prefix}{field}")));
                    }
                } else {
                    // Append after the original last field's inline comment.
                    let line_end = self.line_end(span.end);
                    // Intake verifies complete inserted lines. At EOF there is
                    // no original terminator to reuse after the last field.
                    let terminate = line_end == self.source.len()
                        && (self.typed
                            || (a.get("ObjectType").is_some_and(Value::is_string)
                                && added.keys().all(|key| {
                                    matches!(key.as_str(), "Left" | "Top" | "CenterX" | "CenterY")
                                })));
                    let indent = node.start_position().column;
                    let mut extra = String::new();
                    for (key, next) in added {
                        extra.push_str(&self.added(&key, &next, indent)?);
                    }
                    let extra = if terminate {
                        &extra
                    } else {
                        extra.trim_end_matches(self.nl)
                    };
                    changes.push((line_end..line_end, format!("{}{extra}", self.nl)));
                    return self.patch(span.start..line_end, changes);
                }
            }
            return self.patch(span, changes);
        }
        if b.is_empty() {
            return Ok("{}".into());
        }
        // Retain original fields even when reordered. A rename in the same
        // position changes just its key and any modified descendants.
        let order: Vec<_> = a.iter().collect();
        let original: std::collections::HashMap<_, _> =
            a.keys().enumerate().map(|(i, k)| (k, i)).collect();
        let sep = if flow {
            ", ".to_owned()
        } else {
            format!("{}{}", self.nl, " ".repeat(node.start_position().column))
        };
        let mut fragments = Vec::new();
        for (i, (key, next)) in b.iter().enumerate() {
            let from = original.get(key).copied().or_else(|| {
                if a.len() == b.len() && !b.contains_key(order.get(i)?.0) {
                    Some(i)
                } else {
                    None
                }
            });
            if let Some(index) = from {
                let pair = pairs[index];
                let (old, previous) = order[index];
                let mut patches = vec![];
                if old != key {
                    let key_node = pair.child_by_field_name("key").context("Missing key")?;
                    let key_range = key_node.byte_range();
                    let replacement = scalar_text(
                        &Value::String(key.to_owned()),
                        &self.source[key_range.clone()],
                        false,
                    );
                    patches.push((key_range, replacement));
                }
                if !same(previous, next, false) {
                    let child = pair
                        .child_by_field_name("value")
                        .context("Missing mapping value")?;
                    patches.push(self.value(child, previous, next)?);
                }
                let start = self.with_comments(pair);
                let stop = if flow {
                    end(pair)
                } else {
                    self.line_end(end(pair))
                };
                fragments.push(self.patch(start..stop, patches)?);
            } else if flow {
                fragments.push(format!("{}: {next}", quote(key)));
            } else {
                let indent = node.start_position().column;
                let out = self.added(key, next, indent)?;
                fragments.push(out[indent..].trim_end_matches(self.nl).to_owned());
            }
        }
        let joined = fragments.join(&sep);
        Ok(if flow {
            format!("{{{joined}}}")
        } else {
            joined
        })
    }
}

/// Resolve the exact source pair using the decoded mapping's preserved order.
pub(super) fn source_pair<'a>(
    mut node: Node<'a>,
    document: &Value,
    path: &[&str],
) -> Result<Node<'a>> {
    let mut pair = node;
    let mut value = document;
    for &key in path {
        let parent = value.as_object().context("Expected a mapping")?;
        let (entry, (_, next)) = children(inner(node)?)
            .zip(parent)
            .find(|(_, (name, _))| *name == key)
            .context("Missing mapping entry")?;
        pair = entry;
        node = pair
            .child_by_field_name("value")
            .context("Missing mapping value")?;
        value = next;
    }
    Ok(pair)
}

/// Check retained syntax on the selected item, including scalars the copy
/// won't otherwise patch. Decoded values no longer carry tags or anchors.
pub(super) fn clipboard_pair<'a>(
    node: Node<'a>,
    document: &Value,
    screen: &str,
    layer: &str,
    item: &str,
) -> Result<Node<'a>> {
    fn decorated(node: Node<'_>) -> bool {
        if matches!(node.kind(), "anchor" | "tag") {
            return true;
        }
        let mut cursor = node.walk();
        node.named_children(&mut cursor).any(decorated)
    }

    let pair = source_pair(
        node,
        document,
        &["Screens", screen, "Layers", layer, "Items", item],
    )?;
    if decorated(pair) {
        return Err(super::issue(
            "unsupported_yaml_layout",
            "Clipboard items cannot use YAML anchors or tags.",
            None,
        ));
    }
    Ok(pair)
}

pub(super) fn item_span(
    source: &str,
    document: &Value,
    screen: &str,
    layer: &str,
    item: &str,
) -> Result<Range<usize>> {
    let tree = super::syntax(source, tree_sitter_yaml::LANGUAGE.into())?;
    let pair = clipboard_pair(tree.root_node(), document, screen, layer, item)?;
    let entries = BTreeSet::new();
    let layout = Layout::new(source, &entries);
    let line = layout.line_start(pair.start_byte());
    if pair.kind() != "block_mapping_pair"
        || !source[line..pair.start_byte()].bytes().all(|b| b == b' ')
    {
        return Err(super::issue(
            "unsupported_yaml_layout",
            "Structural edits require block YAML mappings.",
            None,
        ));
    }
    let start = layout.line_start(layout.with_comments(pair));
    let stop = layout.line_end(end(pair));
    let terminator = &source[stop..];
    let newline_len = if terminator.starts_with("\r\n") {
        2
    } else {
        usize::from(terminator.starts_with('\n'))
    };
    Ok(start..stop + newline_len)
}

fn update_with(
    source: &str,
    before: &Value,
    after: &Value,
    raw: bool,
    typed: bool,
    inline_entries: &BTreeSet<String>,
) -> Result<String> {
    if same(before, after, false) {
        return Ok(source.to_owned());
    }
    let tree = super::syntax(source, tree_sitter_yaml::LANGUAGE.into())?;
    let mut layout = Layout::new(source, inline_entries);
    layout.raw = raw;
    layout.typed = typed;
    if before["Screens"].is_object() {
        layout.index_items(tree.root_node(), before, false)?;
    }
    let patch = layout.value(tree.root_node(), before, after)?;
    let result = layout.patch(0..source.len(), vec![patch])?;
    // Never publish a malformed document or a patch that changed another
    // field. Existing quoted coordinates retain their string representation.
    let actual = if raw {
        failsafe(&result)?
    } else {
        parse(&result)?
    };
    ensure!(
        same(&actual, after, true),
        "The edited YAML did not round-trip"
    );
    Ok(result)
}

pub(super) fn update(source: &str, before: &Value, after: &Value) -> Result<String> {
    update_with(source, before, after, false, false, &BTreeSet::new())
}

pub(super) fn update_typed(source: &str, before: &Value, after: &Value) -> Result<String> {
    update_with(source, before, after, false, true, &BTreeSet::new())
}

/// Fresh translations use block lists. Copies keep the source entry's list style.
pub(super) fn library(
    source: Option<&str>,
    after: &Value,
    inline_entries: &BTreeSet<String>,
) -> Result<String> {
    if let Some(source) = source {
        return update_with(source, &parse(source)?, after, false, false, inline_entries);
    }
    let layout = Layout::new("", inline_entries);
    let mut out = String::from("#Version: 2.0\n#DirectExport\n\n");
    for (key, value) in after.as_object().context("Expected a library mapping")? {
        out.push_str(&layout.added(key, value, 0)?);
    }
    ensure!(
        same(&parse(&out)?, after, true),
        "The generated library did not round-trip"
    );
    Ok(out)
}

pub(super) fn update_failsafe(source: &str, before: &Value, after: &Value) -> Result<String> {
    update_with(source, before, after, true, false, &BTreeSet::new())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn typed_edits_append_flow_keys_and_generate_native_yaml_booleans() -> Result<()> {
        let source =
            "Box: {ObjectType: HmiRectangle, Left: 1}\nLamp:\n  ObjectType: HmiRectangle\n";
        let before = parse(source)?;
        let mut after = before.clone();
        after["Box"]["Width"] = json!(48);
        after["Lamp"]["Visible"] = json!(false);
        let expected = source.replace("Left: 1}", "Left: 1, \"Width\": 48}") + "  Visible: false\n";
        assert_eq!(update_typed(source, &before, &after)?, expected);
        Ok(())
    }

    #[test]
    fn keeps_spelling_and_comments_around_patches() -> Result<()> {
        let source = "#Version: 2.0\r\n# 中文\r\nPanel:\r\n  Width: '40' # pixels\r\n  Visible: TRUE # untouched\r\n  Text: 'Łódź' # caption\r\n";
        let before = parse(source)?;
        let mut after = before.clone();
        after["Panel"]["Width"] = json!(64);
        after["Panel"]["Text"] = json!("it's ready");
        after["Panel"]["Height"] = json!(45);
        let expected = source
            .replace("'40'", "'64'")
            .replace("Łódź", "it''s ready")
            + "  Height: 45\r\n";
        assert_eq!(update(source, &before, &after)?, expected);
        Ok(())
    }

    #[test]
    fn appending_a_position_at_eof_keeps_the_whole_authored_line() -> Result<()> {
        for nl in ["\n", "\r\n"] {
            let source = format!("Panel:{nl}  ObjectType: HmiButton{nl}  Width: 12 # 画面");
            let before = parse(&source)?;
            let mut after = before.clone();
            after["Panel"]["Left"] = json!(100);
            after["Panel"]["Top"] = json!(-4);
            let expected = format!("{source}{nl}  Left: 100{nl}  Top: -4{nl}");
            assert_eq!(update(&source, &before, &after)?, expected);
            assert_eq!(update(&format!("{source}{nl}"), &before, &after)?, expected);
        }
        Ok(())
    }

    #[test]
    fn preserves_flow_tokens_and_handles_dangerous_strings() -> Result<()> {
        let source = "Root: { Name: Pump, Key: 4, # note\n  Value: True }\n";
        let before = parse(source)?;
        let mut after = before.clone();
        after["Root"]["Value"] = json!(false);
        after["Root"]["Name"] = json!("false");
        after["Root"]["State"] = json!("start: #now");
        let text = update(source, &before, &after)?;
        assert!(text.contains("Key: 4, # note") && text.contains("Name: \"false\""));
        assert_eq!(parse(&text)?, after);
        Ok(())
    }

    #[test]
    fn adds_inline_dimensions_without_displacing_comments() -> Result<()> {
        let source = "Root: { ObjectType: HmiScreen, Other: 42, # note\n  }\n";
        let before = parse(source)?;
        let mut after = before.clone();
        after["Root"]["Height"] = json!(240);
        assert_eq!(
            update(source, &before, &after)?,
            source.replace("{ ", "{ Height: 240, ")
        );
        Ok(())
    }

    #[test]
    fn validates_nested_appends_and_renames() -> Result<()> {
        let src = "# heading\nScreens:\n  'First':\n    ObjectType: HmiScreen # screen\n";
        let before = parse(src)?;
        let next =
            json!({"Screens":{"New":{"ObjectType":"HmiScreen","Layers":{"Layer_0":{"Items":{}}}}}});
        assert_eq!(
            update(src, &before, &next)?,
            "# heading\nScreens:\n  'New':\n    ObjectType: HmiScreen # screen\n    Layers:\n      Layer_0:\n        Items: {}\n"
        );
        Ok(())
    }

    #[test]
    fn moves_source_comments_with_objects_across_parents() -> Result<()> {
        let src = "#Version: 2.0\nScreens:\n  Demo:\n    A:\n      Items:\n        # Panel description\n        Panel:\n          ObjectType: HmiRectangle\n          Left: '51' # relative\n        Button: { ObjectType: HmiButton }\n    B:\n      Visible: True\n";
        let before = parse(src)?;
        let mut after = before.clone();
        let demo = &mut after["Screens"]["Demo"];
        let mut panel = demo["A"]["Items"]
            .as_object_mut()
            .unwrap()
            .shift_remove("Panel")
            .unwrap();
        panel["Left"] = json!(48);
        demo["B"]["Items"] = json!({"Panel":panel});
        let result = update(src, &before, &after)?;
        assert_eq!(result.matches("# Panel description").count(), 1);
        assert!(result.ends_with("      Items:\n        # Panel description\n        Panel:\n          ObjectType: HmiRectangle\n          Left: '48' # relative\n"));
        Ok(())
    }

    #[test]
    fn refuses_aliases_duplicates_and_excess_depth() {
        assert!(parse("root: &r [*r]").is_err());
        assert!(parse("root: 2\nroot: 3").is_err());
        assert!(parse(&format!("root: {}{}", "[".repeat(130), "]".repeat(130))).is_err());
    }

    #[test]
    fn order_only_change_moves_its_own_inline_comments() -> Result<()> {
        let src = "Root:\n  A: {y: 2} # one\n  # two\n  B: 3 # last\n";
        let before = parse(src)?;
        let next = json!({"Root":{"B":3,"A":{"y":2}}});
        assert_eq!(
            update(src, &before, &next)?,
            "Root:\n  # two\n  B: 3 # last\n  A: {y: 2} # one\n"
        );
        Ok(())
    }
}
