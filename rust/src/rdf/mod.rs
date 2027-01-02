//! Bounded inspection of one Saved compile. Probes and paired exports
//! inspect graphics and lists from the same pinned inputs.
mod catalog;
mod compiled;
mod dependencies;
pub use compiled::Saved;
pub(crate) use compiled::Stamp;
pub use dependencies::Incomplete;
mod identity;
mod lists;
mod live;
mod plates;
mod selection;
#[cfg(test)]
mod tests;

use anyhow::{Context, Result, ensure};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const MIB: usize = 1024 * 1024;
const IDENTIFICATION: &str = "general/ChromIdentification.rdf";
const STAMP: &str = "config/CompileTimestamp.txt";
const MAIN: &str = "general/main.rdf";
const MANIFEST: &str = "DownloadTask.xml";
const UNREADABLE_GRAPHICS: &str = "The selected compile's neutral image library is unreadable.";

// The viewer limits each generated JSON file to 16 MiB. Count the escaped
// representation while writing so a short RDF reference cannot cause a large
// temporary allocation before the bundle validator runs.
struct JsonLimit<W>(usize, W);

impl<W: std::io::Write> std::io::Write for JsonLimit<W> {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        self.0 = self
            .0
            .checked_sub(data.len())
            .ok_or_else(|| std::io::Error::other("JSON exceeds 16 MiB"))?;
        self.1.write_all(data)?;
        Ok(data.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        self.1.flush()
    }
}

fn json_bytes(value: &serde_json::Value) -> Result<Vec<u8>> {
    let mut bytes = vec![];
    crate::wire::write(JsonLimit(16 * MIB, &mut bytes), value)?;
    Ok(bytes)
}

#[derive(Debug)]
pub struct Probe {
    pub device: String,
    pub compiled_at: Option<String>,
    pub images: usize,
    pub skipped: usize,
    pub text_lists: usize,
    pub graphic_lists: usize,
    pub warnings: Vec<String>,
    pub warning_codes: Vec<&'static str>,
    pub(super) warning_ids: Vec<Option<u32>>,
    pub(super) neutral_ids: HashSet<u32>,
}

impl Probe {
    fn warn(&mut self, code: &'static str, message: impl Into<String>) {
        self.graphic_warning(code, message, None);
    }

    fn graphic_warning(&mut self, code: &'static str, message: impl Into<String>, id: Option<u32>) {
        self.warning_codes.push(code);
        self.warnings.push(message.into());
        self.warning_ids.push(id);
    }

    /// The CLI prints DateTimeOffset's round-trip form with seven fractional
    /// digits. The underlying value keeps its original precision.
    pub fn compiled_at_display(&self) -> Option<String> {
        let input = self.compiled_at.as_deref()?;
        let (body, offset) = input.split_at_checked(input.len().checked_sub(6)?)?;
        let (date, fraction) = body.split_once('.').unwrap_or((body, ""));
        let digits = fraction.get(..7).unwrap_or(fraction);
        Some(format!("{date}.{digits:0<7}{offset}"))
    }
}

fn check(start: Instant) -> Result<()> {
    ensure!(
        start.elapsed() < Duration::from_secs(30),
        "RDF reading exceeded the 30-second budget."
    );
    Ok(())
}

pub fn probe(saved: &Path) -> Result<Probe> {
    let start = Instant::now();
    let mut saved = read(saved, ReadMode::Bundle, start)?;
    filter_renderer_keys(&mut saved.report, &mut saved.images);
    // List resolution needs graphic IDs and names, not a second copy of
    // image payloads or an output workspace.
    let entries: Vec<_> = saved
        .images
        .iter()
        .map(|(id, image)| serde_json::json!({"id": id, "name": image.name}))
        .collect();
    let graphics = serde_json::json!({"graphics": entries});
    let mut warnings = Vec::new();
    if let Some(lists) = lists::project(
        &saved.files,
        &saved.identity,
        &graphics,
        start,
        &mut warnings,
    )? {
        saved.report.text_lists = lists["textLists"].as_object().map_or(0, |m| m.len());
        saved.report.graphic_lists = lists["graphicLists"].as_object().map_or(0, |m| m.len());
    }
    for warning in warnings {
        saved.report.warn(warning.code, warning.message);
    }
    saved.stamp.verify(start, true)?;
    Ok(saved.report)
}

