//! One rasterizer for desktop previews and CLI captures. All geometry is in
//! engineering pixels. The desktop scales only the finished frame.
mod controls;
mod dynamics;
mod style;
use crate::bundle::array;
use crate::projection::{Geometry, Transform};
use anyhow::{Context, Result, ensure};
pub use dynamics::{Simulation, display, number, text};
use resvg::{tiny_skia::Pixmap, usvg};
use serde_json::Value;
use std::fmt::Write;
use std::sync::{Arc, LazyLock};
pub(crate) use style::argb;
use style::paint;

pub fn nodes(screen: &Value) -> Vec<&Value> {
    fn walk<'a>(node: &'a Value, items: &mut Vec<&'a Value>) {
        if node["geometry"].is_object() {
            items.push(node)
        }
        for child in array(&node["children"]) {
            walk(child, items)
        }
    }
    let mut items = Vec::new();
    walk(&screen["root"], &mut items);
    items
}

fn escaped(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn size(v: &Value, key: &str) -> f64 {
    number(&v[key]).unwrap_or_default().clamp(-1e6, 1e6)
}
fn hidden(properties: &Value) -> bool {
    properties["Visible"] == false || text(&properties["Visible"]).eq_ignore_ascii_case("false")
}

static FONTS: LazyLock<Arc<usvg::fontdb::Database>> = LazyLock::new(|| {
    let mut db = usvg::fontdb::Database::new();
    db.load_system_fonts();
    Arc::new(db)
});

struct Canvas {
    svg: String,
    remaining: usize,
}

impl Simulation<'_> {
    pub fn render(&self, screen: &Value) -> Result<Pixmap> {
        let (w, h) = (
            size(screen, "width").ceil() as u32,
            size(screen, "height").ceil() as u32,
        );
        ensure!(
            w > 0 && h > 0 && w <= 16384 && h <= 16384 && w * h <= 16_777_216,
            "Unsupported screen dimensions {w} × {h}"
        );
        let mut canvas = Canvas {
            svg: format!(
                "<svg xmlns='http://www.w3.org/2000/svg' xmlns:xlink='http://www.w3.org/1999/xlink' width='{w}' height='{h}'>"
            ),
            remaining: 50_000,
        };
        self.screen(&mut canvas, screen, 0)?;
        canvas.svg.push_str("</svg>");
        let mut options = usvg::Options {
            fontdb: FONTS.clone(),
            ..Default::default()
        };
        // Only resolve bundle keys. An imported SVG cannot load local files,
        // external images or nested data resources.
        options.image_href_resolver.resolve_data = Box::new(|_, _, _| None);
        options.image_href_resolver.resolve_string = Box::new(|href, opts| {
            let path = href.strip_prefix("bundle:")?;
            let bytes = self.document.files.get(path)?;
            if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
                let width = u32::from_be_bytes(bytes.get(16..20)?.try_into().ok()?);
                let height = u32::from_be_bytes(bytes.get(20..24)?.try_into().ok()?);
                if width.checked_mul(height)? > 16_777_216 {
                    return None;
                }
                return Some(usvg::ImageKind::PNG(Arc::new(bytes.clone())));
            }
            if path.to_lowercase().ends_with(".svg") && bytes.len() <= 4 * 1024 * 1024 {
                let resolver = usvg::ImageHrefResolver::default_data_resolver();
                return resolver("image/svg+xml", Arc::new(bytes.clone()), opts);
            }
            None
        });
        let tree = usvg::Tree::from_str(&canvas.svg, &options)?;
        let mut pixels = Pixmap::new(w, h).context("Cannot allocate the screen preview")?;
        resvg::render(&tree, Default::default(), &mut pixels.as_mut());
        Ok(pixels)
    }

    fn screen(&self, canvas: &mut Canvas, screen: &Value, depth: usize) -> Result<()> {
        let fill = paint(
            "fill",
            &screen["root"]["properties"]["BackColor"],
            0xffc0c0c0,
        );
        write!(
            canvas.svg,
            "<rect width='{}' height='{}' {fill}/>",
            size(screen, "width"),
            size(screen, "height")
        )?;
        self.children(canvas, screen, &screen["root"], depth, Transform::IDENTITY)
    }

    fn children(
        &self,
        canvas: &mut Canvas,
        screen: &Value,
        parent: &Value,
        depth: usize,
        origin: Transform,
    ) -> Result<()> {
        for node in array(&parent["children"]) {
            canvas.consume()?;
            let p = self.properties(screen, node);
            if !self.wireframe
                && (hidden(&p) || node["visible"] == false && p["Dynamics"]["Visible"].is_null())
            {
                continue;
            }
            if node["kind"] == "layer" {
                self.children(canvas, screen, node, depth, origin)?;
                continue;
            }
            // Use the effective local properties, including simulated bindings.
            // Applying them to the projected bounding box would rotate it twice.
            let kind = text(&node["objectType"]);
            let (placed, local) = origin.place(&p, kind);
            let shape = local.map(|shape| (placed, shape)).or_else(|| {
                Geometry::projected(&node["geometry"]).map(|shape| (Transform::IDENTITY, shape))
            });
            if node["kind"] != "group"
                && let Some((transform, geom)) = shape
            {
                canvas.begin_shape(transform, &geom)?;
                let (w, h) = (geom.width, geom.height);
                let path = text(&node["faceplate"]["path"]);
                if !self.wireframe
                    && kind == "HmiScreenWindow"
                    && depth < 6
                    && let Some(nested) = self
                        .document
                        .screens
                        .iter()
                        .find(|s| s["name"] == p["Screen"])
                {
                    canvas.viewport(w, h, size(nested, "width"), size(nested, "height"))?;
                    self.screen(canvas, nested, depth + 1)?;
                    canvas.svg.push_str("</svg>");
                } else if !self.wireframe
                    && kind == "HmiFaceplateContainer"
                    && let Some(fp) = self.document.definitions.get(path)
                {
                    let root = &fp["faceplate"]["properties"];
                    canvas.viewport(w, h, size(root, "Width"), size(root, "Height"))?;
                    for item in array(&fp["screenItems"]) {
                        canvas.consume()?;
                        let props = self.faceplate_properties(&p, item);
                        if hidden(&props) {
                            continue;
                        }
                        let item_kind = text(&item["type"]);
                        let (placement, Some(shape)) = Transform::IDENTITY.place(&props, item_kind)
                        else {
                            continue;
                        };
                        canvas.begin_shape(placement, &shape)?;
                        self.shape(&mut canvas.svg, item_kind, &props, &shape, path)?;
                        canvas.svg.push_str("</g>");
                    }
                    canvas.svg.push_str("</svg>");
                } else {
                    self.shape(&mut canvas.svg, kind, &p, &geom, "")?;
                }
                canvas.svg.push_str("</g>");
            }
            self.children(canvas, screen, node, depth, placed.child_origin(&p))?;
        }
        Ok(())
    }

    fn shape(
        &self,
        svg: &mut String,
        kind: &str,
        p: &Value,
        geom: &Geometry,
        definition: &str,
    ) -> Result<()> {
        let (w, h) = (geom.width, geom.height);
        let open = matches!(
            kind,
            "HmiLine" | "HmiPolyline" | "HmiCircularArc" | "HmiEllipticalArc"
        );
        let (fill, stroke, width) = if self.wireframe {
            ("fill='none'".into(), "stroke='#657d91'".into(), 1.)
        } else if open {
            (
                "fill='none'".into(),
                paint("stroke", &p["LineColor"], 0xff7d7d85),
                size(p, "LineWidth").max(1.),
            )
        } else {
            style::area(kind, p, definition.is_empty())
        };
        if let Some(points) = &geom.points {
            let element = if open { "polyline" } else { "polygon" };
            write!(
                svg,
                "<{element} {fill} {stroke} stroke-width='{width}' points='"
            )?;
            for pt in points {
                write!(svg, "{},{} ", pt.x - geom.x, pt.y - geom.y)?;
            }
            svg.push_str("'/>");
        } else if matches!(kind, "HmiEllipse" | "HmiCircle") {
            write!(
                svg,
                "<ellipse cx='{0}' cy='{1}' rx='{0}' ry='{1}' {fill} {stroke} stroke-width='{width}'/>",
                w / 2.,
                h / 2.
            )?;
        } else {
            write!(
                svg,
                "<rect width='{w}' height='{h}' {fill} {stroke} stroke-width='{width}'/>"
            )?;
        }
        if self.wireframe {
            return Ok(());
        }
        match kind {
            "HmiBar" | "HmiSlider" => controls::meter(svg, p, w, h, kind == "HmiSlider")?,
            "HmiToggleSwitch" => controls::switch(svg, p, w, h)?,
            "HmiClock" => controls::clock(svg, p, w, h)?,
            _ => {}
        }
        let alternate = kind == "HmiToggleSwitch" && controls::toggle_on(p);
        let mut label = if alternate && !p["AlternateText"].is_null() {
            display(&p["AlternateText"])
        } else {
            display(&p["Text"])
        };
        if p["Graphic"].is_object() || !matches!(text(&p["Graphic"]), "" | "(none)") {
            let path = if let Some(relative) = p["Graphic"]["graphic"].as_str() {
                definition
                    .rsplit_once('/')
                    .map(|(dir, _)| format!("{dir}/{relative}"))
            } else {
                self.document
                    .graphics
                    .get(text(&p["Graphic"]).trim_start_matches("GraphicCollection."))
                    .cloned()
            };
            if let Some(key) = path.filter(|s| self.document.files.contains_key(s)) {
                write!(
                    svg,
                    "<image width='{w}' height='{h}' xlink:href='bundle:{}'/>",
                    escaped(&key)
                )?;
            } else {
                label = "Missing graphic".into();
            }
        }
        if kind == "HmiIOField" || kind == "HmiSymbolicIOField" && label.is_empty() {
            label = match (number(&p["ProcessValue"]), text(&p["OutputFormat"])) {
                (Some(n), "{F1}") => format!("{n:.1}"),
                (Some(n), "{F2}") => format!("{n:.2}"),
                _ => display(&p["ProcessValue"]),
            };
            if let Some(unit) = p["Unit"].as_str() {
                label.push(' ');
                label.push_str(unit);
            }
        }
        if matches!(kind, "HmiFaceplateContainer" | "HmiScreenWindow") {
            label = display(&p["ContainedType"]);
            if label.is_empty() {
                label = display(&p["Screen"])
            }
        }
        if !label.is_empty() {
            let color = paint("fill", &p["ForeColor"], 0xff000000);
            let mut font = text(&p["Font"]).split(';');
            let px = font
                .nth(1)
                .and_then(|s| s.parse::<u32>().ok())
                .unwrap_or(14)
                .clamp(4, 512);
            let weight = if font.next_back() == Some("700") {
                700
            } else {
                400
            };
            let (anchor, x) = match text(&p["HorizontalTextAlignment"]) {
                _ if kind == "HmiToggleSwitch" => {
                    let offset = h.min(w / 2.) / 2.;
                    ("middle", w / 2. + if alternate { offset } else { -offset })
                }
                "Left" => ("start", 3.),
                "Right" => ("end", w - 3.),
                _ => ("middle", w / 2.),
            };
            let y = h / 2. + f64::from(px) * 0.34;
            write!(
                svg,
                "<text x='{x}' y='{y}' text-anchor='{anchor}' {color} font-size='{px}' font-weight='{weight}' font-family='Arial, Liberation Sans, DejaVu Sans, sans-serif'>{}</text>",
                escaped(&label)
            )?;
        }
        Ok(())
    }
}

