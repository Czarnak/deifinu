use anyhow::{Context, Result, ensure};
use deifinu::{
    bundle::{Document, array, tags, write_new},
    render::{Simulation, number, text},
};
use serde_json::{Value, json};
use std::path::PathBuf;

#[derive(clap::Subcommand)]
pub enum RenderCommand {
    /// Render a screen and write a sibling .layout.json report.
    Render {
        project: PathBuf,
        #[arg(long)]
        screen: String,
        #[arg(long)]
        out: PathBuf,
        #[arg(long)]
        scenario: Option<String>,
        #[arg(long)]
        language: Option<String>,
        /// Include the evaluated scene in the private layout report.
        #[arg(long)]
        model: bool,
    },
}

impl RenderCommand {
    pub fn run(self) -> Result<bool> {
        let result = self.render();
        let reply = match &result {
            Ok((image, layout)) => {
                json!({"contract":"1.0","command":"render","ok":true,"changed":[image,layout],"hash":null,"diagnostics":[],"data":{"image":image,"layout":layout}})
            }
            Err(error) => {
                json!({"contract":"1.0","command":"render","ok":false,"changed":[],"hash":null,"diagnostics":[{"severity":"error","code":"render_failed","message":format!("{error:#}")}],"data":null})
            }
        };
        println!("{reply}");
        Ok(result.is_ok())
    }

    fn render(self) -> Result<(PathBuf, PathBuf)> {
        let Self::Render {
            project,
            screen,
            out,
            scenario,
            language,
            model,
        } = self;
        let image = std::path::absolute(out)?;
        let layout = image.with_extension("layout.json");
        ensure!(
            image
                .extension()
                .is_some_and(|s| s.eq_ignore_ascii_case("png"))
                && !image.try_exists()?
                && !layout.try_exists()?,
            "Choose a new PNG path with an unused .layout.json companion path."
        );
        let doc = Document::open(&project)?;
        let screen = &doc.screens[doc.screen(&screen)?];
        let index = scenario
            .map(|name| {
                doc.scenarios
                    .iter()
                    .position(|v| v["name"] == name)
                    .context("Unknown scenario")
            })
            .transpose()?;
        let language = language
            .as_deref()
            .unwrap_or_else(|| text(&doc.manifest["languages"][0]));
        let scope = tags::device(text(&screen["sourcePath"]), "screens");
        let values = tags::Inventory::read(&doc, scope.as_deref()).values(&doc, index);
        let sim = Simulation {
            document: &doc,
            tags: &values,
            language,
            wireframe: false,
            alternate: false,
        };
        let scene = sim.scene(screen, &Default::default())?;
        let pixels = sim.render_scene(&scene)?;
        let mut report = Report::default();
        let viewport = [0., 0., pixels.width() as f64, pixels.height() as f64];
        report.measure(&sim, screen, &screen["root"], viewport, None);
        let mut data = json!({"version":1,"screen":{"name":screen["name"],"sourcePath":screen["sourcePath"],"width":pixels.width(),"height":pixels.height()},
            "language":language,"issues":report.issues,"overlapsTruncated":report.truncated,"renderIssues":doc.warnings});
        if model {
            data["model"] = serde_json::from_slice(&scene.model(screen, language)?)?;
        }
        let png = pixels.encode_png()?;
        write_new(&layout, &serde_json::to_vec_pretty(&data)?)?;
        if let Err(error) = write_new(&image, &png) {
            let _ = std::fs::remove_file(&layout);
            return Err(error);
        }
        Ok((image, layout))
    }
}

#[derive(Default)]
struct Report {
    issues: Vec<Value>,
    comparisons: usize,
    truncated: bool,
}

fn bounds([left, top, right, bottom]: [f64; 4]) -> Value {
    json!({"left":left,"top":top,"right":right,"bottom":bottom})
}

impl Report {
    fn measure(
        &mut self,
        sim: &Simulation,
        screen: &Value,
        parent: &Value,
        viewport: [f64; 4],
        layer: Option<&str>,
    ) {
        let mut siblings = Vec::new();
        for node in array(&parent["children"]) {
            let layer = if node["kind"] == "layer" {
                node["name"].as_str()
            } else {
                layer
            };
            let props = sim.properties(screen, node);
            if props["Visible"] == false
                || text(&props["Visible"]).eq_ignore_ascii_case("false")
                || node["visible"] == false
            {
                continue;
            }
            self.measure(sim, screen, node, viewport, layer);
            if node["kind"] != "item" || node["geometry"].is_null() {
                continue;
            }
            let [x, y, w, h] = ["x", "y", "width", "height"]
                .map(|k| number(&node["geometry"][k]).unwrap_or_default());
            let object = json!({"name":node["name"],"id":node["id"],"layer":layer});
            let rect = [x, y, x + w, y + h];
            if x < -0.5 || y < -0.5 || x + w > viewport[2] + 0.5 || y + h > viewport[3] + 0.5 {
                self.issues.push(json!({"code":"outside_screen","object":object,"bounds":bounds(rect),"viewport":bounds(viewport)}));
            }
            siblings.push((rect, object));
        }
        siblings.sort_by(|a, b| a.0[0].total_cmp(&b.0[0]));
        for (i, (a, first)) in siblings.iter().enumerate() {
            for (b, second) in &siblings[i + 1..] {
                if b[0] >= a[2] - 0.5 {
                    break;
                }
                self.comparisons += 1;
                if self.comparisons > 250_000 || self.issues.len() >= 1000 {
                    self.truncated = true;
                    return;
                }
                let area = [b[0], a[1].max(b[1]), a[2].min(b[2]), a[3].min(b[3])];
                if area[3] - area[1] > 0.5 && area[2] - area[0] > 0.5 {
                    self.issues.push(
                        json!({"code":"overlap","objects":[first,second],"overlap":bounds(area)}),
                    );
                }
            }
        }
    }
}
