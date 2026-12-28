//! Unified I/O fields. Parsing produces a canonical string for the simulator's
//! existing type, range and write checks. Never infer write permission here.
use anyhow::{Result, bail, ensure};
use icu_decimal::{
    DecimalFormatter,
    input::{Decimal, SignDisplay},
    options::GroupingStrategy,
};
use icu_locale_core::Locale;
use num_bigint::{BigInt, BigUint};
use regex::Regex;
use serde_json::Value;
use std::{cell::RefCell, sync::LazyLock};

static FIELD: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\{(?:([BH])([0-9]{0,2})(?:,([0-8]))?|([+-]?)([FINES]|0+)([0-9]{0,2}))\}")
        .unwrap()
});

pub fn supports_io_format(format: &str) -> bool {
    if format.is_empty() {
        return true;
    }
    let mut pos = 0;
    for m in FIELD.find_iter(format) {
        if format[pos..m.start()].contains(['{', '}']) {
            return false;
        }
        pos = m.end();
    }
    pos > 0 && !format[pos..].contains(['{', '}'])
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Type {
    Text,
    Real,
    Integer,
    Other,
}

fn kind(data_type: &str) -> Type {
    let ty = data_type.trim().to_ascii_lowercase();
    let ty = ty.strip_prefix("chromdatatype_").unwrap_or(&ty);
    let bare = ty
        .split_once('[')
        .and_then(|(name, n)| {
            let len = n.strip_suffix(']')?;
            (!len.is_empty() && len.bytes().all(|b| b.is_ascii_digit())).then_some(name)
        })
        .unwrap_or(ty);
    if matches!(bare, "char" | "wchar" | "string" | "wstring") {
        return Type::Text;
    }
    match ty {
        "real" | "lreal" => Type::Real,
        "sint" | "usint" | "byte" | "int" | "uint" | "word" | "dint" | "udint" | "dword"
        | "lint" | "ulint" | "lword" => Type::Integer,
        _ => Type::Other,
    }
}

fn parse_radix(input: &str, binary: bool) -> Result<String> {
    let s = input
        .chars()
        .filter(|ch| !ch.is_whitespace() && *ch != '\u{feff}')
        .collect::<String>()
        .to_ascii_lowercase();
    let (radix, max, error, digits) = if binary {
        (
            2,
            64,
            "Enter a binary value with up to 64 bits.",
            s.strip_prefix("0b"),
        )
    } else {
        (
            16,
            16,
            "Enter a hexadecimal value with up to 16 digits.",
            s.strip_prefix("0x").or_else(|| s.strip_prefix("0h")),
        )
    };
    let digits = digits.unwrap_or(&s);
    ensure!(
        digits.len() <= max && digits.bytes().all(|byte| byte.is_ascii_hexdigit()),
        error
    );
    match u64::from_str_radix(digits, radix) {
        Ok(value) => Ok(value.to_string()),
        Err(_) => bail!(error),
    }
}

fn formatter(locale: &str, grouping: GroupingStrategy) -> DecimalFormatter {
    // A redraw can format hundreds of fields in one language. Keep only
    // the most recent ICU data, never a cache keyed by arbitrary bundle text.
    thread_local! {
        static LAST: RefCell<Option<(String, [DecimalFormatter; 2])>> = const { RefCell::new(None) };
    }
    LAST.with_borrow_mut(|cache| {
        let index = usize::from(grouping == GroupingStrategy::Always);
        if let Some((id, pair)) = cache
            && id == locale
        {
            return pair[index].clone();
        }
        let prefs = locale
            .parse::<Locale>()
            .map(icu_decimal::DecimalFormatterPreferences::from)
            .unwrap_or_default();
        let pair = [GroupingStrategy::Never, GroupingStrategy::Always].map(|strategy| {
            DecimalFormatter::try_new(prefs, strategy.into())
                .or_else(|_| DecimalFormatter::try_new(Default::default(), strategy.into()))
                .expect("ICU includes the default decimal locale")
        });
        let selected = pair[index].clone();
        *cache = Some((locale.to_owned(), pair));
        selected
    })
}

fn decimal_mark(f: &DecimalFormatter) -> char {
    let mut sample = Decimal::from(11);
    sample.multiply_pow10(-1);
    f.format_to_string(&sample).chars().nth(1).unwrap_or('.')
}

/// Intl useGrouping=true always inserts a separator for 4-digit numbers.
/// ICU4X currently treats Always like Auto, so force the locale's usual
/// grouping width for languages that normally skip a single separator.
fn grouped(f: &DecimalFormatter, value: &mut Decimal) -> String {
    if value.nonzero_magnitude_start() == 3 {
        value.pad_start(5);
        let zero = f.format_to_string(&Decimal::from(0));
        f.format_to_string(value).replacen(&zero, "", 1)
    } else {
        f.format_to_string(value)
    }
}

fn bidi(c: char) -> bool {
    matches!(c,'\u{061c}'|'\u{200e}'|'\u{200f}'|'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
}

fn parse_decimal(input: &str, locale: &str, scientific: bool) -> Option<String> {
    static VALID: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$").unwrap()
    });
    let f = formatter(locale, GroupingStrategy::Always);
    let decimal = decimal_mark(&f);
    let glyphs: [char; 10] = std::array::from_fn(|i| {
        f.format_to_string(&Decimal::from(i as u8))
            .chars()
            .next()
            .unwrap()
    });
    let normalize = |s: &str| {
        s.chars()
            .filter(|&c| !bidi(c))
            .map(|c| {
                glyphs
                    .iter()
                    .position(|&x| x == c)
                    .map_or(c, |index| (b'0' + index as u8) as char)
            })
            .collect::<String>()
    };
    let group = normalize(&f.format_to_string(&Decimal::from(1234567)))
        .chars()
        .find(|c| !c.is_ascii_digit());
    let mut normal = normalize(input.trim());
    for (number, sign) in [(-1, "-"), (1, "+")] {
        let token = normalize(
            &f.format_to_string(&Decimal::from(number).with_sign_display(SignDisplay::Always)),
        )
        .replace('1', "");
        if !token.is_empty() && token != sign {
            normal = normal.replace(&token, sign);
        }
    }
    let dotted = scientific && normal.contains(['e', 'E']);
    let separator = if !normal.contains(decimal) && (group != Some('.') || dotted) {
        '.'
    } else {
        decimal
    };
    let (whole, fraction) = normal
        .split_once(separator)
        .map_or((normal.as_str(), None), |(a, b)| (a, Some(b)));
    if fraction.is_some_and(|s| s.contains(separator)) {
        return None;
    }
    let mut result = whole.to_owned();
    if let Some(group) = group.filter(|c| whole.contains(*c)) {
        let unsigned = whole.strip_prefix(['+', '-']).unwrap_or(whole);
        let digits = unsigned.replace(group, "");
        if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        let mut exact = digits.parse::<Decimal>().ok()?;
        exact.trim_start();
        if normalize(&grouped(&f, &mut exact)) != unsigned {
            return None;
        }
        result = whole.replace(group, "");
    }
    if let Some(fraction) = fraction {
        result.push('.');
        result.push_str(fraction);
    }
    VALID.is_match(&result).then_some(result)
}

