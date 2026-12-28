//! SVG geometry in the item's local frame. Both CLI snapshots and the
//! desktop renderer draw the same, already-resolved scene.
mod ends;
#[cfg(test)]
mod tests;
use super::{Canvas, Geometry, number, paint, style};
use anyhow::Result;
pub use ends::line_end;
use ends::{End, Marker, Point};
use serde_json::Value;
use std::fmt::Write;
use style::variant;

fn dash_pattern(mode: &Value, line: Option<(&str, f64)>) -> Vec<f64> {
    let mode = variant(mode);
    let Some((cap, width)) = line else {
        return match mode.as_str() {
            "1" | "dash" => vec![4., 3.],
            "2" | "dot" => vec![1., 2.],
            "3" | "dashdot" => vec![4., 2., 1., 2.],
            "4" | "dashdotdot" => vec![4., 2., 1., 2., 1., 2.],
            _ => Vec::new(),
        };
    };
    let units: &[f64] = match mode.as_str() {
        "1" | "dash" => &[3., 1.],
        "2" | "dot" => &[1., 1.],
        "3" | "dashdot" => &[3., 1., 1., 1.],
        "4" | "dashdotdot" => &[3., 1., 1., 1., 1., 1.],
        _ => return Vec::new(),
    };
    // Compensate for the two half-width extensions of a round or square cap.
    let extend = if cap == "butt" { 0. } else { 1. };
    units
        .iter()
        .enumerate()
        .map(|(i, n)| (n + if i % 2 == 0 { -extend } else { extend }) * width)
        .collect()
}

fn draw_body(svg: &mut String, body: &str, paint: &str, dashes: &[f64]) -> Result<()> {
    write!(svg, "<{body} {paint}")?;
    if !dashes.is_empty() {
        svg.push_str(" stroke-dasharray='");
        for (i, n) in dashes.iter().enumerate() {
            if i > 0 {
                svg.push(' ');
            }
            write!(svg, "{n}")?;
        }
        svg.push('\'');
    }
    svg.push_str("/>");
    Ok(())
}

pub(super) fn draw(
    canvas: &mut Canvas,
    kind: &str,
    p: &Value,
    geom: &Geometry,
    screen: bool,
    wireframe: bool,
) -> Result<()> {
    let open = matches!(
        kind,
        "HmiLine" | "HmiPolyline" | "HmiCircularArc" | "HmiEllipticalArc"
    );
    let line_color = if screen { 0xff7d7d85 } else { 0xff9ca3af };
    let (fill, stroke, width) = if wireframe {
        ("fill='none'".into(), "stroke='#657d91'".into(), 1.)
    } else if open {
        (
            "fill='none'".into(),
            paint("stroke", &p["LineColor"], line_color),
            number(&p["LineWidth"])
                .filter(|n| *n >= 0.)
                .unwrap_or(1.)
                .min(1e6),
        )
    } else {
        style::area(canvas, kind, p, screen)?
    };
    let (w, h) = (geom.width, geom.height);
    let mut markers = [None, None];
    // Geometry carries sampled arc points for hit testing. Draw the original
    // SVG path and tangent when the native ellipse bounds are available.
    let body = if matches!(
        kind,
        "HmiCircularArc" | "HmiEllipticalArc" | "HmiCircleSegment" | "HmiEllipseSegment"
    ) && (p.get("CenterX").is_some() || geom.points.is_none())
    {
        let start = number(&p["StartAngle"]).unwrap_or(if screen { 270. } else { 0. });
        let range = number(&p["AngleRange"]).unwrap_or(90.);
        let (path, ends) = ends::arc(w / 2., h / 2., start, range, !open);
        markers = ends;
        format!("path d='{path}'")
    } else if let Some(points) = &geom.points {
        let element = if open { "polyline" } else { "polygon" };
        let mut body = format!("{element} points='");
        let points = points.iter().map(|pt| Point(pt.x - geom.x, pt.y - geom.y));
        if open {
            markers = [
                Marker::from_points(points.clone()),
                Marker::from_points(points.clone().rev()),
            ];
        }
        for Point(x, y) in points {
            write!(body, "{x},{y} ")?;
        }
        body.push('\'');
        body
    } else if matches!(kind, "HmiEllipse" | "HmiCircle") {
        format!(
            "ellipse cx='{0}' cy='{1}' rx='{0}' ry='{1}'",
            w / 2.,
            h / 2.
        )
    } else {
        let radius = number(&p["CornerRadius"])
            .or_else(|| number(&p["TopLeftRadius"]))
            .or_else(|| number(&p["Corners"]["TopLeftRadius"]))
            .unwrap_or(match kind {
                "HmiToggleSwitch" => 6.,
                "HmiCheckBoxGroup" => 4.,
                _ => 0.,
            })
            .clamp(0., w.min(h) * 0.5);
        // Keep the entire border inside the engineered rectangle.
        let inset = w.min(h).min(width) * 0.5;
        format!(
            "rect x='{inset}' y='{inset}' width='{}' height='{}' rx='{radius}'",
            w - 2. * inset,
            h - 2. * inset
        )
    };
    let svg = &mut canvas.svg;
    if wireframe || width == 0. {
        return draw_body(
            svg,
            &body,
            &format!("{fill} {stroke} stroke-width='{width}'"),
            &[],
        );
    }
    let mut ends = [End::Line; 2];
    let mut paint_attrs = format!("{fill} stroke-width='{width}'");
    let line = if open {
        ends = [End::from(&p["StartType"]), End::from(&p["EndType"])];
        let cap = match variant(&p["CapType"]).as_str() {
            _ if ends != [End::Line; 2] => "butt",
            "256" | "square" => "square",
            "512" | "flat" => "butt",
            _ => "round",
        };
        write!(paint_attrs, " stroke-linecap='{cap}'")?;
        Some((cap, width))
    } else {
        None
    };
    let dashes = dash_pattern(&p["DashType"], line);
    if open && let Some((first, rest)) = dashes.split_first() {
        let alt = paint("stroke", &p["AlternateLineColor"], 0xffffffff);
        let mut inverse = vec![0.];
        inverse.extend_from_slice(rest);
        inverse.extend([*first, 0.]);
        draw_body(svg, &body, &format!("{paint_attrs} {alt}"), &inverse)?;
    }
    draw_body(svg, &body, &format!("{paint_attrs} {stroke}"), &dashes)?;
    for (marker, end) in markers.into_iter().zip(ends) {
        if let Some(marker) = marker
            && end != End::Line
        {
            marker.draw(svg, end, width, &paint("fill", &p["LineColor"], line_color))?;
        }
    }
    Ok(())
}
