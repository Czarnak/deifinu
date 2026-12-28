//! Text metrics, wrapping and alignment in engineering pixels.
use super::{FONTS, escaped, number, paint, style::variant, text};
use anyhow::{Result, ensure};
use resvg::usvg::fontdb::{Family, Query, Style, Weight};
use serde_json::Value;
use std::fmt::Write;

struct Font<'a> {
    family: &'a str,
    size: f64,
    weight: u16,
    italic: bool,
    decoration: &'static str,
}

impl<'a> Font<'a> {
    fn read(value: &'a Value) -> Self {
        let mut fields = text(value.get("Description").unwrap_or(value))
            .split(';')
            .map(str::trim);
        let family = fields
            .next()
            .filter(|s| !s.is_empty() && s.len() <= 256)
            .unwrap_or("Siemens Sans");
        let size = fields
            .next()
            .and_then(|s| s.parse::<f64>().ok())
            .filter(|n| n.is_finite() && *n > 0.)
            .unwrap_or(14.)
            .clamp(4., 512.);
        let enabled =
            |s: Option<&str>| s.is_some_and(|s| s == "1" || s.eq_ignore_ascii_case("true"));
        let italic = enabled(fields.next());
        let decoration = match (enabled(fields.next()), enabled(fields.next())) {
            (true, true) => "underline line-through",
            (true, false) => "underline",
            (false, true) => "line-through",
            _ => "none",
        };
        let weight = if fields
            .next()
            .and_then(|s| s.parse::<u16>().ok())
            .is_some_and(|n| n >= 600)
        {
            700
        } else {
            400
        };
        Self {
            family,
            size,
            weight,
            italic,
            decoration,
        }
    }

    fn lines(
        &self,
        label: &str,
        width: f64,
        height: f64,
        wrap: bool,
        trim: bool,
        unit: Option<&str>,
    ) -> (Vec<String>, f64) {
        let max_lines = if trim {
            (height / (self.size * 1.2)).floor().max(1.) as usize
        } else {
            usize::MAX
        };
        let make_lines = |face: Option<ttf_parser::Face<'_>>| {
            let advance = |c| {
                let fraction = face.as_ref().and_then(|font| {
                    let units = font.glyph_hor_advance(font.glyph_index(c)?)?;
                    Some(f64::from(units) / f64::from(font.units_per_em()))
                });
                fraction.unwrap_or(0.55) * self.size
            };
            // Input fields reserve the unit's own width and a 0.3 em gap.
            // Center and right alignment apply to the remaining text box.
            let reserved = unit.map_or(0., |s| {
                s.chars().map(advance).sum::<f64>() + self.size * 0.3
            });
            let remaining = (width - reserved).max(0.);
            (
                layout(label, remaining, wrap, max_lines, advance),
                remaining,
            )
        };
        // Most labels preserve explicit line breaks with no wrap or ellipsis.
        // Look up glyph advances only if we actually need to measure a line.
        if (wrap || trim || unit.is_some())
            && let Some(id) = FONTS.query(&Query {
                families: &[
                    Family::Name(self.family),
                    Family::Name("Siemens Sans"),
                    Family::Name("Arial"),
                    Family::Name("Liberation Sans"),
                    Family::Name("DejaVu Sans"),
                    Family::SansSerif,
                ],
                weight: Weight(self.weight),
                style: if self.italic {
                    Style::Italic
                } else {
                    Style::Normal
                },
                ..Default::default()
            })
            && let Some(lines) = FONTS.with_face_data(id, |bytes, index| {
                make_lines(ttf_parser::Face::parse(bytes, index).ok())
            })
        {
            return lines;
        }
        make_lines(None)
    }
}

const LINE_LIMIT: usize = 4096;

