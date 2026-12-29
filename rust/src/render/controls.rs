//! Control geometry shared by SVG rendering and canvas interaction.
//! All pointer helpers take coordinates in root engineering pixels.
//! The caller decides which controls are writable and retains live state.
use super::{Hit, escaped, number, paint, text};
use serde_json::Value;
use std::fmt::{Result, Write};

pub(super) fn flag(value: &Value, fallback: bool) -> bool {
    let s = text(value).trim();
    if value == true || value == 1 || s == "1" || s.eq_ignore_ascii_case("true") {
        true
    } else if value == false || value == 0 || s == "0" || s.eq_ignore_ascii_case("false") {
        false
    } else {
        fallback
    }
}

pub fn toggle_on(p: &Value) -> bool {
    flag(&p["IsAlternateState"], false)
}

pub(super) fn switch(svg: &mut String, p: &Value, w: f64, h: f64) -> Result {
    let width = h.min(w / 2.);
    let x = if toggle_on(p) { 0. } else { w - width };
    let center = x + width / 2.;
    write!(
        svg,
        "<rect x='{x}' width='{width}' height='{h}' rx='5' fill='url(#switchShade)' stroke='#888991'/>"
    )?;
    for offset in [-4., 0., 4.] {
        write!(
            svg,
            "<path d='M {} {} v {}' stroke='#64656b' stroke-width='2'/>",
            center + offset,
            h * 0.36,
            h * 0.28
        )?;
    }
    Ok(())
}

