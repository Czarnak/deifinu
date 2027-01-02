//! Shared SIMATIC property conversions, extracted from 28f639f without its renderer.
use serde_json::Value;

pub(crate) fn text(value: &Value) -> &str {
    value.as_str().unwrap_or("")
}

pub(crate) fn argb(color: &Value) -> Option<u32> {
    if let Some(n) = color.as_f64() {
        return (n.fract() == 0. && (i32::MIN as f64..=u32::MAX as f64).contains(&n))
            .then_some(n as i64 as u32);
    }
    let input = color.as_str()?.trim();
    if let Some(digits) = input
        .strip_prefix("0x")
        .or_else(|| input.strip_prefix("0X"))
        .or_else(|| input.strip_prefix('#'))
    {
        if !matches!(digits.len(), 6 | 8) || !digits.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        let value = u32::from_str_radix(digits, 16).ok()?;
        // CSS #RRGGBBAA and SIMATIC 0xAARRGGBB have opposite byte orders for alpha.
        return Some(if digits.len() == 6 {
            0xff000000 | value
        } else if input.starts_with('#') {
            value.rotate_right(8)
        } else {
            value
        });
    }
    if !input.starts_with('+')
        && let Ok(n) = input.parse::<i64>()
    {
        return (i64::from(i32::MIN)..=i64::from(u32::MAX))
            .contains(&n)
            .then_some(n as u32);
    }
    let mut parts = input.split_whitespace();
    let name = parts.next()?.to_ascii_lowercase();
    let rgb = match name.as_str() {
        "black" => 0x000000,
        "white" | "transparent" => 0xffffff,
        "red" => 0xff0000,
        "green" => 0x008000,
        "blue" => 0x0000ff,
        "yellow" => 0xffff00,
        "magenta" | "fuchsia" => 0xff00ff,
        "cyan" | "aqua" => 0x00ffff,
        "lime" => 0x00ff00,
        "orange" => 0xffa500,
        "gray" | "grey" => 0x808080,
        "silver" => 0xc0c0c0,
        "maroon" => 0x800000,
        "olive" => 0x808000,
        "purple" => 0x800080,
        "teal" => 0x008080,
        "navy" => 0x000080,
        "seagreen" => 0x2e8b57,
        "midnightblue" => 0x191970,
        "steelblue" => 0x4682b4,
        "beige" => 0xf5f5dc,
        _ => return None,
    };
    let alpha = if let Some(percent) = parts.next() {
        let digits = percent.strip_suffix('%')?;
        if parts.next().is_some()
            || digits.starts_with('.')
            || digits.ends_with('.')
            || !digits.bytes().all(|c| c.is_ascii_digit() || c == b'.')
        {
            return None;
        }
        let percent = digits.parse::<f64>().ok()?;
        if percent > 100. {
            return None;
        }
        (percent * 255. / 100.).round() as u32
    } else {
        255
    };
    Some(if name == "transparent" {
        rgb
    } else {
        alpha << 24 | rgb
    })
}

#[test]
fn accepts_signed_argb_and_named_colors_with_optional_opacity() {
    use serde_json::json;
    assert_eq!(argb(&json!(-65536)), Some(0xffff0000));
    assert_eq!(argb(&json!("0x80FF0099")), Some(0x80ff0099));
    assert_eq!(argb(&json!("#ff009980")), Some(0x80ff0099));
    assert_eq!(argb(&json!(" Blue ")), Some(0xff0000ff));
    assert_eq!(argb(&json!("White 0%")), Some(0x00ffffff));
    assert_eq!(argb(&json!("Red 50%")), Some(0x80ff0000));
    assert_eq!(argb(&json!("Red 101%")), None);
    assert_eq!(argb(&json!(4294967296u64)), None);
    assert_eq!(argb(&json!("constructor")), None);
}