fn layout(
    label: &str,
    width: f64,
    wrap: bool,
    max_lines: usize,
    advance: impl Fn(char) -> f64,
) -> Vec<String> {
    let mut lines = Vec::new();
    for paragraph in label.split('\n') {
        let mut rest = paragraph;
        while wrap && !rest.is_empty() {
            let mut used = 0.;
            let mut boundary = None;
            let mut cut = None;
            for (i, c) in rest.char_indices() {
                used += advance(c);
                if used > width && i > 0 {
                    cut = Some(boundary.unwrap_or(i));
                    break;
                }
                if c.is_whitespace() {
                    boundary = Some(i + c.len_utf8());
                }
            }
            let Some(i) = cut else {
                break;
            };
            lines.push(rest[..i].trim_end().to_owned());
            rest = rest[i..].trim_start();
            if lines.len() > max_lines.min(LINE_LIMIT) {
                break;
            }
        }
        if lines.len() > max_lines.min(LINE_LIMIT) {
            break;
        }
        lines.push(rest.to_owned());
    }
    let clipped = lines.len() > max_lines;
    lines.truncate(max_lines);
    if max_lines != usize::MAX {
        let count = lines.len();
        for (i, line) in lines.iter_mut().enumerate() {
            let mut used: f64 = line.chars().map(&advance).sum();
            if used > width || (clipped && i + 1 == count) {
                used += advance('…');
                while used > width
                    && let Some(c) = line.pop()
                {
                    used -= advance(c);
                }
                line.push('…');
            }
        }
    }
    lines
}

pub(super) fn draw(
    svg: &mut String,
    label: &str,
    unit: Option<&str>,
    p: &Value,
    kind: &str,
    (w, h): (f64, f64),
    screen: bool,
) -> Result<()> {
    ensure!(
        label.len() + unit.map_or(0, str::len) <= 256 * 1024,
        "Label too large to render"
    );
    let field = |k: &str| p.get(k).unwrap_or(&p["Content"][k]);
    let mut font = Font::read(super::typed(p, "Font"));
    font.italic = super::controls::flag(&p["Font.Italic"], font.italic);
    let default = match kind {
        "HmiButton" | "HmiIOField" if !screen => [2., 4., 2., 4.],
        "HmiButton" | "HmiIOField" | "HmiTextBox" if screen => [2.; 4],
        "HmiSymbolicIOField" if screen => [8.; 4],
        _ => [0.; 4],
    };
    let [top, right, bottom, left] = std::array::from_fn(|i| {
        number(&p["Padding"][["Top", "Right", "Bottom", "Left"][i]])
            .filter(|n| *n >= 0.)
            .unwrap_or(default[i])
            .min(1e6)
    });
    let width = (w - left - right).max(0.);
    let height = (h - top - bottom).max(0.);
    let wrap = matches!(variant(field("TextWrapping")).as_str(), "1" | "wordwrap");
    let trim = matches!(
        variant(field("TextTrimming")).as_str(),
        "1" | "characterellipsis"
    );
    let multiline = p
        .get("Multiline")
        .or_else(|| p.get("MultiLine"))
        .unwrap_or(&p["Content"]["Multiline"]);
    let multiline = match multiline {
        Value::Bool(v) => *v,
        _ => match variant(multiline).as_str() {
            "true" | "1" => true,
            "false" | "0" => false,
            _ => kind != "HmiIOField",
        },
    };
    let label = if multiline {
        label.replace("\r\n", "\n").replace('\r', "\n")
    } else {
        label.split_whitespace().collect::<Vec<_>>().join(" ")
    };
    let input = unit.is_some();
    let (lines, width) = font.lines(&label, width, height, wrap && !input, trim && !input, unit);
    ensure!(lines.len() <= LINE_LIMIT, "Too many lines in label");
    let line_height = font.size * 1.2;
    let space = height - lines.len() as f64 * line_height;
    let align = field("HorizontalTextAlignment");
    let (anchor, x) = match variant(align).as_str() {
        "0" | "left" => ("start", left),
        "2" | "right" => ("end", left + width),
        "1" | "center" | "3" | "stretch" => ("middle", left + width * 0.5),
        _ if kind == "HmiSymbolicIOField"
            || (!screen
                && !align.is_null()
                && matches!(kind, "HmiTextItem" | "HmiTextBox" | "HmiIOField")) =>
        {
            ("start", left)
        }
        _ => ("middle", left + width * 0.5),
    };
    let offset = match variant(field("VerticalTextAlignment")).as_str() {
        "0" | "top" => 0.,
        "2" | "bottom" => space,
        _ => space * 0.5,
    };
    let mut y = top + offset + line_height * 0.5 + font.size * 0.34;
    let color = paint("fill", &p["ForeColor"], 0xff000000);
    let italic = if font.italic { "italic" } else { "normal" };
    if trim && !input {
        write!(svg, "<svg width='{w}' height='{h}' overflow='hidden'>")?;
    }
    write!(
        svg,
        "<g text-anchor='{anchor}' {color} font-size='{}' font-weight='{}' font-style='{italic}' font-family='{}, Siemens Sans, Arial, Liberation Sans, DejaVu Sans, sans-serif'>",
        font.size,
        font.weight,
        escaped(font.family)
    )?;
    if let Some(unit) = unit {
        write!(
            svg,
            "<text x='{}' y='{y}' text-anchor='end' text-decoration='{}'>{}</text>",
            w - right,
            font.decoration,
            escaped(unit)
        )?;
        write!(
            svg,
            "<svg x='{left}' width='{width}' height='{h}' overflow='hidden'>"
        )?;
    }
    let x = if input { x - left } else { x };
    for line in lines {
        if !line.is_empty() {
            write!(
                svg,
                "<text x='{x}' y='{y}' xml:space='preserve' text-decoration='{}'>{}</text>",
                font.decoration,
                escaped(&line)
            )?;
        }
        y += line_height;
    }
    if input {
        svg.push_str("</svg>");
    }
    svg.push_str("</g>");
    if trim && !input {
        svg.push_str("</svg>");
    }
    Ok(())
}

