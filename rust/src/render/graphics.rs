//! Images are resolved only against bundle entries. Intrinsic-size and tiled
//! previews use the very same format and resource limits as stretched images.
use super::{FONTS, escaped, style};
use anyhow::Result;
use resvg::usvg;
use serde_json::Value;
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

pub(super) fn available(doc: &crate::bundle::Document, definition: &str, graphic: &Value) -> bool {
    let Some(path) = path(doc, definition, graphic) else {
        return false;
    };
    let Some(bytes) = doc.files.get(&path) else {
        return false;
    };
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        png_dimensions(bytes).is_some()
    } else {
        supported_svg(path.as_str(), bytes)
    }
}

fn supported_svg(path: &str, bytes: &[u8]) -> bool {
    path.to_ascii_lowercase().ends_with(".svg")
        && !bytes.is_empty()
        && bytes.len() <= 4 * 1024 * 1024
        && !bytes.starts_with(&[0x1f, 0x8b])
}

fn png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    let width = u32::from_be_bytes(bytes.get(16..20)?.try_into().ok()?);
    let height = u32::from_be_bytes(bytes.get(20..24)?.try_into().ok()?);
    (width > 0 && height > 0 && width.checked_mul(height)? <= 16_777_216).then_some((width, height))
}

pub(super) fn resolve(
    path: &str,
    bytes: &[u8],
    opts: &usvg::Options<'_>,
) -> Option<usvg::ImageKind> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        png_dimensions(bytes)?;
        return Some(usvg::ImageKind::PNG(Arc::new(bytes.to_vec())));
    }
    // usvg disables nested references in sub-SVGs. Restrict inputs to plain
    // SVG so compressed data cannot exceed the source-size bound on expansion.
    if supported_svg(path, bytes) {
        let resolver = usvg::ImageHrefResolver::default_data_resolver();
        return resolver("image/svg+xml", Arc::new(bytes.to_vec()), opts);
    }
    None
}

fn native_size(path: &str, bytes: &[u8]) -> Option<(f64, f64)> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        let (w, h) = png_dimensions(bytes)?;
        return Some((f64::from(w), f64::from(h)));
    }
    let opts = usvg::Options {
        fontdb: FONTS.clone(),
        ..Default::default()
    };
    let usvg::ImageKind::SVG(tree) = resolve(path, bytes, &opts)? else {
        return None;
    };
    let size = tree.size();
    let (w, h) = (f64::from(size.width()), f64::from(size.height()));
    (w.ceil() * h.ceil() <= 16_777_216.).then_some((w, h))
}

pub(super) fn draw(
    svg: &mut String,
    id: usize,
    scale: f64,
    mode: &Value,
    fill_default: bool,
    (w, h): (f64, f64),
    (path, bytes): (&str, &[u8]),
) -> Result<()> {
    let href = escaped(path);
    let fit = match style::variant(mode).as_str() {
        "0" | "none" | "4" | "tiled" => {
            let Some((iw, ih)) = native_size(path, bytes) else {
                return Ok(());
            };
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
    png[16..20].copy_from_slice(&4096u32.to_be_bytes());
    png[20..24].copy_from_slice(&4097u32.to_be_bytes());
    assert!(native_size("a.png", &png).is_none());
    assert!(resolve("a.png", &png, &Default::default()).is_none());
    assert!(resolve("a.svg", &[0x1f, 0x8b], &Default::default()).is_none());
    assert!(!super::pattern_fits(1e6, 6., 6.));
    assert!(super::pattern_fits(1., 4096., 4096.));
}

#[cfg(test)]
mod tests {
    use crate::bundle::Document;
    use serde_json::{Value, json};
    use std::path::Path;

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
