//! Compare validated, depth-limited definitions with JsonElement.DeepEquals
//! semantics. Keep the original decimal tokens through nested arrays/objects.
use crate::registry::unbom;
use anyhow::{Context, Result};
use serde_json::value::RawValue;
use std::collections::{BTreeMap, BTreeSet};

type Object<'a> = BTreeMap<String, &'a RawValue>;

pub(super) fn changed(old: &[u8], new: &[u8]) -> Result<Vec<String>> {
    let previous: Object = serde_json::from_slice(unbom(old))?;
    let next: Object = serde_json::from_slice(unbom(new))?;
    let names: BTreeSet<_> = previous.keys().chain(next.keys()).collect();
    let mut sections = Vec::new();
    for name in names {
        if name == "source" {
            continue;
        }
        if let (Some(a), Some(b)) = (previous.get(name), next.get(name))
            && equal(a, b)?
        {
            continue;
        }
        sections.push(name.clone());
    }
    sections.sort_unstable_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    Ok(sections)
}

fn equal(left: &RawValue, right: &RawValue) -> Result<bool> {
    let (a, b) = (left.get(), right.get());
    if a == b {
        return Ok(true);
    }
    match (a.as_bytes()[0], b.as_bytes()[0]) {
        (b'{', b'{') => {
            let left: Object = serde_json::from_str(a)?;
            let right: Object = serde_json::from_str(b)?;
            if left.len() != right.len() {
                return Ok(false);
            }
            for ((key, value), (other, item)) in left.into_iter().zip(right) {
                if key != other || !equal(value, item)? {
                    return Ok(false);
                }
            }
            Ok(true)
        }
        (b'[', b'[') => {
            let left: Vec<&RawValue> = serde_json::from_str(a)?;
            let right: Vec<&RawValue> = serde_json::from_str(b)?;
            if left.len() != right.len() {
                return Ok(false);
            }
            for (value, item) in left.into_iter().zip(right) {
                if !equal(value, item)? {
                    return Ok(false);
                }
            }
            Ok(true)
        }
        (b'"', b'"') => {
            Ok(serde_json::from_str::<String>(a)? == serde_json::from_str::<String>(b)?)
        }
        (b'-' | b'0'..=b'9', b'-' | b'0'..=b'9') => Ok(decimal(a)? == decimal(b)?),
        _ => Ok(false),
    }
}

// Normalize to sign, significant digits and a base-10 exponent. Never
// expand the exponent into padding or round a significand through f64.
fn decimal(value: &str) -> Result<(bool, String, i64)> {
    let negative = value.starts_with('-');
    let unsigned = value.trim_start_matches('-');
    let (mantissa, exponent) = unsigned.split_once(['e', 'E']).unwrap_or((unsigned, "0"));
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let digits = format!("{whole}{fraction}");
    let digits = digits.trim_start_matches('0');
    if digits.is_empty() {
        return Ok((false, String::new(), 0));
    }
    let significant = digits.trim_end_matches('0');
    let padding = (digits.len() - significant.len()) as i64;
    let exponent = exponent
        .parse::<i64>()?
        .checked_add(padding - fraction.len() as i64)
        .context("Faceplate definition exponent exceeds its supported range.")?;
    Ok((negative, significant.to_owned(), exponent))
}
