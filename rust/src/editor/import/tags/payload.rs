//! Emit only the internal tag rows in a reviewed merge. The desktop's stamp
//! covers the exact YAML bytes, including mapping style and line endings.
use crate::edits;
use anyhow::{Context, Result, ensure};
use serde_json::Value;
use std::collections::BTreeSet;
use tree_sitter::Node;

pub(super) fn payload(bytes: &[u8], table: &str, changed: &[&str]) -> Result<Vec<u8>> {
    let text = crate::vci::decode_text(bytes).context("Invalid tag table encoding.")?;
    let direct = text
        .split(['\r', '\n'])
        .map(str::trim)
        .take_while(|line| line.is_empty() || line.starts_with('#'))
        .any(|line| line == "#DirectExport");
    // The StringWriter header uses LF. The Windows YAML emitter uses CRLF,
    // so the managed host's LF-only terminator trim leaves the marker intact.
    let mut out = String::from("#Version: 2.0\n");
    if direct {
        out.push_str("#DirectExport\n");
    }
    out.push_str("TagTables:\r\n  ");
    scalar(&mut out, table, None, false, 4);
    out.push_str(":\r\n    ObjectType: TagTable\r\n    SimpleTags:");
    if changed.is_empty() {
        out.push_str(" {}");
    } else {
        let tree = edits::syntax(&text, tree_sitter_yaml::LANGUAGE.into())?;
        let document = document(&text, Some(&tree))?;
        let mut rows = Mapping::new(&document, tree.root_node())?;
        if document.get("TagTables").is_some() {
            rows = rows.child("TagTables")?.child(table)?;
        }
        rows = rows.child("SimpleTags")?;
        let mut selected: BTreeSet<_> = changed.iter().copied().collect();
        ensure!(
            selected.len() == changed.len(),
            "Duplicate reviewed tag name."
        );
        for (name, value, pair) in rows.entries()? {
            if selected.remove(name) {
                out.push_str("\r\n      ");
                scalar(&mut out, name, None, false, 8);
                out.push(':');
                emit(
                    &mut out,
                    &text,
                    value,
                    pair.child_by_field_name("value"),
                    8,
                    false,
                )?;
            }
        }
        ensure!(selected.is_empty(), "Missing reviewed tag row.");
    }
    out.push_str("\r\n...\r\n");
    Ok(out.into_bytes())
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

// Pair the retained scalar values with their original presentation styles.
// The SIMATIC reader rejects duplicate keys and preserves source order.
struct Mapping<'a> {
    value: &'a serde_json::Map<String, Value>,
    node: Node<'a>,
}

impl<'a> Mapping<'a> {
    fn new(value: &'a Value, node: Node<'a>) -> Result<Self> {
        Ok(Self {
            value: value.as_object().context("Expected a tag mapping.")?,
            node: edits::yaml_inner(node)?,
        })
    }

    fn entries(&self) -> Result<impl Iterator<Item = (&'a str, &'a Value, Node<'a>)>> {
        let pairs = edits::yaml_children(self.node).collect::<Vec<_>>();
        ensure!(
            pairs.len() == self.value.len(),
            "Unsupported tag mapping layout."
        );
        Ok(self
            .value
            .iter()
            .zip(pairs)
            .map(|((name, value), pair)| (name.as_str(), value, pair)))
    }

    fn child(&self, key: &str) -> Result<Self> {
        let (_, value, pair) = self
            .entries()?
            .find(|(name, _, _)| *name == key)
            .context("Missing tag mapping.")?;
        Self::new(
            value,
            pair.child_by_field_name("value")
                .context("Missing tag value.")?,
        )
    }
}

