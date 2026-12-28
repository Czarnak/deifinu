//! A decorated stroke keeps its entire shaft. Its independent solid marker is
//! centered on the exact endpoint, even for a short or reversed segment.
use super::{Result, Write};
use serde_json::Value;

#[derive(Clone, Copy, PartialEq)]
pub(super) enum End {
    Line,
    Arrow,
    ReversedArrow,
    EmptyArrow,
    Circle,
    EmptyCircle,
}

/// Siemens line marker codes are not contiguous. The simulator also accepts
/// normalized names from the viewer when assigning a marker from a script.
pub fn line_end(value: &Value) -> Option<u8> {
    if let Some(n) = value.as_f64() {
        return matches!(n, 0. | 1. | 2. | 3. | 5. | 6.).then_some(n as u8);
    }
    let raw = value.as_str()?.trim();
    let token = if raw.contains('.') {
        if !raw.split('.').all(|part| {
            part.starts_with(|c: char| c.is_ascii_alphabetic())
                && part.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
        }) {
            return None;
        }
        raw.rsplit('.').next()?
    } else {
        raw
    };
    Some(match token.to_ascii_lowercase().as_str() {
        "0" | "line" => 0,
        "1" | "emptyarrow" | "empty-arrow" => 1,
        "2" | "arrow" => 2,
        "3" | "reversedarrow" | "reversed-arrow" => 3,
        "5" | "emptycircle" | "empty-circle" => 5,
        "6" | "circle" => 6,
        _ => return None,
    })
}

impl End {
    pub fn from(v: &Value) -> Self {
        match line_end(v) {
            Some(1) => Self::EmptyArrow,
            Some(2) => Self::Arrow,
            Some(3) => Self::ReversedArrow,
            Some(5) => Self::EmptyCircle,
            Some(6) => Self::Circle,
            _ => Self::Line,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct Point(pub f64, pub f64);

impl std::fmt::Display for Point {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} {}", self.0, self.1)
    }
}

#[derive(Clone, Copy)]
pub(super) struct Marker {
    pub at: Point,
    pub direction: Point,
}

impl Marker {
    pub fn from_points(mut points: impl Iterator<Item = Point>) -> Option<Self> {
        let at = points.next()?;
        let p = points.find(|p| *p != at)?;
        Some(Self {
            at,
            direction: Point(at.0 - p.0, at.1 - p.1),
        })
    }

    pub fn draw(self, svg: &mut String, end: End, width: f64, fill: &str) -> Result<()> {
        let Point(dx, dy) = self.direction;
        let length = dx.hypot(dy);
        if end == End::Line || length == 0. || width <= 0. {
            return Ok(());
        }
        let Point(x, y) = self.at;
        let radius = width * 1.5;
        write!(svg, "<path {fill} fill-rule='evenodd' d='")?;
        if end == End::Circle || end == End::EmptyCircle {
            let mut ring = |r: f64| {
                write!(
                    svg,
                    "M {0} {y} A {r} {r} 0 0 1 {1} {y} A {r} {r} 0 0 1 {0} {y} Z ",
                    x - r,
                    x + r
                )
            };
            ring(radius)?;
            if end == End::EmptyCircle {
                ring(width * 0.6)?;
            }
        } else {
            let (dx, dy) = (dx / length * radius, dy / length * radius);
            let d = if end == End::ReversedArrow { -1. } else { 1. };
            let tip = Point(x + d * dx, y + d * dy);
            let left = Point(x - d * dx - dy, y - d * dy + dx);
            let right = Point(x - d * dx + dy, y - d * dy - dx);
            if end == End::EmptyArrow {
                write!(svg, "M {left} L {tip} L {right} L {x} {y} Z")?;
            } else {
                write!(svg, "M {tip} L {left} L {right} Z")?;
            }
        }
        svg.push_str("'/>");
        Ok(())
    }
}

/// SVG angles increase clockwise. At the start we want the opposite of the
/// signed elliptical tangent. At the end we want the tangent itself.
pub(super) fn arc(
    rx: f64,
    ry: f64,
    start: f64,
    sweep: f64,
    closed: bool,
) -> (String, [Option<Marker>; 2]) {
    let point = |angle: f64, sign: f64| {
        let (sin, cos) = (angle % 360.).to_radians().sin_cos();
        Marker {
            at: Point(rx + rx * cos, ry + ry * sin),
            direction: Point(-sign * rx * sin, sign * ry * cos),
        }
    };
    let sign = sweep.signum();
    let start = start % 360.;
    let first = point(start, -sign);
    let mut path = format!("M {}", first.at);
    if rx == 0. || ry == 0. || sweep == 0. {
        return (path, [None, None]);
    }
    let full = sweep.abs() >= 360.;
    let last = point(if full { start } else { start + sweep }, sign);
    let clockwise = u8::from(sign > 0.);
    if full {
        // An SVG arc from a point to itself would be empty.
        let opposite = point(start + 180., sign).at;
        path.push_str(&format!(" A {rx} {ry} 0 0 {clockwise} {opposite}"));
    }
    let large = u8::from(!full && sweep.abs() > 180.);
    path.push_str(&format!(" A {rx} {ry} 0 {large} {clockwise} {}", last.at));
    if closed {
        if !full {
            path.push_str(&format!(" L {rx} {ry}"));
        }
        path.push_str(" Z");
        return (path, [None, None]);
    }
    (path, [Some(first), Some(last)])
}