fn compile_timestamp(data: &[u8]) -> Option<String> {
    // StreamReader recognizes a BOM on the Saved compile timestamp. The
    // invariant DateTimeOffset parser treats an omitted offset as UTC.
    let text = if let Some(bytes) = data
        .strip_prefix(&[0xff, 0xfe, 0, 0])
        .or_else(|| data.strip_prefix(&[0, 0, 0xfe, 0xff]))
    {
        let decode = if data[0] == 0xff {
            u32::from_le_bytes
        } else {
            u32::from_be_bytes
        };
        let (words, tail) = bytes.as_chunks::<4>();
        if !tail.is_empty() {
            return None;
        }
        words
            .iter()
            .map(|word| char::from_u32(decode(*word)))
            .collect::<Option<String>>()?
    } else if let Some(bytes) = data
        .strip_prefix(&[0xff, 0xfe])
        .or_else(|| data.strip_prefix(&[0xfe, 0xff]))
    {
        let decode = if data[0] == 0xff {
            u16::from_le_bytes
        } else {
            u16::from_be_bytes
        };
        let (words, tail) = bytes.as_chunks::<2>();
        if !tail.is_empty() {
            return None;
        }
        String::from_utf16(&words.iter().copied().map(decode).collect::<Vec<_>>()).ok()?
    } else {
        std::str::from_utf8(data)
            .ok()?
            .trim_start_matches('\u{feff}')
            .to_owned()
    };
    let text = text.trim();
    crate::timestamps::parse_compile_time(text)
        .or_else(|| crate::timestamps::parse_compile_time(&format!("{text}Z")))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ReadMode {
    Bundle,
    Full,
    Review,
}

fn read(saved: &Path, mode: ReadMode, start: Instant) -> Result<Saved> {
    read_with_budget(saved, mode, start, 128 * MIB as u64)
}

fn read_with_budget(saved: &Path, mode: ReadMode, start: Instant, budget: u64) -> Result<Saved> {
    let saved = std::path::absolute(saved)?;
    let number = selection::device_number(&saved)?;
    let mut capture = selection::Capture::new(&saved, start, mode, budget)?;
    let mut files = capture.files(selection::Source::Device)?;
    let mut identity = identity::identify(&files[IDENTIFICATION], start)?;
    let software = files
        .get(MANIFEST)
        .map(|data| identity::manifest(data))
        .transpose()?
        .and_then(|manifest| manifest.software);
    if let Some(main) = files.get(MAIN) {
        identity.system = identity::verify_main(main, software.as_deref(), start)?;
    }
    let compiled_at = files.get(STAMP).and_then(|data| compile_timestamp(data));
    let mut report = Probe {
        device: format!("I/{number}"),
        compiled_at,
        images: 0,
        skipped: 0,
        text_lists: 0,
        graphic_lists: 0,
        warnings: vec![],
        warning_codes: vec![],
        warning_ids: vec![],
        neutral_ids: HashSet::new(),
    };
    let mut images = BTreeMap::new();
    inspect_images(&mut capture, &identity, start, &mut report, &mut images)?;
    // Keep the preload bounded. Bundle projection accounts for these tables
    // after joining any matching screens against this same balance.
    let screen_budget = capture.remaining;
    files.extend(capture.files(selection::Source::Tables)?);
    let list_bytes = screen_budget - capture.remaining;
    let inputs = capture.finish()?;
    if mode != ReadMode::Bundle {
        filter_renderer_keys(&mut report, &mut images);
    }
    if selection::has_unsaved_context(&saved, start)? {
        report.warn(
            "unsaved-compile",
            "The selected device may have an unsaved Context compile. Only Saved was used.",
        );
    }
    let stamp = Stamp::new(saved.canonicalize()?, inputs, screen_budget, list_bytes);
    stamp.verify(start, mode != ReadMode::Bundle)?;
    Ok(Saved {
        stamp,
        review_start: (mode == ReadMode::Review).then_some(start),
        report,
        identity,
        software,
        files,
        images,
    })
}

fn linked(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 != 0
    }
    #[cfg(not(windows))]
    metadata.is_symlink()
}

