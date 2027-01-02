//! Geometry is edited in parent-local coordinates. In particular, applying
//! the screen projection to a rotated item would rotate the shape twice.
use super::{catalogue, check::tia_name, issue};
use crate::{
    bundle::array,
    projection::Geometry,
    values::{argb, text},
};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::collections::BTreeSet;

mod typed;

pub(super) fn color(value: &Value) -> Option<String> {
    argb(value).map(|argb| format!("0x{argb:08X}"))
}

pub(super) fn flags(choices: &[Value], value: &str) -> Option<String> {
    let mut selected = BTreeSet::new();
    for token in value.split(',').map(str::trim) {
        if !selected.insert(token) || !choices.iter().any(|c| c == token) {
            return None;
        }
    }
    if selected.contains("None") && selected.len() > 1 {
        return None;
    }
    Some(
        choices
            .iter()
            .filter_map(Value::as_str)
            .filter(|s| selected.contains(s))
            .collect::<Vec<_>>()
            .join(", "),
    )
}

pub(super) fn valid_reference(property: &str, value: &str) -> bool {
    let prefix = match property {
        "ResourceList" => "@Default.",
        "Graphic" | "AlternateGraphic" => "GraphicCollection.",
        _ => "",
    };
    value
        .strip_prefix(prefix)
        .is_some_and(|s| tia_name(s).is_none())
}

pub(super) fn bounds(item: &Value) -> Option<(f64, f64, f64, f64)> {
    let g = Geometry::authored(item, text(&item["ObjectType"]))?;
    Some((g.x, g.y, g.width, g.height))
}

const CENTER_FIELDS: [&str; 5] = ["CenterX", "CenterY", "Radius", "RadiusX", "RadiusY"];

pub(crate) fn is_geometry(name: &str) -> bool {
    matches!(
        name,
        "Top" | "Left" | "Width" | "Height" | "X1" | "X2" | "Y1" | "Y2"
    ) || CENTER_FIELDS.contains(&name)
}

fn circle(kind: &str) -> bool {
    matches!(kind, "HmiCircle" | "HmiCircularArc" | "HmiCircleSegment")
}

pub(crate) fn centered(item: &Value) -> bool {
    let kind = text(&item["ObjectType"]);
    match kind {
        "HmiCircle" | "HmiEllipse" => CENTER_FIELDS.iter().any(|k| item.get(k).is_some()),
        _ => circle(kind) || matches!(kind, "HmiEllipticalArc" | "HmiEllipseSegment"),
    }
}

fn point_shape(kind: &str) -> bool {
    matches!(kind, "HmiLine" | "HmiPolygon" | "HmiPolyline")
}

fn invalid(message: &str, key: Option<&str>) -> anyhow::Error {
    issue("invalid_geometry", message, key)
}

fn number(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.as_str()?.trim().parse().ok())
        .filter(|v| v.is_finite())
}

fn integer(n: f64) -> Option<i64> {
    (n.fract() == 0.0 && (i32::MIN as f64..=i32::MAX as f64).contains(&n)).then_some(n as i64)
}

fn input(value: &Value) -> Result<i64> {
    value.as_f64().and_then(integer).ok_or_else(|| {
        invalid(
            "Supply integer coordinates within the supported range.",
            None,
        )
    })
}

fn read(item: &Value, key: &str) -> Result<i64> {
    let Some(value) = item.get(key) else {
        return Ok(0);
    };
    number(value).and_then(integer).ok_or_else(|| {
        invalid(
            &format!("{key} is not a valid coordinate in the source."),
            Some(key),
        )
    })
}

fn dynamic(item: &Value, key: &str) -> bool {
    item["Dynamics"]
        .as_object()
        .is_some_and(|d| d.contains_key(key) || d.values().any(|v| v["Property"] == key))
}

fn require_static(item: &Value, key: &str) -> Result<()> {
    ensure!(
        !dynamic(item, key),
        issue(
            "dynamic_geometry",
            format!(
                "{key} has a dynamic binding. Edit the binding to change its runtime geometry."
            ),
            Some(key)
        )
    );
    Ok(())
}

