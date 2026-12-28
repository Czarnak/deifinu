//! One rasterizer for desktop previews and CLI captures. All geometry is in
//! engineering pixels. The desktop scales only the finished frame.
pub mod controls;
mod dynamics;
mod flash;
pub use flash::FlashPhases;
mod graphics;
pub mod io;
mod labels;
mod language;
mod model;
pub use language::language_id;
mod plate;
mod scene;
mod shapes;
mod style;
use crate::bundle::array;
use crate::projection::{Geometry, Transform};
use anyhow::{Context, Result, ensure};
pub use dynamics::expression::expression_tags;
pub use dynamics::{Simulation, display, identity_converter, number, text, typed};
pub use plate::{PlateValues, plate_alias, plate_scalar_type, plate_start, plate_values};
use resvg::{tiny_skia::Pixmap, usvg};
pub use scene::{
    Address, Hit, Overlays, PreviewOptions, Route, Scene, Step, blocked_plate_items,
    child_definition, plate_restricted, resolve_screen, restricted, script_bounds,
};
use serde_json::Value;
pub use shapes::line_end;
use std::fmt::Write;
use std::sync::{Arc, LazyLock};
pub use style::argb;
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
static FONTS: LazyLock<Arc<usvg::fontdb::Database>> = LazyLock::new(|| {
    let mut db = usvg::fontdb::Database::new();
    db.load_system_fonts();
    Arc::new(db)
});
static FONT_RESOLVER: LazyLock<usvg::FontdbResolver> =
    LazyLock::new(|| usvg::FontdbResolver::new(|| FONTS.clone()));

// resvg allocates pattern pixmaps in transformed coordinates before clipping.
fn pattern_fits(scale: f64, w: f64, h: f64) -> bool {
    (w * scale).ceil().max(1.) * (h * scale).ceil().max(1.) <= 16_777_216.
}

// resvg isolates groups with opacity or clips in temporary RGBA buffers.
// Siblings share the budget, but a parent buffer lives until all its
// descendants have been composited. Check in transformed pixels.
fn check_layers(group: &usvg::Group, mut pixels: f64) -> Result<()> {
    if group.should_isolate()
        && let Some(bounds) = group.abs_layer_bounding_box()
    {
        pixels -=
            (f64::from(bounds.width()).ceil() + 4.) * (f64::from(bounds.height()).ceil() + 4.);
        ensure!(pixels >= 0., "Nested graphics exceed the compositing limit");
    }
    for node in group.children() {
        if let usvg::Node::Group(child) = node {
            check_layers(child, pixels)?;
        }
    }
    Ok(())
}

struct Canvas {
    svg: String,
    remaining: usize,
    scale: f64,
    now: chrono::NaiveDateTime,
}