fn unlinked(path: &Path) -> Result<()> {
    for component in path.ancestors() {
        ensure!(
            !linked(&component.symlink_metadata()?),
            "RDF paths cannot contain links or reparse points."
        );
    }
    Ok(())
}

fn open_input(path: &Path, _project: bool) -> Result<fs::File> {
    ensure!(path.metadata()?.is_file(), "Expected a regular RDF file.");
    let mut options = fs::File::options();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options
            .share_mode(if _project { 3 } else { 1 })
            .custom_flags(0x0020_0000);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(
            (rustix::fs::OFlags::NOFOLLOW | rustix::fs::OFlags::NONBLOCK).bits() as i32,
        );
    }
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    ensure!(metadata.is_file(), "Expected a regular file.");
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        ensure!(
            metadata.file_attributes() & 0x400 == 0,
            "Unexpected reparse point."
        );
    }
    Ok(file)
}

fn read_input(path: &Path, limit: usize, start: Instant) -> Result<Vec<u8>> {
    let mut file = open_input(path, false)?;
    let size = file.metadata()?.len();
    ensure!(
        size <= limit as u64,
        "RDF input exceeds the file or cumulative size limit."
    );
    let mut bytes = vec![0; size as usize];
    for chunk in bytes.chunks_mut(64 * 1024) {
        check(start)?;
        file.read_exact(chunk)?;
    }
    ensure!(file.read(&mut [0])? == 0, "RDF file changed while reading.");
    Ok(bytes)
}

struct ImageEntry<'a> {
    id: u32,
    format: u32,
    bytes: Option<&'a [u8]>,
}

struct ImageLibrary<'a> {
    collection: u32,
    locale: u32,
    entries: Vec<ImageEntry<'a>>,
}

// Validate the entire table before publishing even one image or diagnostic.
// A damaged later row invalidates the whole library, including earlier rows.
fn parse_image_library(data: &[u8], start: Instant) -> Result<ImageLibrary<'_>> {
    let roots = catalog::roots(data, false, start)?;
    ensure!(roots.len() == 1, "Unexpected image library layout.");
    let catalog = roots[0].images()?;
    let mut images = catalog.payload();
    ensure!(
        images.word()? == 0x00086b03,
        "Unsupported RDF image catalog layout."
    );
    let count = images.count(8192, 18)?;
    let mut entries = Vec::with_capacity(count);
    let mut ids = HashSet::new();
    for _ in 0..count {
        let mut row = images.frame()?;
        let id = row.id()?;
        ensure!(
            id != 0 && ids.insert(id),
            "Invalid or duplicate graphic identifier."
        );
        let format = row.word()?;
        row.read(8)?;
        let bytes = if row.byte()? == 0x15 {
            let payload = row.bytes()?;
            row.end()?;
            Some(payload)
        } else {
            None
        };
        entries.push(ImageEntry { id, format, bytes });
    }
    images.end()?;
    Ok(ImageLibrary {
        collection: roots[0].instance,
        locale: catalog.instance,
        entries,
    })
}

fn read_image_library(
    input: &selection::ImageInput,
    collection: u32,
    start: Instant,
) -> Result<Option<ImageLibrary<'_>>> {
    let selection::ImageInput::Bytes(data) = input else {
        return Ok(None);
    };
    let Ok(library) = parse_image_library(data, start) else {
        // A timeout remains fatal even when the image library is optional.
        check(start)?;
        return Ok(None);
    };
    ensure!(
        library.collection == collection,
        "The image library belongs to a different graphic collection."
    );
    Ok(Some(library))
}