/// Parse one editable field, preserving text and unsupported compound formats.
/// Type coercion and permission checks belong to the simulation host.
pub fn parse_io_input(input: &str, format: &str, locale: &str, data_type: &str) -> Result<String> {
    let mut matches = FIELD.captures_iter(format);
    let Some(captures) = matches.next() else {
        return Ok(input.into());
    };
    if matches.next().is_some() || !supports_io_format(format) {
        return Ok(input.into());
    }
    let pattern = captures.get(0).unwrap();
    let prefix = &format[..pattern.start()];
    let suffix = &format[pattern.end()..];
    let start = if input.starts_with(prefix) {
        prefix.len()
    } else {
        0
    };
    let end = if input.ends_with(suffix) {
        input.len() - suffix.len()
    } else {
        input.len()
    };
    let raw = input.get(start..end).unwrap_or("");
    let ty = kind(data_type);
    let spec = captures.get(5).map_or("", |s| s.as_str());
    if ty == Type::Text || spec.eq_ignore_ascii_case("S") {
        return Ok(raw.into());
    }
    if let Some(radix) = captures.get(1) {
        return parse_radix(raw, radix.as_str().eq_ignore_ascii_case("B"));
    }
    let scientific = spec.eq_ignore_ascii_case("E") && ty == Type::Real;
    let Some(mut value) = parse_decimal(raw, locale, scientific) else {
        bail!("Enter a number in the field's display format.")
    };
    if ty == Type::Integer
        && let Some((whole, fraction)) = value.split_once('.')
        && !whole.trim_start_matches(['+', '-']).is_empty()
        && !fraction.is_empty()
        && fraction.bytes().all(|b| b == b'0')
    {
        value.truncate(whole.len());
    }
    Ok(value)
}