impl Simulation<'_> {
    pub fn render(&self, screen: &Value) -> Result<Pixmap> {
        self.render_with(screen, &Overlays::default())
    }

    /// Static previews use the original capture time so CLI exports do not
    /// vary with the machine's time zone or the timing of the command.
    pub fn render_scene(&self, scene: &Scene) -> Result<Pixmap> {
        let now = self.document.manifest["createdAt"]
            .as_str()
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|dt| dt.naive_local())
            .unwrap_or(chrono::DateTime::UNIX_EPOCH.naive_utc());
        self.render_scene_at(scene, now)
    }

    pub fn render_scene_at(&self, scene: &Scene, now: chrono::NaiveDateTime) -> Result<Pixmap> {
        let root = scene.items.first().context("Missing screen root")?;
        let (w, h) = (root.bounds[2].ceil() as u32, root.bounds[3].ceil() as u32);
        ensure!(
            w > 0 && h > 0 && w <= 16384 && h <= 16384 && w * h <= 16_777_216,
            "Unsupported screen dimensions {w} × {h}"
        );
        let mut canvas = Canvas {
            svg: format!(
                "<svg xmlns='http://www.w3.org/2000/svg' xmlns:xlink='http://www.w3.org/1999/xlink' width='{w}' height='{h}'>"
            ),
            remaining: 50_000,
            scale: 1.,
            now,
        };
        canvas.svg.push_str(controls::PAINTS);
        scene.draw(self, &mut canvas)?;
        canvas.svg.push_str("</svg>");
        let options = usvg::Options::default();
        // Only resolve bundle keys. An imported SVG cannot load local files,
        // external images or nested data resources.
        let resolvers = usvg::Resolvers {
            image_href: usvg::ImageHrefResolver {
                resolve_data: Box::new(|_, _, _, _| None),
                resolve_string: Box::new(|href, _, _| {
                    scene.graphics.resolve(href.strip_prefix("bundle:")?)
                }),
            },
            font: &*FONT_RESOLVER,
        };
        let tree = usvg::Tree::from_str(&canvas.svg, &options, &resolvers)?;
        check_layers(tree.root(), 67_108_864.)?;
        let mut pixels = Pixmap::new(w, h).context("Cannot allocate the screen preview")?;
        resvg::render(&tree, Default::default(), &mut pixels.as_mut());
        Ok(pixels)
    }

    fn shape(
        &self,
        canvas: &mut Canvas,
        hit: &Hit,
        geom: &Geometry,
        definition: &str,
        pressed: bool,
        assets: &graphics::Assets,
    ) -> Result<()> {
        let kind = hit.kind.as_str();
        let p = &hit.properties;
        let (w, h) = (geom.width, geom.height);
        shapes::draw(canvas, kind, p, geom, definition.is_empty(), self.wireframe)?;
        let svg = &mut canvas.svg;
        if self.wireframe {
            return Ok(());
        }
        match kind {
            "HmiBar" | "HmiSlider" => controls::meter(svg, p, w, h, kind == "HmiSlider")?,
            "HmiCheckBoxGroup" => controls::checkboxes(svg, p, w, h)?,
            "HmiClock" => controls::clock(svg, p, w, h, canvas.now, self.language)?,
            _ => {}
        }
        let switch = kind == "HmiToggleSwitch";
        let alternate = pressed || (switch && controls::toggle_on(p));
        let width = if switch {
            let thumb = h.min(w / 2.);
            let offset = if alternate { thumb } else { 0. };
            let width = w - thumb;
            write!(
                svg,
                "<svg x='{offset}' width='{width}' height='{h}' overflow='hidden'>"
            )?;
            width
        } else {
            w
        };
        let caption = if alternate && !typed(p, "AlternateText").is_null() {
            typed(p, "AlternateText")
        } else {
            typed(p, "Text")
        };
        let mut label = if caption.is_object() || caption.is_array() {
            String::new()
        } else {
            display(caption)
        };
        if matches!(kind, "HmiButton" | "HmiToggleSwitch" | "HmiGraphicView") {
            let image = |key: &str| {
                let path = graphics::path(self.document, definition, &p[key])?;
                let size = assets.size(&path)?;
                Some((path, size))
            };
            let alternate_image = alternate
                && !matches!(&p["AlternateGraphic"], Value::Null)
                && !matches!(p["AlternateGraphic"].as_str(), Some("" | "(none)"));
            let image = if alternate_image {
                image("AlternateGraphic").or_else(|| if pressed { image("Graphic") } else { None })
            } else {
                image("Graphic")
            };
            if let Some((path, size)) = image {
                graphics::draw(
                    svg,
                    canvas.remaining,
                    canvas.scale,
                    &p["GraphicStretchMode"],
                    kind == "HmiGraphicView" && definition.is_empty(),
                    (width, h),
                    (&path, size),
                )?;
            }
        }
        let mut trailing_unit = None;
        if matches!(kind, "HmiIOField" | "HmiSymbolicIOField") {
            if kind == "HmiIOField" || caption.is_null() {
                let process = typed(p, "ProcessValue");
                // VCI fields omit an empty initial value. Compiled fields
                // use the numeric fallback when the property is absent.
                let zero = Value::from(0);
                let value = if process.is_null() && !definition.is_empty() {
                    &zero
                } else {
                    process
                };
                label = io::format_io_output(
                    value,
                    text(typed(p, "OutputFormat")),
                    self.language,
                    hit.field_type.as_deref().unwrap_or_default(),
                );
            }
            let unit = typed(p, "Unit");
            let unit = if unit.is_null() {
                typed(p, "UnitText")
            } else {
                unit
            };
            if let Some(unit) = unit.as_str().filter(|u| !u.is_empty()) {
                if hit.input_layout() {
                    trailing_unit = Some(unit);
                } else {
                    label.push(' ');
                    label.push_str(unit);
                }
            }
        }
        if matches!(kind, "HmiFaceplateContainer" | "HmiScreenWindow") {
            label = display(&p["ContainedType"]);
            if label.is_empty() {
                label = display(&p["Screen"])
            }
        }
        if !label.is_empty() || trailing_unit.is_some() {
            labels::draw(
                svg,
                &label,
                trailing_unit,
                p,
                kind,
                (width, h),
                definition.is_empty(),
            )?;
        }
        if switch {
            svg.push_str("</svg>");
            controls::switch(svg, p, w, h)?;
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