fn write(item: &mut Value, key: &str, n: i64, existing: bool) -> Result<()> {
    if existing && item.get(key).is_none_or(|v| v.is_array() || v.is_object()) {
        return Err(issue(
            "property_not_found",
            "This object has no editable scalar with this property key.",
            Some(key),
        ));
    }
    ensure!(
        i32::try_from(n).is_ok(),
        invalid(
            &format!("{key} exceeds the supported integer coordinate range."),
            Some(key)
        )
    );
    if number(&item[key]) == Some(n as f64) {
        return Ok(());
    }
    let kind = text(&item["ObjectType"]);
    if matches!(key, "Width" | "Height") {
        ensure!(
            kind != "HmiGroup",
            issue(
                "unsupported_geometry",
                "Resize the items in the group individually.",
                Some(key)
            )
        );
        ensure!(
            n > 0 || n == 0 && point_shape(kind),
            invalid(&format!("Invalid dimension for {key}."), Some(key))
        );
        let other = if key == "Width" { "Height" } else { "Width" };
        ensure!(
            !existing || n != 0 || number(&item[other]) != Some(0.),
            invalid("Both dimensions cannot be zero.", Some(key))
        );
    }
    if key.starts_with("Radius") {
        ensure!(
            n > 0,
            invalid(&format!("Invalid dimension for {key}."), Some(key))
        );
    }
    if existing
        && kind == "HmiLine"
        && let Some(other) = match key {
            "X1" => Some("X2"),
            "X2" => Some("X1"),
            "Y1" => Some("Y2"),
            "Y2" => Some("Y1"),
            _ => None,
        }
    {
        ensure!(
            (n - read(item, other)?).abs() <= i32::MAX as i64,
            invalid(
                "Line span exceeds the supported coordinate range.",
                Some(key)
            )
        );
    }
    require_static(item, key)?;
    ensure!(
        !item[key].is_array() && !item[key].is_object(),
        invalid(&format!("{key} is not a scalar property."), Some(key))
    );
    item[key] = json!(n);
    Ok(())
}

fn position(item: &mut Value, op: &Value) -> Result<()> {
    for (field, key, axis, radius) in [
        ("left", "Left", "CenterX", "RadiusX"),
        ("top", "Top", "CenterY", "RadiusY"),
    ] {
        if let Some(value) = op.get(field) {
            let pos = input(value).map_err(|_| {
                invalid(
                    "Supply an integer position in the supported coordinate range.",
                    Some(key),
                )
            })?;
            if centered(item) {
                let radius = item.get(radius).unwrap_or(&item["Radius"]);
                let r = number(radius)
                    .and_then(integer)
                    .filter(|r| *r > 0)
                    .ok_or_else(|| {
                        invalid(
                            "The centered shape has no valid radius on this axis.",
                            Some(key),
                        )
                    })?;
                write(item, axis, pos + r, true)?;
            } else {
                write(item, key, pos, true)?;
            }
        }
    }
    Ok(())
}

fn shift(item: &mut Value, delta: [i64; 2]) -> Result<()> {
    let keys = if centered(item) {
        ["CenterX", "CenterY"]
    } else {
        ["Left", "Top"]
    };
    for (key, n) in keys.into_iter().zip(delta) {
        if n != 0 {
            write(item, key, read(item, key)? + n, false)?;
        }
    }
    Ok(())
}

fn resize_center(item: &mut Value, width: i64, height: i64, delta: [i64; 2]) -> Result<()> {
    let circular = circle(text(&item["ObjectType"]));
    ensure!(
        width % 2 == 0 && height % 2 == 0,
        invalid("Use even dimensions for a shape with integer radii.", None)
    );
    ensure!(
        !circular || width == height,
        invalid("Use equal width and height for this circular shape.", None)
    );
    for (key, axis, radius, d) in [
        ("CenterX", "RadiusX", width / 2, delta[0]),
        ("CenterY", "RadiusY", height / 2, delta[1]),
    ] {
        let old = read(
            item,
            if circular || item.get(axis).is_none() {
                "Radius"
            } else {
                axis
            },
        )?;
        ensure!(
            old > 0,
            invalid("The shape has no valid source radii.", None)
        );
        write(item, key, read(item, key)? + d + radius - old, false)?;
    }
    if circular {
        write(item, "Radius", width / 2, false)
    } else {
        write(item, "RadiusX", width / 2, false)?;
        write(item, "RadiusY", height / 2, false)
    }
}

type Point = [i64; 2];

