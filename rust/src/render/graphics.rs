//! Images are resolved only against bundle entries. Intrinsic-size and tiled
//! previews use the very same format and resource limits as stretched images.
use super::{FONTS, escaped, style};
use anyhow::Result;
use resvg::usvg;
use serde_json::Value;
use std::fmt::Write;
use std::sync::Arc;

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
    if path.to_lowercase().ends_with(".svg")
        && bytes.len() <= 4 * 1024 * 1024
        && !bytes.starts_with(&[0x1f, 0x8b])
    {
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
