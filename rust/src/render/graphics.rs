//! Images are resolved only against bundle entries. Intrinsic-size and tiled
//! previews use the very same format and resource limits as stretched images.
use super::{FONT_RESOLVER, escaped, style};
use anyhow::{Result, ensure};
use resvg::usvg;
use serde_json::Value;
use std::collections::BTreeMap;
use std::fmt::Write;
use std::sync::Arc;

/// Project references have one exact prefix. Bare faceplate references
/// are relative to the owning definition, never another placement.
pub(super) fn path(
    doc: &crate::bundle::Document,
    definition: &str,
    graphic: &Value,
) -> Option<String> {
    let name = graphic.as_str().or_else(|| graphic["graphic"].as_str())?;
    if let Some(key) = name.strip_prefix("GraphicCollection.") {
        return doc.graphics.get(key).cloned();
    }
    if name.contains(['\\', ':', '\0']) || name.split('/').any(|p| matches!(p, "" | "." | "..")) {
        return None;
    }
    if definition.is_empty() && !name.contains('/') {
        return doc.graphics.get(name).cloned();
    }
    let path = match definition.rsplit_once('/') {
        Some((dir, _)) => format!("{dir}/{name}"),
        None => name.to_owned(),
    };
    doc.files.contains_key(&path).then_some(path)
}

/// Keep one validated entry per bundle path, including failed lookups. usvg
/// asks for the image once per placement, and resvg still decodes each PNG
/// during painting, so bound repeated work as well as individual assets.
#[derive(Default, Debug)]
pub(super) struct Assets {
    entries: BTreeMap<String, Option<Image>>,
    source_bytes: usize,
    pixels: u64,
    svg_nodes: usize,
}

struct Image {
    kind: usvg::ImageKind,
    size: (f64, f64),
    svg_nodes: usize,
}

impl std::fmt::Debug for Image {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_tuple("Image").field(&self.size).finish()
    }
}

impl Assets {
    pub(super) fn prepare(
        &mut self,
        doc: &crate::bundle::Document,
        definition: &str,
        graphic: &Value,
    ) -> Result<bool> {
        let Some(path) = path(doc, definition, graphic) else {
            return Ok(false);
        };
        let Some(bytes) = doc.files.get(&path) else {
            return Ok(false);
        };
        let png = bytes.starts_with(b"\x89PNG\r\n\x1a\n");
        if png {
            let Some((w, h)) = png_dimensions(bytes) else {
                return Ok(false);
            };
            self.pixels += u64::from(w) * u64::from(h);
            ensure!(
                self.pixels <= 67_108_864,
                "Scene exceeds the graphic pixel limit"
            );
        } else if !supported_svg(&path, bytes) {
            return Ok(false);
        }
        self.source_bytes = self.source_bytes.saturating_add(bytes.len());
        ensure!(
            self.source_bytes <= 128 * 1024 * 1024,
            "Scene exceeds the graphic data limit"
        );
        let entry = self
            .entries
            .entry(path)
            .or_insert_with(|| decode(bytes, png));
        let Some(image) = entry else { return Ok(false) };
        self.svg_nodes += image.svg_nodes;
        ensure!(
            self.svg_nodes <= 200_000,
            "Scene exceeds the SVG object limit"
        );
        Ok(true)
    }

    pub(super) fn size(&self, path: &str) -> Option<(f64, f64)> {
        Some(self.entries.get(path)?.as_ref()?.size)
    }

    pub(super) fn resolve(&self, path: &str) -> Option<usvg::ImageKind> {
        Some(self.entries.get(path)?.as_ref()?.kind.clone())
    }
}

fn supported_svg(path: &str, bytes: &[u8]) -> bool {
    path.to_ascii_lowercase().ends_with(".svg")
        && !bytes.is_empty()
        && bytes.len() <= 4 * 1024 * 1024
        && !bytes.starts_with(&[0x1f, 0x8b])
}

fn png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.get(8..16)? != b"\x00\x00\x00\x0dIHDR" {
        return None;
    }
    let width = u32::from_be_bytes(bytes.get(16..20)?.try_into().ok()?);
    let height = u32::from_be_bytes(bytes.get(20..24)?.try_into().ok()?);
    (width > 0 && height > 0 && width.checked_mul(height)? <= 16_777_216).then_some((width, height))
}

fn decode(bytes: &[u8], png: bool) -> Option<Image> {
    if png {
        // Use the exact same decoder as resvg. An IHDR alone cannot show
        // that the image can actually be painted.
        let pixels = resvg::tiny_skia::Pixmap::decode_png(bytes).ok()?;
        let size = (f64::from(pixels.width()), f64::from(pixels.height()));
        return Some(Image {
            kind: usvg::ImageKind::PNG(Arc::new(bytes.to_vec())),
            size,
            svg_nodes: 0,
        });
    }
    // usvg disables nested references in sub-SVGs. Restrict inputs to plain
    // SVG so compressed data cannot exceed the source-size bound on expansion.
    let opts = usvg::Options::default();
    let resolvers = usvg::Resolvers {
        image_href: usvg::ImageHrefResolver {
            resolve_data: Box::new(|_, _, _, _| None),
            resolve_string: Box::new(|_, _, _| None),
        },
        font: &*FONT_RESOLVER,
    };
    let tree = usvg::Tree::from_data_nested(bytes, &opts, &resolvers).ok()?;
    let size = (
        f64::from(tree.size().width()),
        f64::from(tree.size().height()),
    );
    if size.0.ceil() * size.1.ceil() > 16_777_216. {
        return None;
    }
    fn count(group: &usvg::Group) -> usize {
        group
            .children()
            .iter()
            .map(|node| match node {
                usvg::Node::Group(g) => 1 + count(g),
                _ => 1,
            })
            .sum()
    }
    let svg_nodes = count(tree.root());
    Some(Image {
        kind: usvg::ImageKind::SVG(tree),
        size,
        svg_nodes,
    })
}

