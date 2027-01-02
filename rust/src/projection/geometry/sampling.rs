//! Editor checks use extra samples at rotated extrema and frame crossings.
//! The desktop bundle projector keeps its original uniform sampling.
use super::{Frame, Geometry, Point, Transform};
use std::f64::consts::PI;

pub(super) fn boundary(
    shape: &Geometry,
    (start, range): (f64, f64),
    transform: Transform,
    frame: Frame,
) -> Vec<Point> {
    let start = start % 360.0;
    let length = range.abs();
    let direction = range.signum();
    let steps = (length / 8.0).ceil().max(1.0) as u32;
    let mut offsets: Vec<_> = (0..=steps)
        .map(|index| length * f64::from(index) / f64::from(steps))
        .collect();
    let mut crossings = vec![0.0, length];
    let mut insert = |degrees: f64, crossing: bool| {
        let offset = ((degrees - start) * direction % 360.0 + 360.0) % 360.0;
        if !(offset > 0.0 && offset < length) {
            return;
        }
        if crossing {
            crossings.push(offset);
        }
        if !offsets.iter().any(|value| (value - offset).abs() < 1e-12) {
            offsets.push(offset);
        }
    };

    // Each transformed coordinate is origin + a*cos(t) + b*sin(t).
    let center = shape.center();
    let origin = transform.apply(center);
    let (rx, ry) = (shape.width / 2.0, shape.height / 2.0);
    for (a, b, origin, size) in [
        (transform.a * rx, transform.c * ry, origin.x, frame.width),
        (transform.b * rx, transform.d * ry, origin.y, frame.height),
    ] {
        let amplitude = a.hypot(b);
        if amplitude <= 0.0 || !amplitude.is_finite() {
            continue;
        }
        let maximum = b.atan2(a) * 180.0 / PI;
        insert(maximum, false);
        insert(maximum + 180.0, false);
        for edge in [0.0, size].into_iter().take(if size > 0.0 { 2 } else { 1 }) {
            let ratio = (edge - origin) / amplitude;
            if ratio.abs() <= 1.0 {
                let angle = ratio.acos() * 180.0 / PI;
                insert(maximum - angle, true);
                insert(maximum + angle, true);
            }
        }
    }

    // A very narrow overlap needs an interior point between its edge contacts.
    if crossings.len() > 2 {
        crossings.sort_unstable_by(f64::total_cmp);
        for pair in crossings.windows(2) {
            let (from, to) = (pair[0], pair[1]);
            if to - from > 1e-12 && !offsets.iter().any(|&v| v > from && v < to) {
                offsets.push((from + to) / 2.0);
            }
        }
    }
    offsets.sort_unstable_by(f64::total_cmp);
    offsets
        .into_iter()
        .map(|offset| {
            let angle = (start + direction * offset) % 360.0;
            let (sin, cos) = angle.to_radians().sin_cos();
            Point {
                x: center.x + rx * cos,
                y: center.y + ry * sin,
            }
        })
        .collect()
}
