//! Placement uses projected screen-space bounds, while a move edits integer
//! coordinates in the item's local frame. Keep these rules aligned with
//! web/src/editor/workspaceGeometry.ts.
use crate::{bundle::array, values::text};
use serde::{Serialize, Serializer};
use serde_json::Value;

mod intersection;
#[cfg(test)]
mod tests;

const EPSILON: f64 = 1e-8;
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub(crate) struct Size {
    pub width: f64,
    pub height: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub(crate) struct Rect {
    #[serde(serialize_with = "coordinate")]
    pub x: f64,
    #[serde(serialize_with = "coordinate")]
    pub y: f64,
    #[serde(serialize_with = "coordinate")]
    pub width: f64,
    #[serde(serialize_with = "coordinate")]
    pub height: f64,
}

fn coordinate<S: Serializer>(value: &f64, serializer: S) -> Result<S::Ok, S::Error> {
    if value.fract() == 0.0 && value.abs() <= MAX_SAFE_INTEGER {
        serializer.serialize_i64(*value as i64)
    } else {
        serializer.serialize_f64(*value)
    }
}

impl Rect {
    pub(crate) fn read(geometry: &Value) -> Option<Self> {
        Some(Self {
            x: geometry["x"].as_f64()?,
            y: geometry["y"].as_f64()?,
            width: geometry["width"].as_f64()?,
            height: geometry["height"].as_f64()?,
        })
    }
}

pub(crate) fn number(value: &Value) -> Option<f64> {
    value
        .as_f64()
        .or_else(|| value.as_str()?.trim().parse().ok())
        .filter(|value| value.is_finite())
}

pub(crate) fn authored_size(screen: &Value) -> Option<Size> {
    let properties = &screen["root"]["properties"];
    let width = number(&properties["Width"])?;
    let height = number(&properties["Height"])?;
    (width > 0.0 && height > 0.0).then_some(Size { width, height })
}

pub(crate) fn screen_bounds(size: Size) -> Rect {
    Rect {
        x: 0.0,
        y: 0.0,
        width: size.width,
        height: size.height,
    }
}

pub(crate) fn workspace_bounds(size: Size) -> Rect {
    Rect {
        x: -size.width,
        y: -size.height,
        width: 3.0 * size.width,
        height: 3.0 * size.height,
    }
}

fn union_boxes(boxes: &[Rect]) -> Option<Rect> {
    let first = boxes.first()?;
    let (mut x, mut y) = (first.x, first.y);
    let (mut right, mut bottom) = (x + first.width, y + first.height);
    for item in &boxes[1..] {
        x = x.min(item.x);
        y = y.min(item.y);
        right = right.max(item.x + item.width);
        bottom = bottom.max(item.y + item.height);
    }
    Some(Rect {
        x,
        y,
        width: right - x,
        height: bottom - y,
    })
}

pub(crate) fn overflows(item: Rect, target: Rect) -> Vec<&'static str> {
    [
        ("left", target.x - item.x),
        ("top", target.y - item.y),
        ("right", item.x + item.width - (target.x + target.width)),
        ("bottom", item.y + item.height - (target.y + target.height)),
    ]
    .into_iter()
    .filter_map(|(side, excess)| (excess > EPSILON).then_some(side))
    .collect()
}

pub(crate) fn contains_box(target: Rect, item: Rect) -> bool {
    item.x >= target.x - EPSILON
        && item.y >= target.y - EPSILON
        && item.x + item.width <= target.x + target.width + EPSILON
        && item.y + item.height <= target.y + target.height + EPSILON
}

pub(crate) fn overlaps(a: Rect, b: Rect) -> bool {
    fn crosses(x: f64, w: f64, y: f64, h: f64) -> bool {
        if w == 0.0 && h == 0.0 {
            (x - y).abs() < EPSILON
        } else {
            x + w > y + EPSILON && y + h > x + EPSILON
        }
    }
    crosses(a.x, a.width, b.x, b.width) && crosses(a.y, a.height, b.y, b.height)
}

pub(crate) fn outside(geometry: &Value, size: Size) -> bool {
    Rect::read(geometry).is_some_and(|item| {
        !overflows(item, screen_bounds(size)).is_empty()
            && !intersection::intersects(geometry, item, size)
    })
}

pub(crate) fn newly_visible(before: &Value, after: &Value, size: Size) -> bool {
    if after["visible"] != true {
        return false;
    }
    if after["kind"] == "group" {
        return array(&before["children"])
            .iter()
            .zip(array(&after["children"]))
            .any(|(old, new)| newly_visible(old, new, size));
    }
    after["geometry"].is_object()
        && outside(&before["geometry"], size)
        && !outside(&after["geometry"], size)
}

#[derive(Debug)]
pub(crate) struct Footprint<'a> {
    pub node: &'a Value,
    pub layer: &'a str,
    pub ancestors: Vec<&'a str>,
    pub bounds: Option<Rect>,
    pub complete: bool,
    pub movement_angle: f64,
}