fn emit(
    out: &mut String,
    text: &str,
    value: &Value,
    node: Option<Node<'_>>,
    indent: usize,
    inline: bool,
) -> Result<()> {
    let node = node.map(edits::yaml_inner).transpose()?;
    // Flow sequences have no whitespace between '[' and their first value.
    let separator = if inline && out.ends_with('[') {
        ""
    } else {
        " "
    };
    if let Some(value) = value.as_str() {
        out.push_str(separator);
        let style = node.and_then(|n| text.as_bytes().get(n.start_byte()).copied());
        scalar(out, value, style, inline, indent);
        return Ok(());
    }
    let node = node.context("Missing tag property value.")?;
    if let Some(sequence) = value.as_array() {
        // Complex fields still need a stamp when the plan blocks their import.
        let flow = inline || node.kind() == "flow_sequence" || sequence.is_empty();
        let children = edits::yaml_children(node).collect::<Vec<_>>();
        ensure!(
            sequence.len() == children.len(),
            "Unsupported tag sequence layout."
        );
        if flow {
            out.push_str(separator);
            out.push('[');
        }
        for (index, (v, child)) in sequence.iter().zip(children).enumerate() {
            if !flow {
                out.push_str("\r\n");
                out.push_str(&" ".repeat(indent.saturating_sub(2)));
                out.push('-');
            } else if index > 0 {
                out.push(',');
            }
            emit(out, text, v, Some(child), indent, flow)?;
        }
        if flow {
            out.push(']');
        }
        return Ok(());
    }
    let fields = Mapping::new(value, node)?;
    let flow = inline || node.kind() == "flow_mapping" || fields.value.is_empty();
    if flow {
        out.push_str(separator);
        out.push('{');
    }
    for (index, (key, v, pair)) in fields.entries()?.enumerate() {
        if !flow && index == 0 && out.ends_with('-') {
            out.push(' ');
        } else if !flow {
            out.push_str("\r\n");
            out.push_str(&" ".repeat(indent));
        } else if index > 0 {
            out.push_str(", ");
        }
        let style = pair
            .child_by_field_name("key")
            .and_then(|key| text.as_bytes().get(key.start_byte()).copied());
        scalar(out, key, style, flow, indent);
        out.push(':');
        emit(
            out,
            text,
            v,
            pair.child_by_field_name("value"),
            indent + 2,
            flow,
        )?;
    }
    if flow {
        out.push('}');
    }
    Ok(())
}

fn scalar(out: &mut String, value: &str, style: Option<u8>, flow: bool, indent: usize) {
    let special = value
        .chars()
        .any(|c| (c.is_control() && !matches!(c, '\n' | '\r' | '\t')) || c.len_utf16() > 1);
    let quoted = || {
        value.starts_with([
            '#', ',', '[', ']', '{', '}', '&', '*', '!', '|', '>', '"', '%', '@', '\x60', '\'',
        ]) || value.starts_with("---")
            || value.starts_with("...")
            || value.starts_with(['-', '?', ':'])
                && value.chars().nth(1).is_none_or(char::is_whitespace)
            || value.trim() != value
            || value.ends_with(':')
            || value.contains(": ")
            || value.contains(" #")
            || value.contains('\n')
            || flow && value.contains([',', '?', '[', ']', '{', '}', ':'])
    };
    match style {
        Some(b'"') => double_quoted(out, value),
        Some(b'|' | b'>') if value.is_empty() => double_quoted(out, value),
        Some(b'|' | b'>') if !flow && !special && !value.ends_with(' ') => {
            block(out, value, indent, style == Some(b'>'));
        }
        _ if special || value.contains('\r') || value.contains("\n ") || value.contains(" \n") => {
            double_quoted(out, value)
        }
        Some(b'\'') => single_quoted(out, value, indent),
        _ if value.is_empty() && flow => double_quoted(out, value),
        _ if quoted() && value.contains('\'') => double_quoted(out, value),
        _ if quoted() => single_quoted(out, value, indent),
        _ => out.push_str(value),
    }
}

fn single_quoted(out: &mut String, value: &str, indent: usize) {
    out.push('\'');
    // YAML folds the first line break in each run. Emit one extra break
    // per run, indenting only the next line that contains text.
    let mut breaks = false;
    for c in value.chars() {
        if c == '\n' {
            if !breaks {
                out.push_str("\r\n");
            }
            out.push_str("\r\n");
            breaks = true;
        } else {
            if breaks {
                out.push_str(&" ".repeat(indent));
                breaks = false;
            }
            if c == '\'' {
                out.push('\'');
            }
            out.push(c);
        }
    }
    out.push('\'');
}