pub(super) fn meter(svg: &mut String, p: &Value, w: f64, h: f64, slider: bool) -> Result {
    let source = &p["StraightScale"];
    let scale = Scale::new(p, w, h, slider);
    let Scale {
        horizontal,
        begin,
        end,
        divisions,
        start,
        stop,
        across,
        extent,
    } = scale;
    let xy = |axis, cross| scale.xy(axis, cross);
    let cap = if slider { 0. } else { 3. };
    let (x, y) = xy(start - cap, across);
    let (width, height) = xy(stop - start + cap * 2., extent);
    let background = if slider {
        paint("fill", &p["ScaleBackColor"], 0xffe6e6eb)
    } else {
        paint("fill", &p["ScaleForeColor"], 0xff64646a)
    };
    write!(
        svg,
        "<rect x='{x}' y='{y}' width='{width}' height='{height}' rx='4' {background} stroke='#f4f4f4' stroke-width='4'/>"
    )?;
    let value = scale.position(&p["ProcessValue"]);
    let origin = scale.position(&p["OriginValue"]);
    let (x, y) = xy(value.min(origin), across + 2.);
    let (width, height) = xy((value - origin).abs(), (extent - 4.).max(0.));
    let fill = paint("fill", &p["NormalRangeColor"], 0xff87be32);
    write!(
        svg,
        "<rect x='{x}' y='{y}' width='{width}' height='{height}' rx='2' {fill}/>"
    )?;
    if text(&p["BarMode"]).starts_with("Segmented") {
        for step in 1..divisions {
            let at = scale.axis(f64::from(step) / f64::from(divisions));
            let (x, y) = xy(at, across + 2.);
            let (dx, dy) = xy(0., (extent - 4.).max(0.));
            write!(
                svg,
                "<path d='M {x} {y} l {dx} {dy}' stroke='#323238' stroke-opacity='0.45'/>"
            )?;
        }
    }

    let mode = source["ScaleMode"].as_str().unwrap_or("Labels, Ticks");
    let ticks = paint("stroke", &source["TickColor"], 0xff404044);
    let labels = paint("fill", &source["LabelColor"], 0xff000000);
    let font = number(&source["LabelFont"]["Size"])
        .unwrap_or(14.)
        .clamp(1., 512.);
    let subdivisions = number(&source["SubDivisionCount"])
        .unwrap_or(5.)
        .clamp(1., 10.) as u32;
    let count = divisions * subdivisions;
    let edge = if slider {
        across + 5.
    } else {
        across + extent - 5.
    };
    let sign = if horizontal || !slider { -1. } else { 1. };
    for i in 0..=count {
        let major = i % subdivisions == 0;
        let fraction = f64::from(i) / f64::from(count);
        let at = scale.axis(fraction);
        let length = (extent / 3.).min(if major { 12. } else { 7. });
        if mode.contains("Ticks") {
            let (x, y) = xy(at, edge);
            let (dx, dy) = xy(0., sign * length);
            let width = if major { 1.5 } else { 1. };
            write!(
                svg,
                "<path d='M {x} {y} l {dx} {dy}' {ticks} stroke-width='{width}'/>"
            )?;
        }
        if major && mode.contains("Labels") {
            let (x, y, anchor) = if horizontal {
                (at, edge + 2. + font * 0.8, "middle")
            } else {
                (
                    edge + sign * (length + 2.),
                    at + font * 0.34,
                    if slider { "start" } else { "end" },
                )
            };
            let label = precision(begin + (end - begin) * fraction);
            write!(
                svg,
                "<text x='{x}' y='{y}' text-anchor='{anchor}' {labels} font-family='Arial, Liberation Sans, sans-serif' font-size='{font}'>{label}</text>"
            )?;
        }
    }
    if slider {
        let Thumb { x, y, rx, ry } = scale.thumb(p, w, h);
        let fill = paint("fill", &p["ThumbBackColor"], 0xffc0c0c0);
        let stroke = paint("stroke", &p["ThumbForeColor"], 0xffffffff);
        if p["ValuePosition"] == "RightOrBottom" {
            let d = if horizontal {
                format!("M {} {} l 6 -7 l 6 7 Z", x - 6., y - ry + 1.)
            } else {
                format!("M {} {} l -7 6 l 7 6 Z", x - rx + 1., y - 6.)
            };
            write!(svg, "<path d='{d}' fill='#dddde7'/>")?;
        }
        write!(
            svg,
            "<ellipse cx='{x}' cy='{y}' rx='{rx}' ry='{ry}' {fill}/><ellipse cx='{x}' cy='{y}' rx='{rx}' ry='{ry}' fill='url(#sliderShade)' stroke='#c5c6cd' stroke-width='3'/>"
        )?;
        for dir in [-1., 1.] {
            let delta = (if horizontal { rx } else { ry }) * 0.60 * dir;
            let arrow = if horizontal {
                format!(
                    "M {} {} l {} 5 l {} 5",
                    x + delta,
                    y - 5.,
                    5. * dir,
                    -5. * dir
                )
            } else {
                format!(
                    "M {} {} l 5 {} l 5 {}",
                    x - 5.,
                    y + delta,
                    5. * dir,
                    -5. * dir
                )
            };
            write!(
                svg,
                "<path d='{arrow}' fill='none' {stroke} stroke-width='2'/>"
            )?;
        }
        if flag(&p["ShowValue"], false) {
            let n = precision(number(&p["ProcessValue"]).unwrap_or(begin));
            write!(
                svg,
                "<text x='{x}' y='{}' fill='#b2ec92' text-anchor='middle' font-family='Arial, Liberation Sans, sans-serif' font-size='16' font-weight='700'>{n}</text>",
                y + 5.
            )?;
        }
    }
    Ok(())
}