fn points(item: &Value, minimum: usize) -> Result<Vec<Point>> {
    if item["ObjectType"] == "HmiLine" {
        return Ok(vec![
            [read(item, "X1")?, read(item, "Y1")?],
            [read(item, "X2")?, read(item, "Y2")?],
        ]);
    }
    let previous = array(&item["Points"]);
    ensure!(
        previous.len() >= minimum,
        invalid("This shape has too few editable points.", Some("Points"))
    );
    previous
        .iter()
        .map(|value| {
            let error = || {
                invalid(
                    "A point does not contain two integer coordinates.",
                    Some("Points"),
                )
            };
            let (x, y) = text(value).split_once(',').ok_or_else(error)?;
            let parse = |word: &str| {
                word.trim()
                    .parse::<f64>()
                    .ok()
                    .and_then(integer)
                    .ok_or_else(error)
            };
            Ok([parse(x)?, parse(y)?])
        })
        .collect()
}

fn extent(list: &[Point], axis: usize) -> (i64, i64) {
    list.iter().fold((i64::MAX, i64::MIN), |(lo, hi), p| {
        (lo.min(p[axis]), hi.max(p[axis]))
    })
}

fn vertices(item: &mut Value, op: &Value, target: Option<Point>) -> Result<()> {
    let kind = text(&item["ObjectType"]);
    ensure!(
        point_shape(kind),
        issue(
            "unsupported_item_geometry",
            format!("{kind} does not have editable vertices."),
            None
        )
    );
    let line = kind == "HmiLine";
    let minimum = if kind == "HmiPolygon" { 3 } else { 2 };
    let previous = points(item, minimum)?;
    let (next, size) = if let Some(size) = target {
        let mut next = previous.clone();
        for axis in 0..2 {
            let (lo, hi) = extent(&previous, axis);
            for (index, p) in next.iter_mut().enumerate() {
                p[axis] = if lo == hi {
                    ensure!(
                        line || size[axis] == 0,
                        invalid(
                            "A flat point array cannot be expanded on that axis.",
                            Some("Points")
                        )
                    );
                    lo + index as i64 * size[axis]
                } else {
                    lo + (((p[axis] - lo) as f64 * size[axis] as f64 / (hi - lo) as f64).round()
                        as i64)
                };
                ensure!(
                    i32::try_from(p[axis]).is_ok(),
                    invalid(
                        "Resized points exceed the supported coordinate range.",
                        Some("Points")
                    )
                );
            }
        }
        (next, size)
    } else {
        let points = array(&op["points"]);
        ensure!(
            points.len() >= minimum && (!line || points.len() == 2),
            invalid(
                &if line {
                    "Supply exactly two line endpoints.".to_owned()
                } else {
                    format!("Supply at least {minimum} points.")
                },
                Some("Points")
            )
        );
        let next = points
            .iter()
            .map(|p| Ok([input(&p["x"])?, input(&p["y"])?]))
            .collect::<Result<Vec<_>>>()?;
        let size = [0, 1].map(|i| {
            let (lo, hi) = extent(&next, i);
            hi - lo
        });
        ensure!(
            size != [0, 0] && size.iter().all(|n| i32::try_from(*n).is_ok()),
            invalid(
                "Point bounds exceed the supported coordinate range or collapse to one position.",
                Some("Points")
            )
        );
        (next, size)
    };
    for (key, n) in ["Width", "Height"].into_iter().zip(size) {
        if item.get(key).is_some() {
            write(item, key, n, false)?;
        }
    }
    if line {
        for (i, key) in ["X1", "Y1", "X2", "Y2"].into_iter().enumerate() {
            let n = next[i / 2][i % 2];
            if previous[i / 2][i % 2] != n {
                write(item, key, n, false)?;
            }
        }
    } else if previous != next {
        require_static(item, "Points")?;
        let values = next
            .iter()
            .enumerate()
            .map(|(i, p)| {
                if previous.get(i) == Some(p) {
                    item["Points"][i].clone()
                } else {
                    json!(format!("{},{}", p[0], p[1]))
                }
            })
            .collect();
        item["Points"] = Value::Array(values);
    }
    Ok(())
}