pub(crate) fn screen_footprints(screen: &Value) -> Vec<Footprint<'_>> {
    fn visit<'a>(
        node: &'a Value,
        layer: &'a str,
        ancestors: &mut Vec<&'a str>,
        angle: f64,
        rows: &mut Vec<Footprint<'a>>,
    ) -> usize {
        let props = &node["properties"];
        let placement = &props["RotationCenterPlacement"];
        let fixed = placement == "AbsoluteToContainer"
            || placement == "2"
            || placement.as_f64() == Some(2.0);
        let rotation = number(&props["RotationAngle"]).unwrap_or(0.0);
        let bounds = Rect::read(&node["geometry"]);
        let index = rows.len();
        rows.push(Footprint {
            node,
            layer,
            ancestors: ancestors.clone(),
            bounds,
            complete: bounds.is_some(),
            movement_angle: angle + if fixed { rotation } else { 0.0 },
        });
        if node["kind"] == "group" {
            let mut boxes: Vec<_> = bounds.into_iter().collect();
            ancestors.push(text(&node["name"]));
            for child in array(&node["children"]) {
                let part = visit(child, layer, ancestors, angle + rotation, rows);
                boxes.extend(rows[part].bounds);
                if !rows[part].complete {
                    rows[index].complete = false;
                }
            }
            ancestors.pop();
            rows[index].bounds = union_boxes(&boxes);
        }
        index
    }

    let mut rows = Vec::new();
    let mut ancestors = Vec::new();
    for layer in array(&screen["root"]["children"]) {
        if layer["kind"] == "layer" {
            for node in array(&layer["children"]) {
                visit(node, text(&layer["name"]), &mut ancestors, 0.0, &mut rows);
            }
        }
    }
    rows
}

pub(crate) fn rotate_point(x: f64, y: f64, degrees: f64) -> (f64, f64) {
    let (sin, cos) = (degrees * std::f64::consts::PI / 180.0).sin_cos();
    (x * cos - y * sin, x * sin + y * cos)
}

fn constrain_move(item: Rect, area: Rect, desired: (f64, f64)) -> Option<(i64, i64)> {
    fn axis(low: f64, high: f64, desired: f64) -> Option<i64> {
        let min = (low - EPSILON).ceil();
        let max = (high + EPSILON).floor();
        if min > max {
            return None;
        }
        // Math.round chooses the higher integer on either side of zero.
        let floor = desired.floor();
        let rounded = if desired - floor >= 0.5 {
            floor + 1.0
        } else {
            floor
        };
        let value = min.max(max.min(rounded));
        (value.abs() <= MAX_SAFE_INTEGER).then_some(value as i64)
    }
    Some((
        axis(
            area.x - item.x,
            area.x + area.width - (item.x + item.width),
            desired.0,
        )?,
        axis(
            area.y - item.y,
            area.y + area.height - (item.y + item.height),
            desired.1,
        )?,
    ))
}

// Intersect low <= bias + factor * y <= high with the available integer range.
fn restrict_y(range: &mut (f64, f64), bias: f64, factor: f64, low: f64, high: f64) -> bool {
    if factor.abs() < 1e-14 {
        return bias >= low - EPSILON && bias <= high + EPSILON;
    }
    let a = (low - EPSILON - bias) / factor;
    let b = (high + EPSILON - bias) / factor;
    range.0 = range.0.max(a.min(b).ceil());
    range.1 = range.1.min(a.max(b).floor());
    range.0 <= range.1
}

/// Shortest local integer translation whose rotated displacement fits both axes.
pub(crate) fn fit_translation(item: Rect, target: Rect, angle: f64) -> Option<(i64, i64)> {
    if angle % 360.0 == 0.0 {
        return constrain_move(item, target, (0.0, 0.0));
    }
    let left = target.x - item.x;
    let top = target.y - item.y;
    let right = left + target.width - item.width;
    let bottom = top + target.height - item.height;
    if left > right + EPSILON || top > bottom + EPSILON {
        return None;
    }
    let (u, v) = (left.max(right.min(0.0)), top.max(bottom.min(0.0)));
    let (cos, sin) = rotate_point(1.0, 0.0, angle);
    let center = u * cos + v * sin;
    const LIMIT: f64 = 4_294_967_296.0;
    if !center.is_finite() || center.abs() > LIMIT {
        return None;
    }
    let span = cos.abs() * (right - left) + sin.abs() * (bottom - top);
    let lower = u * u + v * v;
    let mut best = None;
    let mut distance = f64::INFINITY;
    // Search outwards from the closest continuous solution, with the editor's
    // iteration cap for extremely narrow or distant transformed rectangles.
    let limit = (span.ceil() + 1.0).min(65536.0) as i32;
    for step in 0..=limit {
        let step = f64::from(step);
        if lower + step * step >= distance {
            break;
        }
        for x in [center.floor() - step, center.floor() + 1.0 + step] {
            let mut range = (-LIMIT, LIMIT);
            if !restrict_y(&mut range, cos * x, -sin, left, right)
                || !restrict_y(&mut range, sin * x, cos, top, bottom)
            {
                continue;
            }
            let y = range.0.max(range.1.min(0.0));
            let length = x * x + y * y;
            if length >= distance {
                continue;
            }
            let (dx, dy) = rotate_point(x, y, angle);
            if contains_box(
                target,
                Rect {
                    x: item.x + dx,
                    y: item.y + dy,
                    ..item
                },
            ) {
                best = Some((x as i64, y as i64));
                distance = length;
            }
        }
    }
    best
}
