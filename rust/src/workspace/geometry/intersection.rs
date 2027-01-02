//! Visibility uses the projected shape, including open paths and zero-width
//! lines. A bounding rectangle alone can misclassify a corner or an arc.
use super::{EPSILON, Rect, Size, Value, array, text};

type Point = (f64, f64);

fn segment(a: Point, b: Point, size: Size, inset: f64) -> bool {
    let (mut first, mut last) = (0.0_f64, 1.0_f64);
    for (start, end, extent) in [(a.0, b.0, size.width), (a.1, b.1, size.height)] {
        let far = extent - inset;
        let delta = end - start;
        if delta == 0.0 {
            if start < inset || start > far {
                return false;
            }
            continue;
        }
        let t0 = (inset - start) / delta;
        let t1 = (far - start) / delta;
        first = first.max(t0.min(t1));
        last = last.min(t0.max(t1));
        if first > last {
            return false;
        }
    }
    true
}

fn polygon(points: &[Point], size: Size) -> bool {
    if points.len() < 3 {
        return false;
    }
    let (x0, y0) = points[0];
    let Some(&(x1, y1)) = points
        .iter()
        .find(|&&(x, y)| (x - x0).hypot(y - y0) > EPSILON)
    else {
        return false;
    };
    let (dx, dy) = (x1 - x0, y1 - y0);
    let threshold = EPSILON * dx.hypot(dy);
    if !points
        .iter()
        .any(|&(x, y)| (dx * (y - y0) - dy * (x - x0)).abs() > threshold)
    {
        return false;
    }

    // If no edge touches the interior, the polygon can still enclose the screen.
    let (cx, cy) = (size.width / 2.0, size.height / 2.0);
    let mut contains_center = false;
    let mut previous = points[points.len() - 1];
    for &(x, y) in points {
        if segment(previous, (x, y), size, EPSILON) {
            return true;
        }
        let (px, py) = previous;
        if (y > cy) != (py > cy) && px + (x - px) * (cy - py) / (y - py) > cx {
            contains_center = !contains_center;
        }
        previous = (x, y);
    }
    contains_center
}

pub(super) fn intersects(geometry: &Value, bounds: Rect, size: Size) -> bool {
    let kind = text(&geometry["kind"]);
    if matches!(kind, "box" | "ellipse") {
        let Rect {
            x,
            y,
            width,
            height,
        } = bounds;
        if width <= 0.0
            || height <= 0.0
            || x + width <= EPSILON
            || y + height <= EPSILON
            || x >= size.width - EPSILON
            || y >= size.height - EPSILON
        {
            return false;
        }
        if kind == "box" {
            return true;
        }
        let (cx, cy) = (x + width / 2.0, y + height / 2.0);
        let dx = 0.0_f64.max(EPSILON - cx).max(cx - (size.width - EPSILON));
        let dy = 0.0_f64.max(EPSILON - cy).max(cy - (size.height - EPSILON));
        return (dx / (width / 2.0)).hypot(dy / (height / 2.0)) < 1.0;
    }

    let Some(points) = array(&geometry["points"])
        .iter()
        .map(|p| Some((p["x"].as_f64()?, p["y"].as_f64()?)))
        .collect::<Option<Vec<_>>>()
    else {
        return false;
    };
    if kind == "polygon" {
        return polygon(&points, size);
    }
    let Some(mut previous) = points.first().copied() else {
        return false;
    };
    for point in points {
        if segment(previous, point, size, -EPSILON) {
            return true;
        }
        previous = point;
    }
    false
}