impl Canvas {
    fn begin_shape(&mut self, transform: Transform, geom: &Geometry) -> Result<()> {
        let values = transform.translate(geom.x, geom.y).matrix();
        ensure!(
            values.iter().all(|n| n.abs() <= 1e6)
                && (0.0..=1e6).contains(&geom.width)
                && (0.0..=1e6).contains(&geom.height),
            "Unsupported object bounds"
        );
        let [a, b, c, d, e, f] = values;
        write!(self.svg, "<g transform='matrix({a} {b} {c} {d} {e} {f})'>")?;
        Ok(())
    }

    fn consume(&mut self) -> Result<()> {
        ensure!(
            self.remaining > 0 && self.svg.len() < 32 * 1024 * 1024,
            "Too many objects to render"
        );
        self.remaining -= 1;
        Ok(())
    }
    fn viewport(&mut self, w: f64, h: f64, inner_w: f64, inner_h: f64) -> Result<()> {
        write!(
            self.svg,
            "<svg width='{w}' height='{h}' viewBox='0 0 {} {}'>",
            inner_w.max(1.),
            inner_h.max(1.)
        )?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bundle::Document;
    use std::path::Path;

    #[test]
    fn control_interiors_render_over_transparent_backgrounds() {
        let source = crate::projection::parse(
            "Screens:
  Main:
    Width: 600
    Height: 320
    Layers:
      Base:
        Items:
          Bar: { ObjectType: HmiBar, Width: 80, Height: 320, ProcessValue: 25 }
          Slider: { ObjectType: HmiSlider, Left: 80, Width: 120, Height: 320 }
          Switch: { ObjectType: HmiToggleSwitch, Left: 200, Width: 80, Height: 40 }
          Clock: { ObjectType: HmiClock, Left: 280, Width: 320, Height: 320 }
",
            &mut 1_000,
        )
        .unwrap();
        let screen = crate::projection::project("Main.screen.hmi.yml", &source).unwrap();
        let sim = Simulation {
            document: &Document::default(),
            language: "en-US",
            tags: &Default::default(),
            alternate: false,
            wireframe: false,
        };
        let image = sim.render(&screen).unwrap();
        let pixel = |x: usize, y: usize| &image.data()[(y * 600 + x) * 4..][..3];
        assert_eq!(pixel(55, 180), [135, 190, 50]);
        assert_eq!(pixel(90, 60), [230, 230, 235]);
        assert_eq!(pixel(250, 20), [172, 173, 180]);
        assert_eq!(pixel(440, 160), [50, 181, 236]);
    }

    #[test]
    fn desktop_rectangle_with_omitted_style_is_visible_and_can_be_recolored() {
        let source = crate::projection::parse(
            "Screens:
  Main:
    Width: 160
    Height: 90
    Layers:
      Base:
        Items:
          Panel: { ObjectType: HmiRectangle, Width: 96, Height: 48 }
          Circle: { ObjectType: HmiCircle, CenterX: 120, CenterY: 24, Radius: 20, BackColor: SteelBlue }
", &mut 1_000).unwrap();
        let screen = crate::projection::project("Main.screen.hmi.yml", &source).unwrap();
        let sim = Simulation {
            document: &Document::default(),
            language: "en-US",
            tags: &Default::default(),
            alternate: false,
            wireframe: false,
        };
        let image = sim.render(&screen).unwrap();
        let pixel = |x: usize, y: usize| &image.data()[(y * 160 + x) * 4..][..3];
        assert_eq!(pixel(48, 24), [200, 205, 215]);
        assert_eq!(pixel(120, 24), [70, 130, 180]);
        assert_eq!(pixel(48, 60), [192, 192, 192]);
    }

    #[test]
    fn mixer_replays_tag_changes_and_translations() {
        let doc = Document::open(Path::new("../examples/render-demo.deifinu")).unwrap();
        let screen = &doc.screens[doc.screen("Dynamics").unwrap()];
        for (scenario, language, label, color) in [
            (0, "en-US", "Ready", [41, 132, 94]),
            (1, "en-US", "Needs attention", [182, 53, 74]),
            (1, "pl-PL", "Wymaga uwagi", [182, 53, 74]),
        ] {
            let sim = Simulation {
                document: &doc,
                tags: &doc.scenario(Some(scenario)),
                language,
                alternate: false,
                wireframe: false,
            };
            let item = array(&screen["root"]["children"][0]["children"])
                .iter()
                .find(|v| v["name"] == "Localized status")
                .unwrap();
            assert_eq!(sim.properties(screen, item)["Text"], label);
            let image = sim.render(screen).unwrap();
            assert_eq!(&image.data()[(720 * 82 + 25) * 4..][..3], &color);
            assert_eq!(image.width(), 720);
        }
    }

    #[test]
    fn screen_geometry_is_rotated_exactly_once_and_inherits_the_group_pivot() {
        let doc = Document::default();
        let data = crate::projection::parse(r#"
Screens:
  Main:
    Width: 100
    Height: 100
    BackColor: '0xFFFFFFFF'
    Layers:
      Base:
        Items:
          Panel: { ObjectType: HmiRectangle, Left: 10, Top: 20, Width: 40, Height: 10, RotationAngle: 90, BackColor: '0xFFFF0000' }
          Beam: { ObjectType: HmiLine, Left: 65, Top: 25, X2: 20, RotationAngle: 90, LineWidth: 3, LineColor: '0xFF00FF00' }
          Pivot:
            ObjectType: HmiGroup
            Left: 10
            Top: 60
            Width: 40
            Height: 20
            RotationAngle: 90
            RotationCenterPlacement: AbsoluteToContainer
            RotationCenterX: 30
            RotationCenterY: 65
            Items:
              Child: { ObjectType: HmiRectangle, Width: 10, Height: 5, BackColor: '0xFF0000FF' }
          Rotate:
            ObjectType: HmiRectangle
            Left: 55
            Top: 65
            Width: 40
            Height: 10
            BackColor: '0xFF000000'
            RotationAngle: 30
            Dynamics:
              RotationAngle: { ObjectType: HmiTagDynamic, Tag: Angle }
"#,&mut 10_000).unwrap();
        let screen = crate::projection::project("Main.screen.hmi.yml", &data).unwrap();
        let sim = Simulation {
            document: &doc,
            language: "en-US",
            tags: &std::collections::BTreeMap::from([("Angle".into(), 90.into())]),
            alternate: false,
            wireframe: false,
        };
        let image = sim.render(&screen).unwrap();
        let pixel = |x: usize, y: usize| &image.data()[(y * 100 + x) * 4..][..3];
        assert_eq!(pixel(30, 8), [255, 0, 0]);
        assert_eq!(pixel(15, 25), [255, 255, 255]);
        assert_eq!(pixel(75, 16), [0, 255, 0]);
        assert_eq!(pixel(32, 47), [0, 0, 255]);
        assert_eq!(pixel(75, 53), [0, 0, 0]);
    }
}