pub(super) fn checkboxes(svg: &mut String, p: &Value, w: f64, h: f64) -> Result {
    let pad = border(p);
    let width = w - 2. * pad;
    let step = row_height(p);
    if width <= 0. {
        return Ok(());
    }
    let color = paint("fill", &p["ForeColor"], 0xff000000);
    let selector = text(&p["SelectorPosition"]).to_ascii_lowercase();
    for (index, (_, choice)) in choices(p).enumerate() {
        let y = pad + index as f64 * step;
        let height = step.min(h - pad - y);
        if height <= 0. {
            break;
        }
        if svg.len() > 32 * 1024 * 1024 {
            return Err(std::fmt::Error);
        }
        let label = text(&choice["Text"]);
        let mid = step * 0.5;
        let (mark, x, anchor) = match selector.as_str() {
            "right" => (width - 23., 5., "start"),
            "center" => {
                let x = ((width - 23. - label.chars().count() as f64 * 7.) * 0.5).max(5.);
                (x, x + 23., "start")
            }
            "stretch" => (5., width - 5., "end"),
            _ => (5., 28., "start"),
        };
        write!(
            svg,
            "<svg x='{pad}' y='{y}' width='{width}' height='{height}' overflow='hidden'><text x='{x}' y='{}' text-anchor='{anchor}' font-size='14' font-family='Arial, Liberation Sans, sans-serif' {color}>{}</text>",
            mid + 5.,
            escaped(label)
        )?;
        write!(
            svg,
            "<g transform='translate({mark} {})'><rect width='18' height='18' rx='3' stroke='#797b84' fill='url(#checkShade)'/>",
            mid - 9.
        )?;
        if flag(&choice["IsSelected"], false) {
            svg.push_str(
                "<path d='M 4 9 L 8 13 L 14 5' stroke='#292a31' stroke-width='2.5' fill='none'/>",
            );
        }
        svg.push_str("</g></svg>");
    }
    Ok(())
}

pub(super) const PAINTS:&str = "<defs>
<linearGradient id='sliderShade'><stop stop-color='#f4f4fa' stop-opacity='.1'/><stop offset='.8' stop-color='#242830' stop-opacity='.94'/></linearGradient>
<linearGradient id='checkShade' x2='0' y2='1'><stop stop-color='#e9e9ee'/><stop offset='1' stop-color='#a9aab3'/></linearGradient>
<linearGradient id='switchShade' x2='0' y2='1'><stop stop-color='#f7f7fa'/><stop offset='.48' stop-color='#acadb4'/><stop offset='.60' stop-color='#acadb4'/><stop offset='1' stop-color='#888991'/></linearGradient>
<radialGradient id='dialShade'><stop stop-color='#fff' stop-opacity='.3'/><stop offset='.58' stop-color='#fff' stop-opacity='0'/><stop offset='1' stop-color='#050608' stop-opacity='.8'/></radialGradient>
</defs>";

pub(super) fn clock(
    svg: &mut String,
    p: &Value,
    w: f64,
    h: f64,
    now: chrono::NaiveDateTime,
    language: &str,
) -> Result {
    use chrono::Timelike;
    let font = number(&p["DialLabelFont"]["Size"])
        .unwrap_or(22.)
        .clamp(1., 512.);
    let fill = paint("fill", &p["DialBackColor"], 0xff64646a);
    let ticks = paint("stroke", &p["DialTickColor"], 0xfff4f4f4);
    let labels = paint("fill", &p["DialLabelColor"], 0xfff4f4f4);
    let mode = p["DialMode"].as_str().unwrap_or("Labels, Ticks");
    write!(
        svg,
        "<g transform='translate({} {}) scale({})'><circle r='157' {fill} stroke='#96989c' stroke-width='6'/><circle r='154' fill='url(#dialShade)'/>",
        w / 2.,
        h / 2.,
        w.min(h) / 320.
    )?;
    if mode.contains("Ticks") {
        for i in 0..60 {
            let length = if i % 5 == 0 { 12 } else { 6 };
            write!(
                svg,
                "<path d='M 0 -149 v {length}' transform='rotate({})' {ticks} stroke-width='2'/>",
                i * 6
            )?;
        }
    }
    if mode.contains("Labels") {
        for i in 1..=12 {
            let (sin, cos) = (f64::from(i) * std::f64::consts::PI / 6.).sin_cos();
            write!(
                svg,
                "<text x='{}' y='{}' {labels} text-anchor='middle' font-size='{font}' font-family='Arial, Liberation Sans, sans-serif'>{i}</text>",
                sin * 124.,
                font * 0.34 - cos * 124.
            )?;
        }
    }
    if flag(&p["ShowDate"], false) {
        let pattern = match language {
            "en-US" | "en" => "%-m/%-d/%Y",
            "pl-PL" | "pl" => "%d.%m.%Y",
            "de-DE" | "de" => "%-d.%-m.%Y",
            "es-ES" | "es" => "%-d/%-m/%Y",
            "fr-FR" | "fr" | "it-IT" | "it" | "en-GB" => "%d/%m/%Y",
            _ => "%Y-%m-%d",
        };
        write!(
            svg,
            "<text x='0' y='49' {labels} text-anchor='middle' font-size='{}' font-family='Arial, Liberation Sans, sans-serif'>{}</text>",
            (font * 0.58).max(1.),
            now.format(pattern)
        )?;
    }
    let hours = f64::from(now.hour() % 12) + f64::from(now.minute()) / 60.;
    let minutes = f64::from(now.minute()) + f64::from(now.second()) / 60.;
    let mut hands = false;
    for (key, angle, length, width) in [
        ("ShowHours", hours * 30., 76, 7),
        ("ShowMinutes", minutes * 6., 108, 5),
        ("ShowSeconds", f64::from(now.second()) * 6., 116, 2),
    ] {
        if flag(&p[key], key != "ShowSeconds") {
            hands = true;
            write!(
                svg,
                "<path transform='rotate({angle})' d='M 0 14 V -{length}' stroke='#38b8ec' stroke-width='{width}' stroke-linecap='round'/>"
            )?;
        }
    }
    if hands {
        svg.push_str("<circle r='8' fill='#32b5ec'/>");
    }
    svg.push_str("</g>");
    Ok(())
}

