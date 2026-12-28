//! Version 1 hashes use System.Text.Json's default escaping, UTF-16 ordinal
//! key order, and the original JSON number spellings. Only source provenance
//! at the root and decoded XML are excluded from the definition digest.
use anyhow::{Result, ensure};
use serde::de::{Deserializer, MapAccess, Visitor};
use serde_json::value::RawValue;
use sha2::{Digest, Sha256};
use std::fmt::{self, Write};

pub(super) struct Fields;

impl<'de> Visitor<'de> for Fields {
    type Value = Vec<(String, &'de RawValue)>;

    fn expecting(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        out.write_str("a JSON object")
    }

    fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Self::Value, M::Error> {
        let mut fields = Vec::new();
        while let Some(field) = map.next_entry::<String, &'de RawValue>()? {
            fields.push(field);
        }
        fields.sort_unstable_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
        Ok(fields)
    }
}

fn string(out: &mut String, text: &str) {
    out.push('"');
    for unit in text.encode_utf16() {
        match unit {
            8 => out.push_str("\\b"),
            9 => out.push_str("\\t"),
            10 => out.push_str("\\n"),
            12 => out.push_str("\\f"),
            13 => out.push_str("\\r"),
            92 => out.push_str("\\\\"),
            32..=126 if !matches!(unit, 34 | 38 | 39 | 43 | 60 | 62 | 96) => {
                out.push(unit as u8 as char)
            }
            _ => write!(out, "\\u{unit:04X}").unwrap(),
        }
    }
    out.push('"');
}

fn append(raw: &RawValue, out: &mut String, depth: usize) -> Result<()> {
    ensure!(depth <= 64, "Faceplate JSON nesting is too deep.");
    let text = raw.get();
    match text.as_bytes()[0] {
        b'{' => {
            out.push('{');
            let fields = serde_json::Deserializer::from_str(text).deserialize_map(Fields)?;
            let mut first = true;
            for (i, (key, value)) in fields.iter().enumerate() {
                ensure!(
                    i == 0 || &fields[i - 1].0 != key,
                    "Definition has duplicate JSON properties."
                );
                if depth == 0 && key == "source" {
                    continue;
                }
                if !first {
                    out.push(',');
                }
                first = false;
                string(out, key);
                out.push(':');
                append(value, out, depth + 1)?;
            }
            out.push('}');
        }
        b'[' => {
            out.push('[');
            for (i, value) in serde_json::from_str::<Vec<&RawValue>>(text)?
                .iter()
                .enumerate()
            {
                if i > 0 {
                    out.push(',');
                }
                append(value, out, depth + 1)?;
            }
            out.push(']');
        }
        b'"' => string(out, &serde_json::from_str::<String>(text)?),
        _ => out.push_str(text),
    }
    Ok(())
}

pub(super) fn definition(bytes: &[u8]) -> Result<Sha256> {
    let mut canonical = String::new();
    append(serde_json::from_slice(bytes)?, &mut canonical, 0)?;
    let mut digest = Sha256::new();
    digest.update(b"deifinu-faceplate-content-v1\0");
    block(&mut digest, canonical.as_bytes());
    Ok(digest)
}

pub(super) fn block(digest: &mut Sha256, data: &[u8]) {
    digest.update((data.len() as u64).to_be_bytes());
    digest.update(data);
}

#[test]
fn preserves_json_numbers_and_escapes_utf16() {
    let mut canonical = String::new();
    append(
        serde_json::from_str(r#"{"source":"A","z":0.200,"a":"\"<+\nΩ✅","b":{"source":"B"}}"#)
            .unwrap(),
        &mut canonical,
        0,
    )
    .unwrap();
    assert_eq!(
        canonical,
        r#"{"a":"\u0022\u003C\u002B\n\u03A9\u2705","b":{"source":"B"},"z":0.200}"#
    );
}
