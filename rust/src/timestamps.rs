//! Shared RFC 3339 formatting for bundle metadata and Saved compile times.
use jiff::{Timestamp, civil::Date, tz::Offset};
use regex::Regex;
use std::sync::LazyLock;

pub(crate) fn now() -> String {
    created_at(Timestamp::now())
}

fn created_at(value: Timestamp) -> String {
    // DateTimeOffset carries 100 ns ticks. Its JSON formatter drops
    // trailing fractional zeros, including the point for whole seconds.
    let mut ticks = value.subsec_nanosecond() / 100;
    let mut precision = 7;
    while precision > 0 && ticks % 10 == 0 {
        ticks /= 10;
        precision -= 1;
    }
    format!("{:.precision$}", value.display_with_offset(Offset::UTC))
}

#[test]
fn project_creation_uses_desktop_tick_precision() {
    for (input, fraction) in [
        (".000000000", ""),
        (".123400000", ".1234"),
        (".123456789", ".1234567"),
    ] {
        let value = format!("2027-01-02T03:04:05{input}Z").parse().unwrap();
        assert_eq!(
            created_at(value),
            format!("2027-01-02T03:04:05{fraction}+00:00")
        );
    }
}

pub(crate) fn parse_compile_time(input: &str) -> Option<String> {
    // Offsetless Saved timestamps can omit leading zeroes. Zoned stamps use
    // fixed-width RFC 3339 fields. Keep the original civil date and offset.
    static ZONED: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"(?i)^([0-9]{4})-([0-9]{2})-([0-9]{2})[T ]",
            r"([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,9})[0-9]*)?",
            r"(Z|[+−-](?:[01][0-9]|2[0-3]):[0-5][0-9])$"
        ))
        .unwrap()
    });
    static LOCAL: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(concat!(
            r"^([0-9]{1,4})-([0-9]{1,2})-([0-9]{1,2})\s+",
            r"([0-9]{1,2}):([0-9]{1,2}):([0-9]{1,2})(?:\.([0-9]{1,9})[0-9]*)?$"
        ))
        .unwrap()
    });
    let groups = ZONED.captures(input).or_else(|| LOCAL.captures(input))?;
    let date = Date::new(
        groups[1].parse().ok()?,
        groups[2].parse().ok()?,
        groups[3].parse().ok()?,
    )
    .ok()?;
    let part = |i: usize| groups[i].parse::<u8>().ok();
    let (h, m, s) = (part(4)?, part(5)?, part(6)?);
    // Keep an explicit leap second rather than clamping it to 59.
    if h > 23 || m > 59 || s > 60 {
        return None;
    }
    let mut stamp = format!("{date}T{h:02}:{m:02}:{s:02}");
    if let Some(value) = groups.get(7) {
        let digits = value.as_str().trim_end_matches('0');
        if !digits.is_empty() {
            let width = digits.len().div_ceil(3) * 3;
            stamp.push_str(&format!(".{digits:0<width$}"));
        }
    }
    let zone = groups.get(8).map_or("Z", |v| v.as_str());
    match zone {
        "Z" | "z" | "-00:00" | "−00:00" => stamp.push_str("+00:00"),
        _ => stamp.push_str(&zone.replace('−', "-")),
    }
    Some(stamp)
}