fn double_quoted(out: &mut String, value: &str) {
    out.push('"');
    for c in value.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\0' => out.push_str("\\0"),
            '\x07' => out.push_str("\\a"),
            '\x08' => out.push_str("\\b"),
            '\n' => out.push_str("\\n"),
            '\x0b' => out.push_str("\\v"),
            '\x0c' => out.push_str("\\f"),
            '\r' => out.push_str("\\r"),
            '\x1b' => out.push_str("\\e"),
            '\u{85}' => out.push_str("\\N"),
            '\u{2028}' => out.push_str("\\L"),
            '\u{2029}' => out.push_str("\\P"),
            c if c.is_control() && c != '\t' => out.push_str(&format!("\\x{:02X}", c as u32)),
            c if c.len_utf16() > 1 => out.push_str(&format!("\\U{:08X}", c as u32)),
            _ => out.push(c),
        }
    }
    out.push('"');
}

fn block(out: &mut String, value: &str, indent: usize, folded: bool) {
    out.push(if folded { '>' } else { '|' });
    if value.starts_with(['\n', ' ']) {
        out.push('2');
    }
    if !value.ends_with('\n') {
        out.push('-');
    } else if value == "\n" || value.ends_with("\n\n") {
        out.push('+');
    }
    let mut previous = false;
    for line in value.split_terminator('\n') {
        out.push_str("\r\n");
        if !line.is_empty() {
            if folded && previous && !line.starts_with(' ') {
                out.push_str("\r\n");
            }
            out.push_str(&" ".repeat(indent));
            out.push_str(line);
            previous = !line.starts_with(' ');
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn managed_plan_hashes_cover_updates_cleared_values_and_no_internal_rows() -> Result<()> {
        let input = "#Version: 2.0\n#DirectExport\n\nTagTables:\n  Probe:\n    ObjectType: TagTable\n    SimpleTags:\n      Keep:\n        ObjectType: HmiSimpleTag\n        DataType: DInt\n        InitialValue: 23\n      Omit:\n        ObjectType: HmiSimpleTag\n        DataType: Bool\n        InitialValue: True\n";
        for (text, names, expected) in [
            (
                input.to_owned(),
                vec!["Keep"],
                "c2b10f4ea8145ce00d53118d643006de985410b9199b752cf87cbd920369710e",
            ),
            (
                input.replace("        InitialValue: 23\n", ""),
                vec!["Keep"],
                "378ec6c3109abd6e730742a6dc6683949752f6e36fc7caa60841146c71531b8a",
            ),
            (
                input.replace("DataType: DInt", "DataType: DInt\n        Connection: PLC"),
                vec![],
                "6e156a69c6b68190c3c88fe395dcfa8ca10c060f616c512f227240081a6f364d",
            ),
        ] {
            assert_eq!(
                crate::hash::sha256_hex(&payload(text.as_bytes(), "Probe", &names)?),
                expected
            );
        }
        Ok(())
    }

    #[test]
    fn empty_flow_values_preserve_the_managed_key_boundary() -> Result<()> {
        let start = "#Version: 2.0\n#DirectExport\nSimpleTags:\n  Keep: {ObjectType: HmiSimpleTag, DataType: DInt, InitialValue: 23, Connection:";
        for (ending, expected) in [
            ("}", "'Connection:': \"\"}"),
            (" }", "Connection: \"\"}"),
            (" ''}", "Connection: ''}"),
            (" \"\"}", "Connection: \"\"}"),
        ] {
            let bytes = payload(format!("{start}{ending}\n").as_bytes(), "Probe", &["Keep"])?;
            assert!(
                bytes.ends_with(format!(", {expected}\r\n...\r\n").as_bytes()),
                "{ending}"
            );
        }
        Ok(())
    }

    #[test]
    fn empty_block_comments_and_quoted_break_runs_match_managed_review_stamps() -> Result<()> {
        let start = "#Version: 2.0\n#DirectExport\nSimpleTags:\n  Keep:\n    ObjectType: HmiSimpleTag\n    DataType: DInt\n    InitialValue: 23\n    Comment: ";
        let empty = "011f3102c07a5d04304bec43c90b4cce284a17bb6d80a4522054c434a5f12609";
        for (value, stamp) in [
            ("|-", empty),
            (">-", empty),
            (
                "'First\n\n\n      Last'",
                "afe48ebf6c9955c330feff56046fcba5d3edfc3e8b061d39c68f949fb9c67fa8",
            ),
        ] {
            let bytes = payload(format!("{start}{value}\n").as_bytes(), "Probe", &["Keep"])?;
            assert_eq!(crate::hash::sha256_hex(&bytes), stamp, "{value}");
        }
        Ok(())
    }

    #[test]
    fn generated_internal_tag_matches_the_managed_create_plan() -> Result<()> {
        let input = "#Version: 2.0\n#DirectExport\n\nTagTables:\n  NewTags:\n    ObjectType: TagTable\n    SimpleTags:\n      FreshCount:\n        ObjectType: HmiSimpleTag\n        DataType: DInt\n        AcquisitionCycle: T1s\n        AccessMode: SymbolicAccess\n        MaxLength: 4\n        InitialValue: 301\n";
        assert_eq!(
            crate::hash::sha256_hex(&payload(input.as_bytes(), "NewTags", &["FreshCount"])?),
            "aa1716c5baeb51927f3038ec86ffba0ed434ea6ffc72f2a8acad532ec0a17ebf"
        );
        Ok(())
    }

    #[test]
    fn preserves_row_style_and_source_order_but_rebuilds_table_and_tag_keys() -> Result<()> {
        let input = "\u{feff}#Version: 2.0\r\nTagTables:\r\n  'Local':\r\n    ObjectType: HmiTagTable\r\n    SimpleTags:\r\n      'Two': { ObjectType: HmiSimpleTag, 'DataType': DInt, InitialValue: '0042' } # comment\r\n      One:\r\n        ObjectType: HmiSimpleTag\r\n        DataType: String\r\n        InitialValue: \"Valve: Łódź\"\r\n        #DirectExport\r\n";
        let expected = "#Version: 2.0\nTagTables:\r\n  Local:\r\n    ObjectType: TagTable\r\n    SimpleTags:\r\n      Two: {ObjectType: HmiSimpleTag, 'DataType': DInt, InitialValue: '0042'}\r\n      One:\r\n        ObjectType: HmiSimpleTag\r\n        DataType: String\r\n        InitialValue: \"Valve: Łódź\"\r\n...\r\n";
        assert_eq!(
            payload(input.as_bytes(), "Local", &["One", "Two"])?,
            expected.as_bytes()
        );
        Ok(())
    }

    #[test]
    fn preserves_quoted_empty_fields_and_multiline_values_in_utf16_tables() -> Result<()> {
        let input = "#Version: 2.0\nSimpleTags:\n  Local:\n    ObjectType: HmiSimpleTag\n    Connection: ''\n    Comment: |-\n      One\n      Two\n    InitialValue: \"A\\nB\"\n";
        let bytes = [0xff, 0xfe]
            .into_iter()
            .chain(input.encode_utf16().flat_map(u16::to_le_bytes))
            .collect::<Vec<_>>();
        let expected = "#Version: 2.0\nTagTables:\r\n  Demo:\r\n    ObjectType: TagTable\r\n    SimpleTags:\r\n      Local:\r\n        ObjectType: HmiSimpleTag\r\n        Connection: ''\r\n        Comment: |-\r\n          One\r\n          Two\r\n        InitialValue: \"A\\nB\"\r\n...\r\n";
        assert_eq!(payload(&bytes, "Demo", &["Local"])?, expected.as_bytes());
        Ok(())
    }

    #[test]
    fn blocked_complex_fields_still_produce_a_review_stamp() -> Result<()> {
        let input = "#Version: 2.0\nSimpleTags:\n  Local:\n    ObjectType: HmiSimpleTag\n    Values: [ 'A', \"B\", { Name: One } ]\n";
        let bytes = payload(input.as_bytes(), "Demo", &["Local"])?;
        assert!(bytes.ends_with(b"        Values: ['A', \"B\", {Name: One}]\r\n...\r\n"));
        Ok(())
    }

    #[test]
    fn accepts_unwrapped_direct_export_and_requotes_ambiguous_names() -> Result<()> {
        let input = "#Version: 2.0\n  #DirectExport  \nSimpleTags:\n  '#Drive': {ObjectType: HmiSimpleTag, InitialValue: 'O''Brien'}\n";
        let expected = "#Version: 2.0\n#DirectExport\nTagTables:\r\n  'Cell: A':\r\n    ObjectType: TagTable\r\n    SimpleTags:\r\n      '#Drive': {ObjectType: HmiSimpleTag, InitialValue: 'O''Brien'}\r\n...\r\n";
        assert_eq!(
            payload(input.as_bytes(), "Cell: A", &["#Drive"])?,
            expected.as_bytes()
        );
        assert!(payload(input.as_bytes(), "Cell: A", &["#drive"]).is_err());
        Ok(())
    }
}
