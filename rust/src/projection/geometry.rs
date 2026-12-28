use serde::Serialize;
use serde_json::Value;

#[derive(Clone, Copy, Debug, Serialize)]
pub(crate) struct Point {
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Debug, Serialize)]
pub(crate) struct Geometry {
    kind: &'static str,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub points: Option<Vec<Point>>,
}

fn decimal(text: &str) -> Option<f64> {
    text.trim().parse::<f64>().ok().filter(|v| v.is_finite())
}

pub(super) fn number(data: &Value, key: &str) -> Option<f64> {
    numeric(data.get(key)?)
}

fn numeric(value: &Value) -> Option<f64> {
    value.as_f64().or_else(|| decimal(value.as_str()?))
}

// An omitted coordinate is zero. An invalid coordinate invalidates the shape.
fn coordinate(data: &Value, key: &str) -> Option<f64> {
    if data.get(key).is_none() {
        Some(0.0)
    } else {
        number(data, key)
    }
}

pub(super) fn dedicated(kind: &str) -> bool {
    matches!(
        kind,
        "HmiAlarmControl"
            | "HmiBar"
            | "HmiButton"
            | "HmiCheckBox"
            | "HmiCheckBoxGroup"
            | "HmiClock"
            | "HmiFaceplateContainer"
            | "HmiGraphicView"
            | "HmiGroup"
            | "HmiIOField"
            | "HmiListBox"
            | "HmiRadioButtonGroup"
            | "HmiRectangle"
            | "HmiRoundedRectangle"
            | "HmiScreenWindow"
            | "HmiSlider"
            | "HmiSymbolicIOField"
            | "HmiSwitch"
            | "HmiTextBox"
            | "HmiTextItem"
            | "HmiToggleSwitch"
            | "HmiTrendControl"
            | "HmiLine"
            | "HmiPolyline"
            | "HmiPolygon"
            | "HmiCircle"
            | "HmiEllipse"
            | "HmiCircularArc"
            | "HmiEllipticalArc"
            | "HmiCircleSegment"
            | "HmiEllipseSegment"
    )
}

pub(super) fn local(data: &Value, object_type: &str) -> Option<Geometry> {
    match object_type {
        "HmiLine" => {
            let left = coordinate(data, "Left")?;
            let top = coordinate(data, "Top")?;
            Geometry::from_points(
                "line",
                vec![
                    Point {
                        x: left + coordinate(data, "X1")?,
                        y: top + coordinate(data, "Y1")?,
                    },
                    Point {
                        x: left + coordinate(data, "X2")?,
                        y: top + coordinate(data, "Y2")?,
                    },
                ],
            )
        }
        "HmiPolyline" | "HmiPolygon" => {
            let left = coordinate(data, "Left")?;
            let top = coordinate(data, "Top")?;
            let (kind, min) = if object_type == "HmiPolyline" {
                ("polyline", 2)
            } else {
                ("polygon", 3)
            };
            // Compiled points arrive as a flat sequence, exported screen
            // points as string or array pairs. Both are local to the shape.
            let points = &data["Points"];
            let mut shape = Vec::new();
            if let Some(flat) = points["item"].as_array() {
                let (pairs, []) = flat.as_chunks::<2>() else {
                    return None;
                };
                for [x, y] in pairs {
                    shape.push(Point {
                        x: left + numeric(x)?,
                        y: top + numeric(y)?,
                    });
                }
            } else {
                for point in points.as_array()? {
                    let (x, y) = if let Some(value) = point.as_str() {
                        let (x, y) = value.split_once(',')?;
                        (decimal(x)?, decimal(y)?)
                    } else {
                        let [x, y] = point.as_array()?.as_slice() else {
                            return None;
                        };
                        (numeric(x)?, numeric(y)?)
                    };
                    shape.push(Point {
                        x: left + x,
                        y: top + y,
                    });
                }
            }
            if shape.len() < min {
                return None;
            }
            Geometry::from_points(kind, shape)
        }
        "HmiCircle" | "HmiEllipse" => ellipse(data, "ellipse").or_else(|| bounds(data, "ellipse")),
        "HmiCircularArc" | "HmiEllipticalArc" => ellipse(data, "arc"),
        "HmiCircleSegment" | "HmiEllipseSegment" => ellipse(data, "polygon"),
        _ => bounds(data, "box"),
    }
}

fn bounds(data: &Value, kind: &'static str) -> Option<Geometry> {
    Some(Geometry {
        kind,
        x: coordinate(data, "Left")?,
        y: coordinate(data, "Top")?,
        width: number(data, "Width").filter(|v| *v >= 0.0)?,
        height: number(data, "Height").filter(|v| *v >= 0.0)?,
        points: None,
    })
}

