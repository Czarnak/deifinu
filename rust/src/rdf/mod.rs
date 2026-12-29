//! Bounded inspection of one Saved compile. The probe reads graphics only.
//! Pairing reuses the same validation against a wider immutable snapshot.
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
#[cfg(test)]
mod tests;

use anyhow::{Context, Result, ensure};
use chrono::{DateTime, NaiveDateTime};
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
const UNREADABLE_GRAPHICS: &str =
    "A compiled image library could not be read. Project graphics are unavailable.";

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
    serde_json::to_writer(JsonLimit(16 * MIB, &mut bytes), value)?;
    Ok(bytes)
}

#[derive(Debug)]
pub struct Probe {
    pub device: String,
    pub compiled_at: Option<String>,
    pub images: usize,
    pub skipped: usize,
    pub warnings: Vec<String>,
}

fn check(start: Instant) -> Result<()> {
    ensure!(
        start.elapsed() < Duration::from_secs(30),
        "RDF reading exceeded the 30-second budget."
    );
    Ok(())
}

pub fn probe(saved: &Path) -> Result<Probe> {
    Ok(read(saved, false, Instant::now())?.report)
}

fn read(saved: &Path, full: bool, start: Instant) -> Result<Saved> {
    let saved = std::path::absolute(saved)?;
    let parent = saved.parent().context("Expected I/<device>/Saved.")?;
    let number = parent
        .file_name()
        .and_then(|n| n.to_str())
        .context("Expected a device folder.")?;
    ensure!(
        saved
            .file_name()
            .is_some_and(|n| n.eq_ignore_ascii_case("Saved"))
            && !number.is_empty()
            && number.bytes().all(|b| b.is_ascii_digit())
            && parent
                .parent()
                .and_then(Path::file_name)
                .is_some_and(|n| n.eq_ignore_ascii_case("I")),
        "Choose a compiled HMI device's I/<device>/Saved folder."
    );

    let files = snapshot(&saved, start, full)?;
    let mut identity = identity::identify(&files[IDENTIFICATION], start)?;
    let software = files
        .get(MANIFEST)
        .map(|data| identity::manifest(data))
        .transpose()?
        .and_then(|manifest| manifest.software);
    if let Some(main) = files.get(MAIN) {
        identity.system = identity::verify_main(main, software.as_deref(), start)?;
    }
    let compiled_at = files.get(STAMP).and_then(|data| {
        let text = std::str::from_utf8(data)
            .ok()?
            .trim_start_matches('\u{feff}')
            .trim();
        DateTime::parse_from_rfc3339(text)
            .ok()
            .map(|t| t.to_rfc3339())
            .or_else(|| {
                NaiveDateTime::parse_from_str(text, "%Y-%m-%d %H:%M:%S%.f")
                    .ok()
                    .map(|t| t.and_utc().to_rfc3339())
            })
    });
    let mut report = Probe {
        device: format!("I/{number}"),
        compiled_at,
        images: 0,
        skipped: 0,
        warnings: vec![],
    };
    let mut images = BTreeMap::new();
    inspect_images(&files, &identity, start, &mut report, &mut images, full)?;
    let stamp = Stamp::new(saved.canonicalize()?, &files);
    stamp.verify(start, full)?;
    Ok(Saved {
        stamp,
        report,
        identity,
        software,
        files,
        images,
    })
}

fn unlinked(path: &Path) -> Result<()> {
    for component in path.ancestors() {
        let metadata = component.symlink_metadata()?;
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            ensure!(
                metadata.file_attributes() & 0x400 == 0,
                "RDF paths cannot contain reparse points."
            );
        }
        ensure!(!metadata.is_symlink(), "RDF paths cannot contain links.");
    }
    Ok(())
}