#[test]
fn wraps_at_words_and_trims_overflow_without_splitting_utf8() {
    let advance = |_: char| 1.;
    assert_eq!(
        layout("21 °C normal", 6., true, 3, advance),
        ["21 °C", "normal"]
    );
    assert_eq!(layout("水温度\n21 °C", 4., false, 1, advance), ["水温度…"]);
    assert_eq!(layout("abcdefgh", 4., true, 1, advance), ["abc…"]);
    assert_eq!(layout("wxyz", 2., false, 1, advance), ["w…"]);
}

#[test]
fn compiled_content_alignment_padding_and_font_styles_are_applied() {
    let p = serde_json::json!({"Font":{"Description":"Family & Style;20;1;1;1;600"},
        "Content":{"HorizontalTextAlignment":2,"VerticalTextAlignment":"Top"},
        "Padding":{"Top":5,"Right":7}});
    let mut svg = String::new();
    draw(
        &mut svg,
        "A & B\r\n<C>",
        None,
        &p,
        "HmiTextBox",
        (100., 60.),
        false,
    )
    .unwrap();
    assert!(svg.contains("Family &amp; Style") && svg.contains("font-style='italic'"));
    assert!(
        svg.contains("font-weight='700'")
            && svg.contains("text-decoration='underline line-through'")
    );
    assert!(svg.contains("text-anchor='end'") && svg.contains("x='93' y='23.8'"));
    assert_eq!(svg.matches("<text ").count(), 2);
    assert!(svg.contains("A &amp; B") && svg.contains("&lt;C&gt;"));
}

#[test]
fn dynamic_italic_can_override_the_localized_font_in_either_direction() {
    for active in [true, false] {
        let p = serde_json::json!({"Font":format!("Arial;14;{};0;0;400",u8::from(!active)),
            "Font.Italic":active,"HorizontalTextAlignment":"Unknown"});
        let mut svg = String::new();
        draw(
            &mut svg,
            "Value",
            None,
            &p,
            "HmiTextBox",
            (100., 40.),
            false,
        )
        .unwrap();
        assert_eq!(svg.contains("font-style='italic'"), active);
        assert!(svg.contains("text-anchor='start'"));
    }
}