struct Scale {
    horizontal: bool,
    begin: f64,
    end: f64,
    divisions: u32,
    start: f64,
    stop: f64,
    across: f64,
    extent: f64,
}

impl Scale {
    fn new(p: &Value, w: f64, h: f64, slider: bool) -> Self {
        let source = &p["StraightScale"];
        let horizontal = source["Orientation"] == "Horizontal";
        let (length, depth) = if horizontal { (w, h) } else { (h, w) };
        let begin = number(&source["BeginValue"]).unwrap_or(0.);
        let end = number(&source["EndValue"]).unwrap_or(50.);
        let (begin, end) = if begin == end || !(end - begin).is_finite() {
            (0., 50.)
        } else {
            (begin, end)
        };
        Self {
            horizontal,
            begin,
            end,
            divisions: number(&source["DivisionCount"])
                .unwrap_or(5.)
                .clamp(1., 20.) as u32,
            start: length * if slider { 0.15 } else { 0.03 },
            stop: length * if slider { 0.84 } else { 0.97 },
            across: if slider { 4. } else { depth * 0.19 },
            extent: (depth * if slider { 0.46 } else { 0.625 }).max(1.),
        }
    }

    fn axis(&self, ratio: f64) -> f64 {
        let distance = (self.stop - self.start) * ratio;
        if self.horizontal {
            self.start + distance
        } else {
            self.stop - distance
        }
    }

    fn position(&self, v: &Value) -> f64 {
        self.axis(
            ((number(v).unwrap_or(self.begin) - self.begin) / (self.end - self.begin))
                .clamp(0., 1.),
        )
    }

    fn xy(&self, axis: f64, cross: f64) -> (f64, f64) {
        if self.horizontal {
            (axis, cross)
        } else {
            (cross, axis)
        }
    }

    fn thumb(&self, p: &Value, w: f64, h: f64) -> Thumb {
        let (length, depth) = self.xy(w, h);
        let at_end = p["ValuePosition"] == "RightOrBottom";
        let fraction = match (self.horizontal, at_end) {
            (true, true) => 0.5,
            (true, false) => 0.,
            (false, true) => 0.45,
            (false, false) => 0.12,
        };
        let radius = (length * 0.135).min(43.);
        let cross = (depth * 0.35).min(52.5);
        let (x, y) = self.xy(
            self.position(&p["ProcessValue"]),
            self.across + self.extent * fraction + cross,
        );
        let (rx, ry) = self.xy(radius, cross);
        Thumb { x, y, rx, ry }
    }
}

struct Thumb {
    x: f64,
    y: f64,
    rx: f64,
    ry: f64,
}

fn slider(hit: &Hit) -> Option<Scale> {
    let (w, h) = hit.native_size()?;
    (hit.kind == "HmiSlider" && hit.operable).then(|| Scale::new(&hit.properties, w, h, true))
}