fn snapshot(saved: &Path, start: Instant, full: bool) -> Result<BTreeMap<String, Vec<u8>>> {
    unlinked(saved)?;
    let mut paths = vec![PathBuf::from(IDENTIFICATION)];
    for optional in [MANIFEST, STAMP, MAIN] {
        let path = saved.join(optional);
        if path.try_exists()? {
            paths.push(PathBuf::from(optional));
        }
    }
    let graphics = saved.join("graphics");
    if graphics.try_exists()? {
        unlinked(&graphics)?;
        let mut count = 0;
        for entry in fs::read_dir(graphics)? {
            check(start)?;
            let file = entry?.file_name();
            let lower = file.to_string_lossy().to_ascii_lowercase();
            if lower.starts_with("imagelibrary_") && lower.ends_with(".rdf") {
                count += 1;
                ensure!(count <= 256, "Too many image libraries.");
                paths.push(PathBuf::from("graphics").join(file));
            }
        }
    }
    if full {
        for folder in ["general", "graphics", "faceplates"] {
            let root = saved.join(folder);
            if !root.try_exists()? {
                continue;
            }
            unlinked(&root)?;
            for entry in fs::read_dir(root)? {
                check(start)?;
                let name = entry?.file_name();
                let lower = name.to_string_lossy().to_ascii_lowercase();
                let include = match folder {
                    "general" => {
                        lower == "textlistlibrary.rdf" || lower.starts_with("textlibrary_")
                    }
                    "graphics" => lower == "graphiclistlibrary.rdf",
                    _ => lower.starts_with("faceplate_"),
                };
                if include && lower.ends_with(".rdf") {
                    ensure!(paths.len() < 8192, "Too many compiled resource files.");
                    paths.push(PathBuf::from(folder).join(name));
                }
            }
        }
    }
    let mut names = HashSet::new();
    let mut files = BTreeMap::new();
    let mut remaining = 128 * MIB;
    for relative in paths {
        let path = saved.join(&relative);
        unlinked(&path)?;
        let key = relative
            .to_str()
            .context("Invalid RDF file name.")?
            .replace(std::path::MAIN_SEPARATOR, "/");
        ensure!(
            names.insert(key.to_ascii_lowercase()),
            "Duplicate compiled resource path {key}"
        );
        let limit = match key.as_str() {
            MANIFEST | MAIN => 2 * MIB,
            STAMP => 128,
            _ => 32 * MIB,
        };
        let bytes = read_input(&path, limit.min(remaining), start)?;
        remaining -= bytes.len();
        files.insert(key, bytes);
    }
    Ok(files)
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

fn image_catalog(data: &[u8], start: Instant) -> Result<(u32, catalog::Record<'_>)> {
    let roots = catalog::roots(data, false, start)?;
    ensure!(roots.len() == 1, "Unexpected image library layout.");
    Ok((roots[0].instance, roots[0].images()?))
}

fn inspect_images(
    files: &BTreeMap<String, Vec<u8>>,
    identity: &identity::Identity,
    start: Instant,
    report: &mut Probe,
    collected: &mut BTreeMap<u32, compiled::Image>,
    full: bool,
) -> Result<()> {
    let mut locales = HashSet::new();
    let mut neutral = HashSet::new();
    let mut localized = HashSet::new();
    let mut valid = HashSet::new();
    let mut expanded = 128 * MIB;
    let mut unavailable = false;
    for (name, data) in files {
        let lower = name.to_ascii_lowercase();
        let Some(locale) = lower
            .strip_prefix("graphics/imagelibrary_")
            .and_then(|s| s.strip_suffix(".rdf"))
        else {
            continue;
        };
        ensure!(
            locale.bytes().all(|b| b.is_ascii_digit()),
            "Invalid image library locale."
        );
        let locale = locale
            .parse::<u32>()
            .context("Invalid image library locale.")?;
        ensure!(
            locale > 0 && locale <= i32::MAX as u32 && locales.insert(locale),
            "Invalid or duplicate image library locale."
        );
        // An unrelated unreadable library must not block a text-only export.
        // Discard the whole image set, since a damaged locale may shadow any
        // neutral entry. The graphics probe, identity and budget checks stay
        // strict. Pairing separately checks the selection's dependencies.
        let (collection, catalog) = match image_catalog(data, start) {
            Ok(page) => page,
            Err(_) if full => {
                check(start)?;
                unavailable = true;
                continue;
            }
            Err(error) => return Err(error),
        };
        ensure!(
            Some(collection) == identity.collection,
            "Unexpected image library or graphic collection."
        );
        ensure!(
            catalog.instance == locale,
            "The image library locale does not match the file name."
        );
        let mut images = catalog.payload();
        ensure!(
            images.word()? == 0x00086b03,
            "Unsupported RDF image catalog layout."
        );
        let mut ids = HashSet::new();
        for _ in 0..images.count(8192, 18)? {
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
            if locale != 127 {
                localized.insert(id);
                continue;
            }
            neutral.insert(id);
            let accepted = match (format, bytes) {
                (5, Some(png)) => {
                    ensure!(
                        png.len() <= expanded,
                        "PNG data exceeds the cumulative limit."
                    );
                    expanded -= png.len();
                    let ok = valid_png(png);
                    if ok && full {
                        collected.insert(id, compiled::Image::png(png));
                    }
                    ok
                }
                (6, Some(svg)) => {
                    let decoded = decoded_svg(svg, &mut expanded)?;
                    let ok = decoded.is_some();
                    if full && let Some(data) = decoded {
                        collected.insert(id, compiled::Image::svg(data));
                    }
                    ok
                }
                _ => false,
            };
            if accepted {
                valid.insert(id);
            } else {
                report
                    .warnings
                    .push(format!("Invalid or unsupported graphic {id}."));
            }
        }
        images.end()?;
    }
    if unavailable {
        collected.clear();
        report.skipped = neutral.len();
        report.warnings.push(UNREADABLE_GRAPHICS.into());
        return Ok(());
    }
    if !localized.is_empty() {
        report.warnings.push(format!(
            "{} graphics have unsupported localized data.",
            localized.len()
        ));
    }
    if !locales.contains(&127) {
        report
            .warnings
            .push("The selected compile has no neutral image library.".into());
    }
    let missing = identity
        .names
        .keys()
        .filter(|id| !neutral.contains(id))
        .count();
    if missing > 0 && locales.contains(&127) {
        report.warnings.push(format!(
            "{missing} compiled graphic references are absent from the neutral library."
        ));
    }
    let mut names = HashMap::new();
    for name in identity.names.values() {
        *names.entry(name).or_insert(0) += 1;
    }
    let unique_name = |id: &u32| {
        identity
            .names
            .get(id)
            .filter(|name| !name.trim().is_empty() && names[*name] == 1)
            .cloned()
    };
    let mut keys = HashMap::new();
    for id in valid {
        if localized.contains(&id) {
            continue;
        }
        let key = unique_name(&id).unwrap_or_else(|| format!("graphic-{id}"));
        *keys.entry(key).or_insert(0) += 1;
    }
    if names.values().any(|count| *count > 1) || keys.values().any(|count| *count > 1) {
        report
            .warnings
            .push("Conflicting compiled graphic names.".into());
    }
    collected.retain(|id, image| {
        if localized.contains(id) {
            return false;
        }
        image.name = unique_name(id);
        let fallback = format!("graphic-{id}");
        keys.get(image.name.as_ref().unwrap_or(&fallback)) == Some(&1)
    });
    report.images = keys.values().filter(|count| **count == 1).count();
    report.skipped = neutral.len() - report.images;
    report.warnings.sort();
    Ok(())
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
    let data = if bytes.starts_with(&[0x1f, 0x8b]) {
        let max = (*remaining).min(32 * MIB);
        let mut gzip = flate2::bufread::GzDecoder::new(bytes);
        let result = gzip
            .by_ref()
            .take(max as u64 + 1)
            .read_to_end(&mut inflated);
        ensure!(
            inflated.len() <= max,
            "Expanded SVG data exceeds the image limit."
        );
        *remaining -= inflated.len();
        if result.is_err() || !gzip.into_inner().is_empty() {
            return Ok(None);
        }
        &inflated[..]
    } else {
        ensure!(
            bytes.len() <= *remaining,
            "SVG data exceeds the cumulative limit."
        );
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
