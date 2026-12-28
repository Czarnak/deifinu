//! Read-only inspection of a single Saved compile. No VCI pairing, list
//! projection, script execution or faceplate registration takes place here.
mod catalog;
mod identity;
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
    let start = Instant::now();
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

    let files = snapshot(&saved, start)?;
    let identity = identity::identify(&files[IDENTIFICATION], start)?;
    let software = files
        .get(MANIFEST)
        .map(|data| identity::manifest(data))
        .transpose()?
        .flatten();
    if let Some(main) = files.get(MAIN) {
        identity::verify_main(main, software.as_deref(), start)?;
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
    inspect_images(&files, &identity, start, &mut report)?;
    // Re-enumerate the exact inputs used for this probe, including absent optional
    // metadata. A changed input invalidates all counts.
    let hashes = |files: BTreeMap<String, Vec<u8>>| {
        files
            .into_iter()
            .map(|(name, data)| (name, Sha256::digest(data)))
            .collect::<BTreeMap<_, _>>()
    };
    let before = hashes(files);
    ensure!(
        before == hashes(snapshot(&saved, start)?),
        "The selected compile changed during inspection."
    );
    check(start)?;
    Ok(report)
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

fn snapshot(saved: &Path, start: Instant) -> Result<BTreeMap<String, Vec<u8>>> {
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
    let mut files = BTreeMap::new();
    let mut remaining = 128 * MIB;
    for relative in paths {
        let path = saved.join(&relative);
        unlinked(&path)?;
        let key = relative
            .to_str()
            .context("Invalid RDF file name.")?
            .replace(std::path::MAIN_SEPARATOR, "/");
        let limit = match key.as_str() {
            MANIFEST | MAIN => 2 * MIB,
            STAMP => 128,
            _ => 32 * MIB,
        };
        ensure!(path.metadata()?.is_file(), "Expected a regular RDF file.");
        let mut options = fs::File::options();
        options.read(true);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.share_mode(1);
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32);
        }
        let mut file = options.open(path)?;
        let size = file.metadata()?.len();
        ensure!(
            size <= limit.min(remaining) as u64,
            "RDF input exceeds the file or cumulative size limit."
        );
        remaining -= size as usize;
        let mut bytes = vec![0; size as usize];
        for chunk in bytes.chunks_mut(64 * 1024) {
            check(start)?;
            file.read_exact(chunk)?;
        }
        ensure!(file.read(&mut [0])? == 0, "RDF file changed while reading.");
        files.insert(key, bytes);
    }
    Ok(files)
}

fn inspect_images(
    files: &BTreeMap<String, Vec<u8>>,
    identity: &identity::Identity,
    start: Instant,
    report: &mut Probe,
) -> Result<()> {
    let mut locales = HashSet::new();
    let mut neutral = HashSet::new();
    let mut localized = HashSet::new();
    let mut valid = HashSet::new();
    let mut expanded = 128 * MIB;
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
        let roots = catalog::roots(data, false, start)?;
        ensure!(
            roots.len() == 1 && Some(roots[0].instance) == identity.collection,
            "Unexpected image library or graphic collection."
        );
        let catalog = roots[0].images()?;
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
                    valid_png(png)
                }
                (6, Some(svg)) => valid_svg(svg, &mut expanded)?,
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
    let mut keys = HashMap::new();
    for id in valid {
        if localized.contains(&id) {
            continue;
        }
        let key = identity
            .names
            .get(&id)
            .filter(|name| names[name] == 1)
            .cloned()
            .unwrap_or_else(|| format!("graphic-{id}"));
        *keys.entry(key).or_insert(0) += 1;
    }
    if names.values().any(|count| *count > 1) || keys.values().any(|count| *count > 1) {
        report
            .warnings
            .push("Conflicting compiled graphic names.".into());
    }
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
    matches!(word(16), 1..=0x7fff_ffff)
        && matches!(word(20), 1..=0x7fff_ffff)
        && crc32fast::hash(&data[12..29]) == word(29)
        && data[26] == 0
        && data[27] == 0
        && data[28] <= 1
        && matches!(
            (data[25], data[24]),
            (0, 1 | 2 | 4 | 8 | 16) | (2 | 4 | 6, 8 | 16) | (3, 1 | 2 | 4 | 8)
        )
}

fn valid_svg(bytes: &[u8], remaining: &mut usize) -> Result<bool> {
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
            return Ok(false);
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
    let Ok(text) = std::str::from_utf8(data) else {
        return Ok(false);
    };
    let options = roxmltree::ParsingOptions {
        nodes_limit: 100_000,
        ..Default::default()
    };
    Ok(
        roxmltree::Document::parse_with_options(text, options).is_ok_and(|doc| {
            let root = doc.root_element().tag_name();
            root.name() == "svg"
                && matches!(root.namespace(), None | Some("http://www.w3.org/2000/svg"))
        }),
    )
}