fn ellipse(data: &Value, kind: &'static str) -> Option<Geometry> {
    let center = Point {
        x: number(data, "CenterX")?,
        y: number(data, "CenterY")?,
    };
    let radius = number(data, "Radius");
    let rx = number(data, "RadiusX").or(radius).filter(|v| *v > 0.0)?;
    let ry = number(data, "RadiusY").or(radius).filter(|v| *v > 0.0)?;
    let points = (kind != "ellipse").then(|| {
        let start = number(data, "StartAngle").unwrap_or(0.0);
        let range = number(data, "AngleRange")
            .unwrap_or(90.0)
            .clamp(-360.0, 360.0);
        let mut points = arc_points(center, rx, ry, start, range);
        if kind == "polygon" {
            points.insert(0, center);
        }
        points
    });
    // The rotation pivot uses the full ellipse, even for an arc or segment.
    Some(Geometry {
        kind,
        x: center.x - rx,
        y: center.y - ry,
        width: 2.0 * rx,
        height: 2.0 * ry,
        points,
    })
}

fn arc_points(center: Point, rx: f64, ry: f64, start: f64, range: f64) -> Vec<Point> {
    let steps = (range.abs() / 8.0).ceil().max(1.0) as u32;
    (0..=steps)
        .map(|i| {
            let angle = start + range * f64::from(i) / f64::from(steps);
            let (sin, cos) = (angle % 360.0).to_radians().sin_cos();
            Point {
                x: center.x + rx * cos,
                y: center.y + ry * sin,
            }
        })
        .collect()
}

impl Geometry {
    /// Runtime coordinates describe the displayed bounding box, while
    /// engineering properties store local points or the ellipse's center.
    /// Keep a degenerate axis on its original line when resizing.
    pub fn override_bounds(&mut self, updates: &Value) {
        let x = number(updates, "Left").unwrap_or(self.x);
        let y = number(updates, "Top").unwrap_or(self.y);
        let width = number(updates, "Width")
            .filter(|n| *n >= 0.)
            .unwrap_or(self.width);
        let height = number(updates, "Height")
            .filter(|n| *n >= 0.)
            .unwrap_or(self.height);
        let scale = |offset: f64, old: f64, new: f64| {
            if old > 0. && old != new {
                offset / old * new
            } else {
                offset
            }
        };
        if let Some(points) = &mut self.points {
            for p in points {
                p.x = x + scale(p.x - self.x, self.width, width);
                p.y = y + scale(p.y - self.y, self.height, height);
            }
        }
        (self.x, self.y, self.width, self.height) = (x, y, width, height);
    }

    /// Older bundles may only store projected geometry. These bounds and
    /// points are already in screen coordinates, including group transforms.
    pub fn projected(data: &Value) -> Option<Self> {
        let points = data["points"].as_array().and_then(|points| {
            points
                .iter()
                .map(|p| {
                    Some(Point {
                        x: number(p, "x")?,
                        y: number(p, "y")?,
                    })
                })
                .collect()
        });
        Some(Self {
            kind: "box",
            x: number(data, "x")?,
            y: number(data, "y")?,
            width: number(data, "width")?,
            height: number(data, "height")?,
            points,
        })
    }

    fn from_points(kind: &'static str, points: Vec<Point>) -> Option<Self> {
        let Point { mut x, mut y } = *points.first()?;
        let (mut right, mut bottom) = (x, y);
        for p in &points {
            if !p.x.is_finite() || !p.y.is_finite() {
                return None;
            }
            x = x.min(p.x);
            y = y.min(p.y);
            right = right.max(p.x);
            bottom = bottom.max(p.y);
        }
        let (width, height) = (right - x, bottom - y);
        (width.is_finite() && height.is_finite()).then_some(Self {
            kind,
            x,
            y,
            width,
            height,
            points: Some(points),
        })
    }

    pub fn on_screen(mut self, transform: Transform) -> Option<Self> {
        let mut points = if let Some(points) = self.points.take() {
            points
        } else if transform.rotated() {
            let (x, y) = (self.x, self.y);
            let shape = if self.kind == "ellipse" {
                arc_points(
                    self.center(),
                    self.width / 2.0,
                    self.height / 2.0,
                    0.0,
                    360.0,
                )
            } else {
                let (right, bottom) = (x + self.width, y + self.height);
                vec![
                    Point { x, y },
                    Point { x: right, y },
                    Point {
                        x: right,
                        y: bottom,
                    },
                    Point { x, y: bottom },
                ]
            };
            self.kind = "polygon";
            shape
        } else {
            let p = transform.apply(Point {
                x: self.x,
                y: self.y,
            });
            return ((p.x + self.width).is_finite() && (p.y + self.height).is_finite()).then_some(
                Self {
                    x: p.x,
                    y: p.y,
                    ..self
                },
            );
        };
        for point in &mut points {
            *point = transform.apply(*point);
        }
        Self::from_points(self.kind, points)
    }