/// Return the pointer's offset from the displayed thumb, so dragging at
/// the edge of the thumb does not cause a jump in the process value.
pub fn slider_grab(hit: &Hit, x: f64, y: f64) -> Option<f64> {
    let scale = slider(hit)?;
    let (w, h) = hit.native_size()?;
    let thumb = scale.thumb(&hit.properties, w, h);
    let (x, y) = hit.item_point(x, y)?;
    let (dx, dy) = (x - thumb.x, y - thumb.y);
    ((dx / thumb.rx).hypot(dy / thumb.ry) <= 1.).then_some(scale.xy(dx, dy).0)
}

fn precision(n: f64) -> f64 {
    format!("{n:.9e}")
        .parse::<f64>()
        .ok()
        .filter(|v| v.is_finite())
        .unwrap_or(n)
}

pub fn slider_drag(hit: &Hit, x: f64, y: f64, offset: f64) -> Option<f64> {
    let s = slider(hit)?;
    let (x, y) = hit.item_point(x, y)?;
    let axis = s.xy(x, y).0 - offset;
    if !axis.is_finite() {
        return None;
    }
    let ratio = if s.horizontal {
        axis - s.start
    } else {
        s.stop - axis
    } / (s.stop - s.start);
    let n = s.begin + ratio.clamp(0., 1.) * (s.end - s.begin);
    let rounded = if s.begin.fract() == 0. && s.end.fract() == 0. {
        (n + 0.5).floor()
    } else {
        precision(n)
    };
    Some(rounded.clamp(s.begin.min(s.end), s.begin.max(s.end)))
}

pub fn slider_key(hit: &Hit, key: &str) -> Option<f64> {
    slider_key_from(hit, key, &hit.properties["ProcessValue"])
}

/// Successive key events can arrive before the next scene evaluation.
pub fn slider_key_from(hit: &Hit, key: &str, current: &Value) -> Option<f64> {
    let s = slider(hit)?;
    let (low, high) = (s.begin.min(s.end), s.begin.max(s.end));
    let step = ((high - low) / f64::from(s.divisions)).min(1.);
    let value = number(current).unwrap_or(s.begin);
    Some(match key {
        "Home" => low,
        "End" => high,
        "Up" | "Right" | "ArrowUp" | "ArrowRight" => (value + step).clamp(low, high),
        "Down" | "Left" | "ArrowDown" | "ArrowLeft" => (value - step).clamp(low, high),
        _ => return None,
    })
}

fn choices(p: &Value) -> impl Iterator<Item = (&String, &Value)> {
    p["SelectionItems"]
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(_, part)| part["ObjectType"] == "HmiSelectionItemPart")
}

fn row_height(p: &Value) -> f64 {
    number(&p["SelectionItemHeight"])
        .filter(|n| *n > 0.)
        .unwrap_or(28.)
}

fn border(p: &Value) -> f64 {
    number(&p["BorderWidth"]).unwrap_or(1.).max(0.)
}

pub fn checkbox_keys(hit: &Hit) -> Vec<String> {
    if hit.kind != "HmiCheckBoxGroup" {
        return Vec::new();
    }
    choices(&hit.properties)
        .map(|(key, _)| key.clone())
        .collect()
}

pub fn checkbox_on(hit: &Hit, key: &str) -> Option<bool> {
    let part = &hit.properties["SelectionItems"][key];
    (hit.kind == "HmiCheckBoxGroup" && part["ObjectType"] == "HmiSelectionItemPart")
        .then(|| flag(&part["IsSelected"], false))
}

pub fn checkbox_at(hit: &Hit, x: f64, y: f64) -> Option<String> {
    if hit.kind != "HmiCheckBoxGroup" || !hit.operable {
        return None;
    }
    let (x, y) = hit.item_point(x, y)?;
    let (w, h) = hit.native_size()?;
    let p = &hit.properties;
    let pad = border(p);
    if !(pad..w - pad).contains(&x) || !(pad..h - pad).contains(&y) {
        return None;
    }
    let index = ((y - pad) / row_height(p)).floor() as usize;
    choices(p).nth(index).map(|(key, _)| key.clone())
}