fn literal(value: &Value) -> String {
    if value.is_f64()
        && let Some(n) = value.as_f64()
    {
        if n == 0. {
            return "0".into();
        }
        if !(1e-6..1e21).contains(&n.abs()) {
            let s = format!("{n:e}");
            return if n.abs() >= 1e21 {
                s.replace('e', "e+")
            } else {
                s
            };
        }
        return n.to_string();
    }
    super::display(value)
}

fn integer(value: &Value) -> Option<BigInt> {
    if value.is_f64() {
        let n = value.as_f64()?;
        return if n.fract() == 0. {
            format!("{n:.0}").parse().ok()
        } else {
            None
        };
    }
    if let Some(n) = crate::bundle::integer_value(value) {
        return Some(n.into());
    }
    // Field captures can exceed i128. Use the same length budget and literal
    // syntax as the normal integer path before parsing a wider magnitude.
    let s = value.as_str()?.trim();
    if s.len() > 128 {
        return None;
    }
    if s.trim_start_matches(['+', '-'])
        .bytes()
        .all(|b| b.is_ascii_digit())
    {
        return s.parse().ok();
    }
    static RADIX: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"(?i)^(?:(?:[a-z]+#)?(2|8|16)#([a-f0-9_]+)|0([xob])([a-f0-9]+))$").unwrap()
    });
    let captures = RADIX.captures(s)?;
    let prefix = captures
        .get(1)
        .or_else(|| captures.get(3))?
        .as_str()
        .to_ascii_lowercase();
    let radix = match prefix.as_str() {
        "16" | "x" => 16,
        "8" | "o" => 8,
        _ => 2,
    };
    let digits = captures
        .get(2)
        .or_else(|| captures.get(4))?
        .as_str()
        .replace('_', "");
    BigInt::parse_bytes(digits.as_bytes(), radix)
}

fn radix_format(value: &Value, binary: bool, width: usize, block: Option<usize>) -> Option<String> {
    let n = integer(value)?.to_biguint()?;
    let width = width.clamp(1, if binary { 64 } else { 16 });
    let digits = if binary {
        format!("{n:0width$b}")
    } else {
        format!("{n:0width$X}")
    };
    let group = block.unwrap_or(if binary { 4 } else { 0 });
    if group == 0 {
        return Some(digits);
    }
    let mut result = String::new();
    for (i, c) in digits.char_indices() {
        if i != 0 && (digits.len() - i).is_multiple_of(group) {
            result.push(' ');
        }
        result.push(c);
    }
    Some(result)
}

fn number(value: &Value, ty: Type) -> Option<String> {
    if let Value::String(s) = value {
        if s.is_empty() {
            return None;
        }
        if s.trim().is_empty() {
            return Some("0".into());
        }
        if ty != Type::Real
            && let Some(n) = integer(value)
        {
            return Some(n.to_string());
        }
        let n = if matches!(
            s.trim().get(..2),
            Some("0x" | "0X" | "0b" | "0B" | "0o" | "0O")
        ) {
            integer(value)?.to_string().parse::<f64>().ok()?
        } else {
            s.trim().parse::<f64>().ok()?
        };
        return n.is_finite().then(|| n.to_string());
    }
    if let Value::Bool(v) = value {
        return Some(u8::from(*v).to_string());
    }
    value.is_number().then(|| {
        value
            .as_f64()
            .filter(|_| value.is_f64())
            .map_or_else(|| value.to_string(), |n| n.to_string())
    })
}