    fn center(&self) -> Point {
        Point {
            x: self.x + self.width / 2.0,
            y: self.y + self.height / 2.0,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Transform {
    // Linear columns of the SVG matrix. A stretch followed by a rotated
    // child is not a uniform rotation, so both axes must be retained.
    a: f64,
    b: f64,
    c: f64,
    d: f64,
    offset: Point,
}

impl Transform {
    pub const IDENTITY: Self = Self {
        a: 1.,
        b: 0.,
        c: 0.,
        d: 1.,
        offset: Point { x: 0.0, y: 0.0 },
    };

    pub fn place(self, data: &Value, kind: &str) -> (Self, Option<Geometry>) {
        let shape = local(data, kind);
        let transform = shape
            .as_ref()
            .map_or(self, |shape| self.rotate(data, shape));
        (transform, shape)
    }

    pub fn child_origin(self, data: &Value) -> Self {
        self.translate(
            number(data, "Left").unwrap_or(0.0),
            number(data, "Top").unwrap_or(0.0),
        )
    }

    pub fn matrix(self) -> [f64; 6] {
        [self.a, self.b, self.c, self.d, self.offset.x, self.offset.y]
    }

    fn rotated(self) -> bool {
        self.b.abs() > 1e-12
            || self.c.abs() > 1e-12
            || (self.a - 1.).abs() > 1e-12
            || (self.d - 1.).abs() > 1e-12
    }

    fn apply(self, p: Point) -> Point {
        Point {
            x: self.a * p.x + self.c * p.y + self.offset.x,
            y: self.b * p.x + self.d * p.y + self.offset.y,
        }
    }

    pub fn map(self, x: f64, y: f64) -> (f64, f64) {
        let p = self.apply(Point { x, y });
        (p.x, p.y)
    }

    /// The same viewport fit, stretch and child rotation in reverse.
    pub fn inverse(self, x: f64, y: f64) -> (f64, f64) {
        let det = self.a * self.d - self.b * self.c;
        let (x, y) = (x - self.offset.x, y - self.offset.y);
        (
            (self.d * x - self.c * y) / det,
            (self.a * y - self.b * x) / det,
        )
    }

    pub fn scale(self, horizontal: f64, vertical: f64) -> Self {
        Self {
            a: self.a * horizontal,
            b: self.b * horizontal,
            c: self.c * vertical,
            d: self.d * vertical,
            ..self
        }
    }

    pub fn compose(self, local: Self) -> Self {
        Self {
            a: self.a * local.a + self.c * local.b,
            b: self.b * local.a + self.d * local.b,
            c: self.a * local.c + self.c * local.d,
            d: self.b * local.c + self.d * local.d,
            offset: self.apply(local.offset),
        }
    }

    pub fn translate(self, x: f64, y: f64) -> Self {
        Self {
            offset: self.apply(Point { x, y }),
            ..self
        }
    }

    pub fn rotate(self, data: &Value, shape: &Geometry) -> Self {
        let degrees = number(data, "RotationAngle").unwrap_or(0.0) % 360.0;
        if degrees == 0.0 {
            return self;
        }
        let x = number(data, "RotationCenterX").unwrap_or(0.0);
        let y = number(data, "RotationCenterY").unwrap_or(0.0);
        let center = shape.center();
        let placement = &data["RotationCenterPlacement"];
        let (px, py) = if placement == "AbsoluteToContainer" || placement == "2" || placement == 2 {
            (x, y)
        } else if placement == "NormedFromCenter" || placement == "1" || placement == 1 {
            (
                center.x + x * shape.width / 2.0,
                center.y + y * shape.height / 2.0,
            )
        } else {
            (center.x + x, center.y + y)
        };
        let (sin, cos) = degrees.to_radians().sin_cos();
        self.compose(Self {
            a: cos,
            b: sin,
            c: -sin,
            d: cos,
            offset: Point {
                x: (1.0 - cos) * px + sin * py,
                y: (1.0 - cos) * py - sin * px,
            },
        })
    }
}