pub(super) fn apply(item: &mut Value, op: &Value) -> Result<()> {
    let kind = text(&item["ObjectType"]);
    match text(&op["op"]) {
        "setTypedProperty" => return typed::apply(item, op),
        "moveItem" => return position(item, op),
        "setProperty" => {
            let key = text(&op["property"]);
            let n = input(&op["value"]).map_err(|_| {
                invalid(
                    &format!("{key} exceeds the supported integer coordinate range."),
                    Some(key),
                )
            })?;
            return write(item, key, n, true);
        }
        _ => (),
    }
    ensure!(
        catalogue(kind).is_some_and(|v| v["group"] != "event-only"),
        issue(
            "unsupported_item_geometry",
            format!("Geometry editing is unavailable for {kind}."),
            None
        )
    );
    if op["op"] == "setItemPoints" {
        return vertices(item, op, None);
    }
    let [dx, dy] = ["dx", "dy"].map(|k| op.get(k).map_or(Ok(0), input));
    let delta = [dx?, dy?];
    if op["op"] == "moveItemBy" {
        return shift(item, delta);
    }
    let (width, height) = (input(&op["width"])?, input(&op["height"])?);
    let point = point_shape(kind);
    ensure!(
        width >= 0
            && height >= 0
            && if point {
                width + height > 0
            } else {
                width > 0 && height > 0
            },
        invalid("Supply allowable integer dimensions for this object.", None)
    );
    ensure!(
        kind != "HmiGroup",
        issue(
            "unsupported_geometry",
            "Resize the items in the group individually.",
            None
        )
    );
    if centered(item) {
        return resize_center(item, width, height, delta);
    }
    shift(item, delta)?;
    if point {
        return vertices(item, op, Some([width, height]));
    }
    write(item, "Width", width, false)?;
    write(item, "Height", height, false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::edits::diagnostic;
    #[test]
    fn resizing_center_shapes_preserves_the_top_left_plus_offset() -> Result<()> {
        let mut item = json!({"ObjectType":"HmiEllipticalArc","CenterX":40,"CenterY":10,"RadiusX":10,"RadiusY":5});
        apply(
            &mut item,
            &json!({"op":"resizeItem","width":40,"height":30,"dx":-3,"dy":2}),
        )?;
        assert_eq!(
            item,
            json!({"ObjectType":"HmiEllipticalArc","CenterX":47,"CenterY":22,"RadiusX":20,"RadiusY":15})
        );
        let err = apply(&mut item, &json!({"op":"resizeItem","width":31,"height":6})).unwrap_err();
        assert_eq!(diagnostic(&err)["code"], "invalid_geometry");
        Ok(())
    }

    #[test]
    fn updates_vertex_bounds_and_prevents_overflow() -> Result<()> {
        let mut item =
            json!({"ObjectType":"HmiPolygon","Width":5,"Height":5,"Points":["0,0","5,5","5,0"]});
        apply(
            &mut item,
            &json!({"op":"setItemPoints","points":[{"x":-2,"y":0},{"x":8,"y":9},{"x":8,"y":0}]}),
        )?;
        assert_eq!(item["Width"], 10);
        assert_eq!(item["Height"], 9);
        assert_eq!(item["Points"], json!(["-2,0", "8,9", "8,0"]));
        let mut line = json!({"ObjectType":"HmiLine","Left":i32::MIN});
        assert!(apply(&mut line, &json!({"op":"moveItemBy","dx":-1,"dy":0})).is_err());
        Ok(())
    }

    #[test]
    fn typed_edits_use_catalogue_types_and_protect_bound_values() -> Result<()> {
        let mut item =
            json!({"ObjectType":"HmiRectangle","Dynamics":{"Visibility":{"Property":".Visible"}}});
        let edit =
            |key: &str, value: Value| json!({"op":"setTypedProperty","path":[key],"value":value});
        // Typed operations match explicit target names exactly. A dotted
        // property is a distinct name and must survive the scalar edit.
        apply(&mut item, &edit("Visible", json!(false)))?;
        assert_eq!(item["Visible"], false);
        assert_eq!(item["Dynamics"]["Visibility"]["Property"], ".Visible");
        item["Dynamics"]["Visibility"]["Property"] = json!("Visible");
        let err = apply(&mut item, &edit("Visible", json!(true))).unwrap_err();
        assert_eq!(diagnostic(&err)["code"], "dynamic_property");
        assert_eq!(item["Visible"], false);
        item["Dynamics"] = json!({"Visible":{}});
        let err = apply(&mut item, &edit("Visible", json!(true))).unwrap_err();
        assert_eq!(diagnostic(&err)["code"], "dynamic_property");
        assert_eq!(item["Visible"], false);
        let err = apply(&mut item, &edit("Width", json!("5"))).unwrap_err();
        assert_eq!(diagnostic(&err)["code"], "invalid_typed_property");
        apply(&mut item, &edit("Width", json!(5)))?;
        assert_eq!(item["Width"], 5);
        Ok(())
    }
}