// JS toExponential rounds the exact binary value with ties away from zero.
// Expand the 53-bit significand into a decimal integer and a decimal scale,
// then round once. Parsing a shortest decimal first can change the last digit.
fn scientific(value: f64, precision: usize, plus: bool, decimal: char) -> String {
    let bits = value.abs().to_bits();
    let exponent = (bits >> 52) as i32;
    let fraction = bits & ((1_u64 << 52) - 1);
    let significand = fraction | if exponent == 0 { 0 } else { 1_u64 << 52 };
    let shift = exponent.max(1) - 1023 - 52;
    let (mut leading, mut magnitude) = if significand == 0 {
        (0, 0)
    } else {
        let mut exact = BigUint::from(significand);
        if shift < 0 {
            exact *= BigUint::from(5_u8).pow((-shift) as u32);
        } else {
            exact <<= shift as usize;
        }
        let digits = exact.to_str_radix(10);
        let mut leading = 0_u64;
        for i in 0..=precision {
            leading =
                10 * leading + u64::from(digits.as_bytes().get(i).copied().unwrap_or(b'0') - b'0');
        }
        if digits
            .as_bytes()
            .get(precision + 1)
            .is_some_and(|&n| n >= b'5')
        {
            leading += 1;
        }
        (leading, digits.len() as i32 + shift.min(0) - 1)
    };
    if leading >= 10_u64.pow(precision as u32 + 1) {
        leading /= 10;
        magnitude += 1;
    }
    let mut mantissa = format!("{leading:0width$}", width = precision + 1);
    if precision > 0 {
        mantissa.insert(1, decimal);
    }
    let sign = if value < 0. {
        "-"
    } else if plus {
        "+"
    } else {
        ""
    };
    format!("{sign}{mantissa}E{magnitude:+}")
}

fn field(
    value: &Value,
    literal: &str,
    ty: Type,
    c: &regex::Captures<'_>,
    locale: &str,
) -> Option<String> {
    let digits = |i| c.get(i).and_then(|d| d.as_str().parse::<usize>().ok());
    if let Some(radix) = c.get(1) {
        if ty == Type::Text {
            return None;
        }
        return radix_format(
            value,
            radix.as_str().eq_ignore_ascii_case("B"),
            digits(2).unwrap_or(1),
            digits(3),
        );
    }
    let spec = c.get(5)?.as_str();
    if spec.eq_ignore_ascii_case("S") {
        return Some(
            literal
                .chars()
                .take(digits(6).unwrap_or(usize::MAX))
                .collect(),
        );
    }
    if ty == Type::Text {
        return None;
    }
    let raw = number(value, ty)?;
    let plus = &c[4] == "+";
    let precision = digits(6).unwrap_or(2).min(9);
    let grouped_output = spec.eq_ignore_ascii_case("N");
    let f = formatter(
        locale,
        if grouped_output {
            GroupingStrategy::Always
        } else {
            GroupingStrategy::Never
        },
    );
    if spec.eq_ignore_ascii_case("E") {
        let n = raw.parse::<f64>().ok().filter(|v| v.is_finite())?;
        return Some(scientific(n, precision, plus, decimal_mark(&f)));
    }
    let mut decimal = raw.parse::<Decimal>().ok()?;
    decimal.apply_sign_display(if plus {
        SignDisplay::Always
    } else {
        SignDisplay::Auto
    });
    if spec.eq_ignore_ascii_case("I") || spec.starts_with('0') {
        let width = if spec.starts_with('0') {
            spec.len()
        } else {
            digits(6).unwrap_or(1)
        };
        decimal.trunc(0);
        decimal.pad_start(width.clamp(1, 21) as i16);
    } else {
        let place = -(precision as i16);
        if decimal.digit_at(place - 1) >= 5 {
            decimal.expand(place);
        } else {
            decimal.trunc(place);
        }
        decimal.pad_end(place);
    }
    Some(if grouped_output {
        grouped(&f, &mut decimal)
    } else {
        f.format_to_string(&decimal)
    })
}

/// Display the current value without interpreting the format as code.
/// A missing type is supported for unbound or unresolved fields.
pub fn format_io_output(value: &Value, format: &str, locale: &str, data_type: &str) -> String {
    if !(value.is_boolean() || value.is_number() || value.is_string()) {
        return String::new();
    }
    let literal = literal(value);
    if format.is_empty() || format.len() > 32 * 1024 * 1024 || !supports_io_format(format) {
        return literal;
    }
    let ty = kind(data_type);
    let mut result = String::new();
    let mut cursor = 0;
    for c in FIELD.captures_iter(format) {
        let m = c.get(0).unwrap();
        result.push_str(&format[cursor..m.start()]);
        let replacement = field(value, &literal, ty, &c, locale);
        result.push_str(replacement.as_deref().unwrap_or(&literal));
        // Avoid unbounded expansion of repeated placeholders in a capture.
        if result.len() > 32 * 1024 * 1024 {
            return literal;
        }
        cursor = m.end();
    }
    result.push_str(&format[cursor..]);
    result
}

#[cfg(test)]
mod tests;
