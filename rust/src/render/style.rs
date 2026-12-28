//! VCI omits properties equal to the PC Runtime defaults. Compiled
//! faceplates use their own style values and the viewer's neutral defaults.
use super::{Canvas, number};
use anyhow::Result;
use serde_json::Value;
use std::fmt::Write;

pub fn argb(color: &Value) -> Option<u32> {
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

pub(super) fn paint(key: &str, color: &Value, default: u32) -> String {
    color_attr(key, argb(color).unwrap_or(default))
}

fn color_attr(key: &str, n: u32) -> String {
    format!(
        "{key}='#{:06x}' {key}-opacity='{}'",
        n & 0xffffff,
        (n >> 24) as f32 / 255.
    )
}

// Mirrors web/src/render/defaults/measured.ts and the editor's PC Runtime catalogue.
fn area_defaults(kind: &str, screen: bool) -> (u32, u32, f64) {
    match kind {
        "HmiRectangle"
        | "HmiRoundedRectangle"
        | "HmiCircle"
        | "HmiEllipse"
        | "HmiCircleSegment"
        | "HmiEllipseSegment"
        | "HmiPolygon"
            if screen =>
        {
            (0xffc8cdd7, 0xff7d7d85, 1.)
        }
        "HmiGraphicView" if screen => (0xffc8cdd7, 0, 0.),
        "HmiButton" | "HmiSymbolicIOField" | "HmiCheckBoxGroup" if screen => {
            (0xfff2f4ff, 0xff64646a, 1.)
        }
        "HmiIOField" if screen => (0xffffffff, 0xff64646a, 1.),
        "HmiToggleSwitch" => (0xfff2f4ff, 0x8064646a, 1.),
        "HmiBar" | "HmiSlider" | "HmiClock" => (0, 0, 1.),
        "HmiTextItem" | "HmiTextBox" | "HmiGraphicView" => (0, 0xff64646a, 0.),
        "HmiButton" => (0xfff3f4f6, 0xff9ca3af, 1.),
        "HmiIOField" | "HmiSymbolicIOField" => (0xffffffff, 0xff9ca3af, 1.),
        _ => (0, 0xff9ca3af, 1.),
    }
}

/// Enumerations in VCI can be qualified names, while compiled records
/// generally carry a numeric code.
pub(super) fn variant(value: &Value) -> String {
    match value {
        Value::String(s) => {
            let name = s.trim();
            name.rsplit_once('.')
                .filter(|(_, suffix)| suffix.starts_with(|c: char| c.is_ascii_alphabetic()))
                .map_or(name, |(_, suffix)| suffix)
                .to_ascii_lowercase()
        }
        Value::Number(n) => n
            .as_f64()
            .map(|value| value.to_string())
            .unwrap_or_default(),
        _ => String::new(),
    }
}

fn stop(svg: &mut String, offset: f32, color: u32) -> Result<()> {
    write!(
        svg,
        "<stop offset='{offset}' stop-color='#{:06x}' stop-opacity='{}'/>",
        color & 0xffffff,
        (color >> 24) as f32 / 255.
    )?;
    Ok(())
}

pub(super) fn background(
    canvas: &mut Canvas,
    props: &Value,
    base: u32,
    alternate: u32,
) -> Result<String> {
    let pattern = variant(&props["BackFillPattern"]);
    let fill = argb(&props["BackColor"]).unwrap_or(base);
    let id = canvas.remaining;
    let svg = &mut canvas.svg;
    let gradient = match pattern.as_str() {
        "1048576" | "gradienthorizontal" => Some((0, 0, 1, 0, false)),
        "1048577" | "gradientvertical" => Some((0, 0, 0, 1, false)),
        "1048578" | "gradientforwarddiagonal" => Some((0, 1, 1, 0, false)),
        "1048579" | "gradientbackwarddiagonal" => Some((0, 0, 1, 1, false)),
        "1048832" | "gradienthorizontaltricolor" => Some((0, 0, 1, 0, true)),
        "1048833" | "gradientverticaltricolor" => Some((0, 0, 0, 1, true)),
        "1048834" | "gradientforwarddiagonaltricolor" => Some((0, 1, 1, 0, true)),
        "1048835" | "gradientbackwarddiagonaltricolor" => Some((0, 0, 1, 1, true)),
        _ => None,
    };
    if let Some((x1, y1, x2, y2, three)) = gradient {
        let middle = argb(&props["AlternateBackColor"]).unwrap_or(alternate);
        write!(
            svg,
            "<defs><linearGradient id='area{id}' x1='{x1}' y1='{y1}' x2='{x2}' y2='{y2}'>"
        )?;
        stop(svg, 0., fill)?;
        if three {
            stop(svg, 0.5, middle)?;
            stop(
                svg,
                1.,
                argb(&props["ThirdBackColor"]).unwrap_or(0xfff8fafc),
            )?;
        } else {
            stop(svg, 1., middle)?;
        }
        svg.push_str("</linearGradient></defs>");
    } else {
        const UP: &str = "M0 6L6 0 M0 0L0.5 -0.5 M6 6L6.5 5.5";
        const DOWN: &str = "M0 0L6 6 M0 6L0.5 6.5 M6 0L6.5 0.5";
        let paths = match pattern.as_str() {
            "65536" | "transparent" => return Ok("fill='none'".into()),
            "131072" | "horizontal" => "M0 3H6",
            "131073" | "vertical" => "M3 0V6",
            "131074" | "forwarddiagonal" => UP,
            "131075" | "backwarddiagonal" => DOWN,
            "131076" | "cross" => "M0 3H6 M3 0V6",
            "131077" | "diagonalcross" => &format!("{UP} {DOWN}"),
            _ => return Ok(color_attr("fill", fill)),
        };
        if !super::pattern_fits(canvas.scale, 6., 6.) {
            return Ok(color_attr("fill", fill));
        }
        let base = color_attr("fill", fill);
        let stroke = paint("stroke", &props["AlternateBackColor"], alternate);
        write!(
            svg,
            "<defs><pattern id='area{id}' width='6' height='6' patternUnits='userSpaceOnUse'><rect width='6' height='6' {base}/><path d='{paths}' fill='none' {stroke}/></pattern></defs>"
        )?;
    }
    Ok(format!("fill='url(#area{id})'"))
}

pub(super) fn area(
    canvas: &mut Canvas,
    kind: &str,
    props: &Value,
    screen: bool,
) -> Result<(String, String, f64)> {
    let (fill, stroke, width) = area_defaults(kind, screen);
    let active = kind == "HmiToggleSwitch" && super::controls::toggle_on(props);
    let alternate = match kind {
        _ if !screen => 0xffd1d5db,
        "HmiButton" | "HmiIOField" | "HmiTextBox" => 0xff808080,
        "HmiSymbolicIOField" => 0xffe6e6eb,
        _ => 0xff00ff00,
    };
    Ok((
        if active {
            paint("fill", &props["AlternateBackColor"], 0xffe6e6eb)
        } else {
            background(canvas, props, fill, alternate)?
        },
        paint("stroke", &props["BorderColor"], stroke),
        // A graphic paints only its background and image. Imported
        // BorderWidth sometimes survives from a generic item template.
        if kind == "HmiGraphicView" {
            0.
        } else {
            number(&props["BorderWidth"])
                .unwrap_or(width)
                .clamp(0., 1e6)
        },
    ))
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
