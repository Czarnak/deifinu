//! Static controls for the engineering preview. Values come from the same
//! resolved properties as the other screen objects; no writes are performed.
use super::{number, paint, text};
use serde_json::Value;
use std::fmt::{Result, Write};

fn flag(value: &Value, fallback: bool) -> bool {
    if value.is_null() {
        return fallback;
    }
    value == true || value == 1 || text(value) == "1" || text(value).eq_ignore_ascii_case("true")
}

pub(super) fn toggle_on(p: &Value) -> bool {
    flag(&p["IsAlternateState"], false)
}

pub(super) fn switch(svg: &mut String, p: &Value, w: f64, h: f64) -> Result {
    let width = h.min(w / 2.);
    let x = if toggle_on(p) { 0. } else { w - width };
    let center = x + width / 2.;
    write!(
        svg,
        "<rect x='{x}' width='{width}' height='{h}' rx='5' fill='#acadb4' stroke='#888991'/>"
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
    let scale = &p["StraightScale"];
    let horizontal = scale["Orientation"] == "Horizontal";
    let (length, depth) = if horizontal { (w, h) } else { (h, w) };
    let from = number(&scale["BeginValue"]).unwrap_or(0.);
    let to = number(&scale["EndValue"]).unwrap_or(50.);
    let (from, to) = if from == to || !(to - from).is_finite() {
        (0., 50.)
    } else {
        (from, to)
    };
    let ratio = |v: &Value| ((number(v).unwrap_or(from) - from) / (to - from)).clamp(0., 1.);
    let (start, end, across, extent) = if slider {
        (length * 0.15, length * 0.84, 4., depth * 0.46)
    } else {
        (length * 0.03, length * 0.97, depth * 0.19, depth * 0.625)
    };
    let position = |fraction: f64| {
        if horizontal {
            start + (end - start) * fraction
        } else {
            end - (end - start) * fraction
        }
    };
    let xy = |axis: f64, cross: f64| {
        if horizontal {
            (axis, cross)
        } else {
            (cross, axis)
        }
    };
    let (x, y) = xy(start, across);
    let (width, height) = xy(end - start, extent);
    let background = if slider {
        paint("fill", &p["ScaleBackColor"], 0xffe6e6eb)
    } else {
        paint("fill", &p["ScaleForeColor"], 0xff64646a)
    };
    write!(
        svg,
        "<rect x='{x}' y='{y}' width='{width}' height='{height}' rx='4' {background} stroke='#f4f4f4' stroke-width='4'/>"
    )?;
    let value = position(ratio(&p["ProcessValue"]));
    let origin = position(ratio(&p["OriginValue"]));
    let (x, y) = xy(value.min(origin), across + 2.);
    let (width, height) = xy((value - origin).abs(), (extent - 4.).max(0.));
    let fill = paint("fill", &p["NormalRangeColor"], 0xff87be32);
    write!(
        svg,
        "<rect x='{x}' y='{y}' width='{width}' height='{height}' rx='2' {fill}/>"
    )?;

    let mode = scale["ScaleMode"].as_str().unwrap_or("Labels, Ticks");
    let ticks = paint("stroke", &scale["TickColor"], 0xff404044);
    let labels = paint("fill", &scale["LabelColor"], 0xff000000);
    let divisions = number(&scale["DivisionCount"]).unwrap_or(5.).clamp(1., 20.) as u32;
    let subdivisions = number(&scale["SubDivisionCount"])
        .unwrap_or(5.)
        .clamp(1., 10.) as u32;
    let count = divisions * subdivisions;
    let edge = if slider {
        across + extent - 5.
    } else {
        across + 5.
    };
    let sign = if slider { -1. } else { 1. };
    for i in 0..=count {
        let major = i % subdivisions == 0;
        let fraction = f64::from(i) / f64::from(count);
        let at = position(fraction);
        if mode.contains("Ticks") {
            let (x, y) = xy(at, edge);
            let (dx, dy) = xy(0., sign * if major { 9. } else { 5. });
            write!(svg, "<path d='M {x} {y} l {dx} {dy}' {ticks}/>")?;
        }
        if major && mode.contains("Labels") {
            let (x, y) = xy(at, edge + sign * 17.);
            let anchor = if horizontal {
                "middle"
            } else if slider {
                "end"
            } else {
                "start"
            };
            let label = from + (to - from) * fraction;
            write!(
                svg,
                "<text x='{x}' y='{}' text-anchor='{anchor}' {labels} font-family='Arial, Liberation Sans, sans-serif' font-size='12'>{label}</text>",
                y + 4.
            )?;
        }
    }

    if slider {
        let fill = paint("fill", &p["ThumbBackColor"], 0xffc0c0c0);
        let (x, y) = xy(value, depth * 0.38);
        let (rx, ry) = xy((length * 0.135).min(43.), (depth * 0.35).min(52.5));
        write!(
            svg,
            "<ellipse cx='{x}' cy='{y}' rx='{rx}' ry='{ry}' {fill} stroke='#8a8b91' stroke-width='3'/>"
        )?;
        if flag(&p["ShowValue"], false)
            && let Some(n) = number(&p["ProcessValue"])
        {
            write!(
                svg,
                "<text x='{x}' y='{}' text-anchor='middle' font-size='14'>{n}</text>",
                y + 5.
            )?;
        }
    }
    Ok(())
}

pub(super) fn clock(svg: &mut String, p: &Value, w: f64, h: f64) -> Result {
    use chrono::Timelike;
    let now = chrono::Local::now();
    let fill = paint("fill", &p["DialBackColor"], 0xff64646a);
    let ticks = paint("stroke", &p["DialTickColor"], 0xfff4f4f4);
    let labels = paint("fill", &p["DialLabelColor"], 0xfff4f4f4);
    let mode = p["DialMode"].as_str().unwrap_or("Labels, Ticks");
    write!(
        svg,
        "<g transform='translate({} {}) scale({})'><circle r='157' {fill} stroke='#96989c' stroke-width='6'/>",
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
                "<text x='{}' y='{}' {labels} text-anchor='middle' font-size='22' font-family='Arial, Liberation Sans, sans-serif'>{i}</text>",
                sin * 124.,
                7. - cos * 124.
            )?;
        }
    }
    let hours = f64::from(now.hour() % 12) + f64::from(now.minute()) / 60.;
    let minutes = f64::from(now.minute()) + f64::from(now.second()) / 60.;
    for (key, angle, length, width) in [
        ("ShowHours", hours * 30., 76, 7),
        ("ShowMinutes", minutes * 6., 108, 5),
        ("ShowSeconds", f64::from(now.second()) * 6., 116, 2),
    ] {
        if flag(&p[key], key != "ShowSeconds") {
            write!(
                svg,
                "<path transform='rotate({angle})' d='M 0 14 V -{length}' stroke='#38b8ec' stroke-width='{width}' stroke-linecap='round'/>"
            )?;
        }
    }
    svg.push_str("<circle r='8' fill='#32b5ec'/></g>");
    Ok(())
}
