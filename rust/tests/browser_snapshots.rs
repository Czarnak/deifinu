//! Compare the actual raster from the native renderer with the existing
//! Playwright references. Leave glyph shapes and anti-aliased edges to the
//! platform: only sample interiors that are flat in the browser image.
use deifinu::{
    bundle::{Document, tags},
    render::{Simulation, text},
};
use resvg::tiny_skia::Pixmap;
use std::path::Path;

fn compare(screen: &str, scenario: Option<usize>, snapshot: &str) -> anyhow::Result<()> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
    let doc = Document::open(&root.join("examples/render-demo.deifinu"))?;
    let screen = &doc.screens[doc.screen(screen)?];
    let device = tags::device(text(&screen["sourcePath"]), "screens");
    let values = tags::Inventory::read(&doc, device.as_deref()).values(&doc, scenario);
    let native = Simulation {
        document: &doc,
        tags: &values,
        language: "en-US",
        wireframe: false,
        alternate: false,
    }
    .render(screen)?;
    let browser = Pixmap::load_png(root.join("web/visual/snapshots").join(snapshot))?;
    assert_eq!(native.width(), browser.width());
    assert_eq!(native.height(), browser.height());
    let mut samples = 0;
    let mut differences = 0;
    for y in (8..browser.height() - 8).step_by(4) {
        for x in (8..browser.width() - 8).step_by(4) {
            let at = |px, py| ((py * browser.width() + px) * 4) as usize;
            let index = at(x, y);
            let expected = &browser.data()[index..index + 4];
            if !(y - 8..=y + 8).all(|row| {
                (x - 8..=x + 8).all(|col| browser.data()[at(col, row)..][..4] == *expected)
            }) {
                continue;
            }
            samples += 1;
            if native.data()[index..index + 4]
                .iter()
                .zip(expected)
                .any(|(a, b)| a.abs_diff(*b) > 2)
            {
                differences += 1;
            }
        }
    }
    // Text advances differ across platforms. A moved or recolored panel
    // should exceed the allowance even if the rest of the screen matches.
    assert!(samples > 500, "Too few stable samples in {snapshot}");
    assert!(
        differences * 100 <= samples,
        "{snapshot}: {differences} of {samples} interior pixels differ"
    );
    Ok(())
}

#[test]
fn overview_with_group_opacity_and_embedded_screen() -> anyhow::Result<()> {
    compare("Overview", None, "overview.png")
}

#[test]
fn detail_shapes_and_paint_order() -> anyhow::Result<()> {
    compare("Detail", None, "detail.png")
}

#[test]
fn scenarios_change_the_native_and_browser_pixels_together() -> anyhow::Result<()> {
    compare("Dynamics", Some(0), "dynamics-all-ok.png")?;
    compare("Dynamics", Some(1), "dynamics-faulted.png")
}