fn inspect_images(
    capture: &mut selection::Capture<'_>,
    identity: &identity::Identity,
    start: Instant,
    report: &mut Probe,
    collected: &mut BTreeMap<u32, compiled::Image>,
) -> Result<()> {
    let neutral_file = if identity.collection.is_some() {
        capture.image(true)?
    } else {
        None
    };
    let (Some((_, data)), Some(collection)) = (neutral_file, identity.collection) else {
        report.warn(
            "graphic-library-unavailable",
            "The selected compile has no uniquely identified neutral image library.",
        );
        return Ok(());
    };
    let Some(library) = read_image_library(&data, collection, start)? else {
        report.warn("graphic-library-unavailable", UNREADABLE_GRAPHICS);
        return Ok(());
    };
    ensure!(
        library.locale == 127,
        "The neutral image library has a different locale ID."
    );
    let mut neutral = HashSet::new();
    let mut expanded = 128 * MIB;
    for ImageEntry { id, format, bytes } in library.entries {
        check(start)?;
        neutral.insert(id);
        let limit = expanded.min(32 * MIB);
        let image = match (format, bytes) {
            (5, Some(png)) if png.len() <= limit => {
                expanded -= png.len();
                Ok(valid_png(png).then(|| compiled::Image::png(png)))
            }
            (5, Some(_)) => Err(anyhow::anyhow!("The image exceeds the {limit}-byte limit.")),
            (6, Some(svg)) => {
                decoded_svg(svg, &mut expanded).map(|payload| payload.map(compiled::Image::svg))
            }
            _ => {
                report.graphic_warning(
                    "unsupported-graphic",
                    "The compiled graphic format or payload is unsupported.",
                    Some(id),
                );
                continue;
            }
        };
        match image {
            Ok(Some(image)) => {
                collected.insert(id, image);
            }
            Err(error) => report.graphic_warning("invalid-graphic", error.to_string(), Some(id)),
            Ok(None) => report.graphic_warning(
                "invalid-graphic",
                if format == 5 {
                    "The image does not have a valid PNG signature and IHDR chunk."
                } else {
                    "The SVG image is invalid."
                },
                Some(id),
            ),
        }
    }

    let mut locales = HashSet::from([127]);
    let mut localized = HashSet::new();
    let mut unknown_localized_ids = false;
    while let Some((locale, data)) = capture.image(false)? {
        check(start)?;
        let Some(library) = read_image_library(&data, collection, start)? else {
            report.warn(
                "invalid-image-locale",
                "A localized image library is unreadable.",
            );
            unknown_localized_ids = true;
            continue;
        };
        ensure!(
            locales.insert(library.locale),
            "Multiple image libraries use the same locale ID."
        );
        ensure!(
            library.locale == locale,
            "An image library header does not match the file's locale ID."
        );
        localized.extend(library.entries.into_iter().map(|entry| entry.id));
    }
    let mut localized_ids: Vec<_> = localized.iter().copied().collect();
    localized_ids.sort_unstable();
    for id in localized_ids {
        report.graphic_warning(
            "unsupported-image-locale",
            "This graphic has unsupported localized data.",
            Some(id),
        );
    }
    let mut names = HashMap::new();
    for name in identity.names.values() {
        *names.entry(name).or_insert(0) += 1;
    }
    let mut entries: Vec<_> = identity.names.iter().collect();
    entries.sort_unstable_by_key(|(id, _)| **id);
    for (&id, name) in entries {
        if names[name] > 1 {
            report.graphic_warning(
                "graphic-name-conflict",
                format!("Could not associate graphic '{name}' with compiled image {id} because the compiled name map has more than one association."),
                Some(id),
            );
        } else if !neutral.contains(&id) {
            report.graphic_warning(
                "graphic-reference-unreadable",
                format!("Graphic '{name}' points to image {id}, which is missing or unreadable in the neutral library."),
                Some(id),
            );
        }
    }
    let unique_name = |id: &u32| {
        identity
            .names
            .get(id)
            .filter(|name| names[*name] == 1)
            .cloned()
    };
    // Unknown localized IDs may shadow any neutral image, but the neutral
    // index and the skipped count are still reliable.
    collected.retain(|id, _| !unknown_localized_ids && !localized.contains(id));
    for (id, image) in collected.iter_mut() {
        image.name = unique_name(id);
    }
    report.images = collected.len();
    report.skipped = neutral.len() - report.images;
    report.neutral_ids = neutral;
    Ok(())
}