pub(super) fn draw(
    svg: &mut String,
    id: usize,
    scale: f64,
    mode: &Value,
    fill_default: bool,
    (w, h): (f64, f64),
    (path, (iw, ih)): (&str, (f64, f64)),
) -> Result<()> {
    let href = escaped(path);
    let fit = match style::variant(mode).as_str() {
        "0" | "none" | "4" | "tiled" => {
            if matches!(style::variant(mode).as_str(), "4" | "tiled") {
                if super::pattern_fits(scale, iw, ih) {
                    write!(
                        svg,
                        "<defs><pattern id='tile{id}' width='{iw}' height='{ih}' patternUnits='userSpaceOnUse'><image width='{iw}' height='{ih}' xlink:href='bundle:{href}'/></pattern></defs><rect width='{w}' height='{h}' fill='url(#tile{id})'/>"
                    )?;
                }
            } else {
                let (x, y) = ((w - iw) / 2., (h - ih) / 2.);
                write!(
                    svg,
                    "<svg width='{w}' height='{h}' overflow='hidden'><image x='{x}' y='{y}' width='{iw}' height='{ih}' xlink:href='bundle:{href}'/></svg>"
                )?;
            }
            return Ok(());
        }
        "1" | "fill" => "none",
        "2" | "uniform" => "xMidYMid meet",
        "3" | "uniformtofill" => "xMidYMid slice",
        _ if fill_default => "none",
        _ => "xMidYMid meet",
    };
    write!(
        svg,
        "<image width='{w}' height='{h}' preserveAspectRatio='{fit}' xlink:href='bundle:{href}'/>"
    )?;
    Ok(())
}

#[test]
fn image_dimensions_and_scaled_patterns_are_bounded() {
    let mut png = vec![0; 24];
    png[..8].copy_from_slice(b"\x89PNG\r\n\x1a\n");
    png[8..16].copy_from_slice(b"\x00\x00\x00\x0dIHDR");
    png[16..20].copy_from_slice(&4096u32.to_be_bytes());
    png[20..24].copy_from_slice(&4097u32.to_be_bytes());
    assert!(png_dimensions(&png).is_none());
    assert!(!supported_svg("a.svg", &[0x1f, 0x8b]));
    assert!(!super::pattern_fits(1e6, 6., 6.));
    assert!(super::pattern_fits(1., 4096., 4096.));
}

#[cfg(test)]
mod tests {
    use crate::bundle::Document;
    use serde_json::{Value, json};
    use std::path::Path;

    #[test]
    fn repeated_pngs_share_encoded_data_and_count_each_rasterization() {
        let demo = Document::open(Path::new("../examples/render-demo.deifinu")).unwrap();
        let mut assets = super::Assets::default();
        let key = json!("GraphicCollection.Pump badge");
        let path = "graphics/pump-badge.png";
        for _ in 0..2 {
            assert!(assets.prepare(&demo, "", &key).unwrap());
        }
        let png = || match assets.resolve(path).unwrap() {
            resvg::usvg::ImageKind::PNG(bytes) => bytes,
            _ => panic!("Expected a PNG"),
        };
        assert!(std::sync::Arc::ptr_eq(&png(), &png()));
        assert_eq!(assets.entries.len(), 1);
        assert_eq!(assets.pixels, 96 * 60 * 2);
        assets.pixels = 67_108_864;
        assert!(assets.prepare(&demo, "", &key).is_err());
    }

    #[test]
    fn ambiguous_and_excluded_graphics_never_substitute_unnamed_images() {
        let demo = Document::open(Path::new("../examples/render-demo.deifinu")).unwrap();
        let path = "graphics/index.json";
        let index: Value = serde_json::from_slice(&demo.files[path]).unwrap();
        let mut unnamed = index["graphics"][0].clone();
        unnamed["name"] = Value::Null;
        let mut named = index["graphics"][1].clone();
        let alias = "graphic-100";
        named["name"] = alias.into();
        let load = |entries: Value, diagnostics: Value| {
            let mut files = demo.files.clone();
            let mut index = index.clone();
            index["graphics"] = entries;
            index["diagnostics"] = diagnostics;
            files.insert(path.into(), serde_json::to_vec(&index).unwrap());
            Document::from_files(files).unwrap()
        };
        for entries in [json!([unnamed, named]), json!([named, unnamed])] {
            let doc = load(entries, json!([]));
            assert!(!doc.graphics.contains_key(alias));
            assert!(doc.warnings.iter().any(|issue| issue.contains(alias)));
        }
        let stale = json!({"code":"graphic-name-conflict","name":alias,"id":999,"message":"Old association"});
        let doc = load(json!([named]), json!([stale]));
        assert_eq!(doc.graphics[alias], named["file"]);
        assert!(!doc.graphics.contains_key("graphic-101"));
        assert!(
            !load(json!([unnamed]), json!([stale]))
                .graphics
                .contains_key(alias)
        );
        let warning =
            json!({"code":"graphic-reference-unjoined","name":alias,"message":"No screen"});
        assert_eq!(
            load(json!([unnamed]), json!([warning])).graphics[alias],
            unnamed["file"]
        );
        for code in [
            "invalid-graphic",
            "unsupported-graphic",
            "unsupported-image-locale",
            "graphic-reference-unreadable",
        ] {
            let exclusion = json!({"code":code,"id":101,"name":alias,"message":"Unavailable"});
            let doc = load(json!([unnamed]), json!([warning, exclusion]));
            assert!(!doc.graphics.contains_key(alias));
        }
    }
}