// Probes and explicit faceplate captures have no VCI workspace. Bundle
// exports resolve renderer-key collisions after joining VCI names.
fn filter_renderer_keys(report: &mut Probe, collected: &mut BTreeMap<u32, compiled::Image>) {
    let mut keys = HashMap::new();
    for (&id, image) in collected.iter() {
        let key = image
            .name
            .clone()
            .unwrap_or_else(|| format!("graphic-{id}"));
        *keys.entry(key).or_insert(0) += 1;
    }
    for _ in keys.values().filter(|count| **count > 1) {
        report.warn(
            "graphic-name-conflict",
            "Compiled graphics share a renderer key.",
        );
    }
    collected.retain(|id, image| {
        let fallback = format!("graphic-{id}");
        keys.get(image.name.as_ref().unwrap_or(&fallback)) == Some(&1)
    });
    report.images = collected.len();
    report.skipped = report.neutral_ids.len() - report.images;
}

// The Windows inspector checks the PNG signature and IHDR, never decoding pixels.
fn valid_png(data: &[u8]) -> bool {
    if data.len() < 33 || !data.starts_with(b"\x89PNG\r\n\x1a\n\x00\x00\x00\x0dIHDR") {
        return false;
    }
    let word = |offset| u32::from_be_bytes(data[offset..offset + 4].try_into().unwrap());
    // Match the native renderer's decoded-pixel budget.
    word(16)
        .checked_mul(word(20))
        .is_some_and(|pixels| (1..=16_777_216).contains(&pixels))
        && crc32fast::hash(&data[12..29]) == word(29)
        && data[26] == 0
        && data[27] == 0
        && data[28] <= 1
        && matches!(
            (data[25], data[24]),
            (0, 1 | 2 | 4 | 8 | 16) | (2 | 4 | 6, 8 | 16) | (3, 1 | 2 | 4 | 8)
        )
}

#[cfg(test)]
fn valid_svg(bytes: &[u8], remaining: &mut usize) -> Result<bool> {
    Ok(decoded_svg(bytes, remaining)?.is_some())
}

fn decoded_svg(bytes: &[u8], remaining: &mut usize) -> Result<Option<Vec<u8>>> {
    let mut inflated = vec![];
    let max = (*remaining).min(32 * MIB);
    ensure!(
        bytes.len() <= max,
        "The image exceeds the {max}-byte limit."
    );
    let data = if bytes.starts_with(&[0x1f, 0x8b]) {
        let mut gzip = flate2::bufread::GzDecoder::new(bytes);
        let result = gzip
            .by_ref()
            .take(max as u64 + 1)
            .read_to_end(&mut inflated);
        ensure!(
            inflated.len() <= max,
            "The image exceeds the {max}-byte limit."
        );
        *remaining -= inflated.len();
        if result.is_err() || !gzip.into_inner().is_empty() {
            return Ok(None);
        }
        &inflated[..]
    } else {
        *remaining -= bytes.len();
        bytes
    };
    // Check the renderer's plain SVG limit after decompression. Even a
    // skipped asset must consume its expansion budget.
    if data.len() > 4 * MIB {
        return Ok(None);
    }
    let Ok(text) = std::str::from_utf8(data) else {
        return Ok(None);
    };
    let options = roxmltree::ParsingOptions {
        nodes_limit: 100_000,
        ..Default::default()
    };
    Ok(roxmltree::Document::parse_with_options(text, options)
        .is_ok_and(|doc| {
            let root = doc.root_element().tag_name();
            root.name() == "svg"
                && matches!(root.namespace(), None | Some("http://www.w3.org/2000/svg"))
        })
        .then(|| data.to_vec()))
}
