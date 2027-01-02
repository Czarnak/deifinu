//! Pin the same Saved inputs as NativeRdfInputFingerprint. Project and screen
//! files are hashed in chunks; the offline reader never parses the project.
use super::*;
use std::ffi::OsString;
use std::time::SystemTime;

mod context;
mod pin;
pub(super) use context::has_unsaved_context;
pub use pin::PinnedInput;
#[cfg(test)]
mod tests;

const FILE_LIMIT: usize = 8192;
const FINGERPRINT_LIMIT: u64 = 512 * MIB as u64;
const READ_LIMIT: &str = "RDF input exceeds the 128 MiB cumulative read limit.";
const CHANGED: &str =
    "The selected compile changed. Read the HMI or inspect the Saved folder again.";

fn is_device(value: &str) -> bool {
    (1..=10).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_digit())
}

pub(super) fn device_number(saved: &Path) -> Result<&str> {
    let device = saved.parent();
    let number = device
        .and_then(Path::file_name)
        .and_then(|n| n.to_str())
        .filter(|s| is_device(s));
    ensure!(
        saved
            .file_name()
            .is_some_and(|s| s.eq_ignore_ascii_case("Saved"))
            && device
                .and_then(Path::parent)
                .and_then(Path::file_name)
                .is_some_and(|s| s.eq_ignore_ascii_case("I"))
            && number.is_some(),
        "Choose a compiled HMI device's I/<device>/Saved folder."
    );
    Ok(number.unwrap())
}

pub(super) fn project_folder(saved: &Path) -> Option<&Path> {
    let hmi = saved.ancestors().nth(3)?;
    let im = hmi.parent()?;
    if hmi.file_name()?.eq_ignore_ascii_case("HMI") && im.file_name()?.eq_ignore_ascii_case("IM") {
        im.parent()
    } else {
        None
    }
}

fn is_project(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|s| {
            s.as_bytes().get(2).is_some_and(u8::is_ascii_digit)
                && s.as_bytes()[..2].eq_ignore_ascii_case(b"ap")
        })
        && path.is_file()
}

fn unique_project(saved: &Path, start: Instant) -> Result<Option<PathBuf>> {
    let Some(folder) = project_folder(saved) else {
        return Ok(None);
    };
    let mut found = None;
    for entry in fs::read_dir(folder)? {
        check(start)?;
        let file = entry?.path();
        if is_project(&file) && found.replace(file).is_some() {
            return Ok(None);
        }
    }
    Ok(found)
}

impl Saved {
    /// An offline VCI export has no verified project/software pair. Only a
    /// directly selected Saved folder is eligible for user confirmation.
    pub fn open_compiled(input: &Path) -> Result<Self> {
        let path = std::path::absolute(input)?;
        if path
            .file_name()
            .is_some_and(|n| n.eq_ignore_ascii_case("Saved"))
        {
            return read(&path, ReadMode::Bundle, Instant::now());
        }
        let folder = if is_project(&path) {
            path.parent().context("Missing project directory.")?
        } else {
            &path
        };
        let devices = folder.join("IM/HMI/I");
        ensure!(
            devices.is_dir(),
            "Choose a TIA project or its IM/HMI/I/<device>/Saved folder."
        );
        let start = Instant::now();
        unlinked(&devices)?;
        let mut count = 0;
        for entry in fs::read_dir(devices)? {
            check(start)?;
            let entry = entry?;
            if !entry.file_name().to_str().is_some_and(is_device) {
                continue;
            }
            let candidate = entry.path().join("Saved");
            if candidate.join(IDENTIFICATION).is_file() {
                unlinked(&candidate)?;
                count += 1;
                ensure!(count <= 128, "The project has too many Saved HMI devices.");
            }
        }
        match count {
            0 => anyhow::bail!("The selected project has no Saved HMI devices."),
            1 => anyhow::bail!(
                "Compiled HMI identity is unverified. Choose its Saved folder directly."
            ),
            _ => anyhow::bail!(
                "The compiled HMI device is ambiguous. Choose its Saved folder directly."
            ),
        }
    }
}

#[derive(Clone, PartialEq)]
pub(super) struct FileStamp {
    length: u64,
    modified: SystemTime,
    pub(super) digest: [u8; 32],
}

#[derive(Clone, PartialEq)]
pub(super) struct Inputs {
    project: Option<(OsString, FileStamp)>,
    saved: BTreeMap<String, FileStamp>,
}

pub(super) struct Capture<'a> {
    root: &'a Path,
    start: Instant,
    mode: ReadMode,
    fingerprint_bytes: u64,
    pub remaining: u64,
    inputs: Inputs,
    pending: BTreeMap<String, Source>,
}

pub(super) enum ImageInput {
    Bytes(Vec<u8>),
    OverLimit,
}

#[derive(PartialEq)]
pub(super) enum Source {
    Device,
    Image(u32),
    Tables,
    TextPage,
    HashOnly,
}

fn source(name: &str, mode: ReadMode) -> Source {
    if matches!(name, IDENTIFICATION | MANIFEST | MAIN | STAMP) {
        return Source::Device;
    }
    if name.starts_with("screens/") || (mode != ReadMode::Full && name.starts_with("faceplates/")) {
        return Source::HashOnly;
    }
    let lower = name.to_ascii_lowercase();
    if mode != ReadMode::Full && lower.starts_with("general/textlibrary_") {
        return Source::TextPage;
    }
    let Some(number) = lower
        .strip_prefix("graphics/imagelibrary_")
        .and_then(|s| s.strip_suffix(".rdf"))
    else {
        return Source::Tables;
    };
    // ImageLibraryFiles.Discover requires the literal neutral name. Other
    // candidates are pinned even when their suffix is not a valid locale.
    if number.bytes().all(|b| b.is_ascii_digit())
        && let Ok(id @ 1..=2_147_483_647) = number.parse::<u32>()
        && (id != 127 || number == "127")
    {
        Source::Image(id)
    } else {
        Source::HashOnly
    }
}

struct Retain<'a> {
    bytes: &'a mut Vec<u8>,
    limit: usize,
    optional_image: bool,
}

pub(super) struct ScreenReader<'a> {
    root: &'a Path,
    screens: BTreeMap<u32, (&'a str, &'a FileStamp)>,
    remaining: u64,
    list_bytes: u64,
    start: Instant,
}

pub(super) struct FaceplateReader<'a> {
    root: &'a Path,
    entries: HashMap<String, (&'a str, &'a FileStamp)>,
    remaining: u64,
    start: Instant,
}

pub(super) enum FaceplateInput {
    Missing,
    OverLimit(&'static str),
    Bytes(Vec<u8>),
}

impl FaceplateReader<'_> {
    pub(super) fn read(&mut self, file: &str) -> Result<FaceplateInput> {
        check(self.start)?;
        let Some(&(name, expected)) = self.entries.get(file) else {
            return Ok(FaceplateInput::Missing);
        };
        // A per-file rejection leaves the balance intact. Once a cumulative
        // reservation fails, subsequent reads cannot reuse those bytes.
        if expected.length > 32 * MIB as u64 {
            return Ok(FaceplateInput::OverLimit(
                "RDF input exceeds the 32 MiB file limit.",
            ));
        }
        if expected.length > self.remaining {
            self.remaining = 0;
            return Ok(FaceplateInput::OverLimit(READ_LIMIT));
        }
        let mut bytes = Vec::new();
        let stamp = fingerprint(
            &self.root.join(name),
            false,
            &mut self.remaining,
            self.start,
            Some(Retain {
                bytes: &mut bytes,
                limit: expected.length as usize,
                optional_image: false,
            }),
        )
        .context(CHANGED)?;
        ensure!(stamp == *expected, CHANGED);
        Ok(FaceplateInput::Bytes(bytes))
    }
}

impl ScreenReader<'_> {
    pub(super) fn screen_bytes(&mut self, id: u32) -> Result<Option<Vec<u8>>> {
        check(self.start)?;
        let Some(&(name, expected)) = self.screens.get(&id) else {
            return Ok(None);
        };
        if expected.length > 32 * MIB as u64 {
            return Ok(None);
        }
        // The managed reader reserves cumulative bytes before deciding
        // whether this screen can be decoded. A failed reservation sticks.
        if expected.length > self.remaining {
            self.remaining = 0;
            return Ok(None);
        }
        // The list buffers are already resident. A readable screen that
        // would displace them guarantees a later list reservation failure.
        ensure!(
            self.remaining - expected.length >= self.list_bytes,
            READ_LIMIT
        );
        let mut bytes = vec![];
        let stamp = fingerprint(
            &self.root.join(name),
            false,
            &mut self.remaining,
            self.start,
            Some(Retain {
                bytes: &mut bytes,
                limit: expected.length as usize,
                optional_image: false,
            }),
        )
        .context(CHANGED)?;
        ensure!(stamp == *expected, CHANGED);
        Ok(Some(bytes))
    }

    pub(super) fn reserve_lists(&mut self) -> Result<()> {
        self.remaining = self
            .remaining
            .checked_sub(self.list_bytes)
            .context(READ_LIMIT)?;
        Ok(())
    }
}

fn relative_paths(saved: &Path, start: Instant) -> Result<Vec<String>> {
    unlinked(saved)?;
    ensure!(
        saved.join(IDENTIFICATION).is_file(),
        "The selected Saved folder has no HMI identification catalog."
    );
    let mut names = vec![IDENTIFICATION.to_owned()];
    for optional in [MANIFEST, STAMP, MAIN] {
        if saved.join(optional).try_exists()? {
            names.push(optional.to_owned());
        }
    }
    let mut images = 0;
    for folder in ["general", "graphics", "faceplates", "screens"] {
        let root = saved.join(folder);
        if !root.try_exists()? {
            continue;
        }
        unlinked(&root)?;
        for entry in fs::read_dir(root)? {
            check(start)?;
            let entry = entry?;
            let file = entry.file_name();
            let lower = file.to_string_lossy().to_ascii_lowercase();
            if !lower.ends_with(".rdf") || entry.file_type()?.is_dir() {
                continue;
            }
            let include = match folder {
                "general" => lower == "textlistlibrary.rdf" || lower.starts_with("textlibrary_"),
                "graphics" if lower.starts_with("imagelibrary_") => {
                    images += 1;
                    ensure!(images <= 256, "Too many image libraries.");
                    true
                }
                "graphics" => lower == "graphiclistlibrary.rdf",
                "faceplates" => lower.starts_with("faceplate_"),
                _ => lower.starts_with("screen_"),
            };
            if include {
                ensure!(
                    names.len() < FILE_LIMIT,
                    "The selected snapshot has too many input files."
                );
                let file = file.to_str().context("Invalid RDF file name.")?;
                names.push(format!("{folder}/{file}"));
            }
        }
    }
    Ok(names)
}

// Discovery needs only the catalogue fingerprint and the small manifest.
// Retain the exact bytes that were fingerprinted when decoding the latter.
pub(super) fn live_fingerprint(
    path: &Path,
    project: bool,
    remaining: &mut u64,
    start: Instant,
    manifest: Option<&mut Vec<u8>>,
) -> Result<FileStamp> {
    let retain = manifest.map(|bytes| Retain {
        bytes,
        limit: 2 * MIB,
        optional_image: false,
    });
    fingerprint(path, project, remaining, start, retain)
}

fn fingerprint(
    path: &Path,
    project: bool,
    remaining: &mut u64,
    start: Instant,
    retain: Option<Retain<'_>>,
) -> Result<FileStamp> {
    unlinked(path)?;
    let mut file = open_input(path, project)?;
    let before = file.metadata()?;
    let length = before.len();
    let modified = before.modified()?;
    *remaining = remaining
        .checked_sub(length)
        .context("The selected snapshot exceeds its fingerprint byte limit.")?;
    let mut digest = Sha256::new();
    if let Some(Retain { bytes, limit, .. }) =
        retain.filter(|target| !target.optional_image || length <= target.limit as u64)
    {
        ensure!(
            length <= limit as u64,
            "RDF input exceeds the file or cumulative size limit."
        );
        bytes.resize(length as usize, 0);
        for chunk in bytes.chunks_mut(64 * 1024) {
            check(start)?;
            file.read_exact(chunk)?;
            digest.update(chunk);
        }
    } else {
        let mut buffer = vec![0; 64 * 1024];
        let mut left = length as usize;
        while left > 0 {
            check(start)?;
            let size = left.min(buffer.len());
            file.read_exact(&mut buffer[..size])?;
            digest.update(&buffer[..size]);
            left -= size;
        }
    }
    let after = path.metadata()?;
    ensure!(
        file.read(&mut [0])? == 0 && after.len() == length && after.modified()? == modified,
        CHANGED
    );
    Ok(FileStamp {
        length,
        modified,
        digest: digest.finalize().into(),
    })
}

impl<'a> Capture<'a> {
    pub(super) fn new(
        root: &'a Path,
        start: Instant,
        mode: ReadMode,
        remaining: u64,
    ) -> Result<Self> {
        let names = relative_paths(root, start)?;
        let mut fingerprint_bytes = FINGERPRINT_LIMIT;
        let project = if let Some(project) = unique_project(root, start)? {
            ensure!(
                names.len() < FILE_LIMIT,
                "The selected snapshot has too many input files."
            );
            let stamp = fingerprint(&project, true, &mut fingerprint_bytes, start, None)?;
            Some((project.file_name().unwrap().to_owned(), stamp))
        } else {
            None
        };
        let mut pending = BTreeMap::new();
        let mut seen = HashSet::new();
        for name in names {
            ensure!(
                seen.insert(name.to_ascii_lowercase()),
                "Duplicate compiled resource path {name}"
            );
            let kind = source(&name, mode);
            pending.insert(name, kind);
        }
        Ok(Self {
            root,
            start,
            mode,
            fingerprint_bytes,
            remaining,
            inputs: Inputs {
                project,
                saved: BTreeMap::new(),
            },
            pending,
        })
    }

    fn read_file(&mut self, key: String, optional_image: bool) -> Result<Option<Vec<u8>>> {
        let limit = match key.as_str() {
            MANIFEST | MAIN => 2 * MIB,
            STAMP => 128,
            _ => 32 * MIB,
        };
        let mut bytes = vec![];
        let retain = Retain {
            bytes: &mut bytes,
            limit: limit.min(self.remaining as usize),
            optional_image,
        };
        let stamp = fingerprint(
            &self.root.join(&key),
            false,
            &mut self.fingerprint_bytes,
            self.start,
            Some(retain),
        )?;
        let kept = stamp.length <= (limit as u64).min(self.remaining);
        // RdfReadBudget checks file size before reserving aggregate bytes.
        if stamp.length <= limit as u64 {
            self.remaining = self.remaining.saturating_sub(stamp.length);
        }
        self.pending.remove(&key);
        self.inputs.saved.insert(key, stamp);
        Ok(kept.then_some(bytes))
    }

    pub(super) fn files(&mut self, group: Source) -> Result<BTreeMap<String, Vec<u8>>> {
        let keys: Vec<_> = self
            .pending
            .iter()
            .filter(|(_, kind)| **kind == group)
            .map(|(key, _)| key.clone())
            .collect();
        let mut files = BTreeMap::new();
        for key in keys {
            let data = self
                .read_file(key.clone(), false)?
                .context("Missing required RDF data.")?;
            files.insert(key, data);
        }
        if group == Source::Tables && self.pending.values().any(|kind| *kind == Source::TextPage) {
            let select = lists::text_page_selector(&files, self.start)?;
            let review = self.mode == ReadMode::Review;
            let requested: Vec<_> = self
                .pending
                .keys()
                .filter_map(|name| {
                    let (ids, listed) = select(name)?;
                    (review || listed).then(|| (name.clone(), ids, listed))
                })
                .collect();
            let mut seen = HashSet::new();
            for (name, ids, listed) in requested {
                if !seen.insert(ids) {
                    // Keep the duplicate name for localized::read to invalidate
                    // the collection. Only the first page consumes read bytes.
                    files.insert(name, Vec::new());
                    continue;
                }
                let bytes = self
                    .read_file(name.clone(), false)?
                    .context("Missing RDF text page.")?;
                // Faceplate review reads all pages after the list pass. Charge
                // shared pages in both passes while retaining just one copy.
                if review && listed {
                    self.remaining = self
                        .remaining
                        .checked_sub(bytes.len() as u64)
                        .context(READ_LIMIT)?;
                }
                files.insert(name, bytes);
            }
        }
        Ok(files)
    }

    // Only consult localized libraries after validating the neutral library.
    // The ordered map follows ImageLibraryFiles.Discover's ordinal filename order.
    pub(super) fn image(&mut self, neutral: bool) -> Result<Option<(u32, ImageInput)>> {
        let next = self.pending.iter().find_map(|(name, kind)| match kind {
            Source::Image(locale) if (*locale == 127) == neutral => Some((name.clone(), *locale)),
            _ => None,
        });
        let Some((name, locale)) = next else {
            return Ok(None);
        };
        let input = self
            .read_file(name, true)?
            .map_or(ImageInput::OverLimit, ImageInput::Bytes);
        Ok(Some((locale, input)))
    }

    // Even unrequested screen, faceplate and image files are part of the stamp.
    pub(super) fn finish(mut self) -> Result<Inputs> {
        for name in self.pending.into_keys() {
            let stamp = fingerprint(
                &self.root.join(&name),
                false,
                &mut self.fingerprint_bytes,
                self.start,
                None,
            )?;
            self.inputs.saved.insert(name, stamp);
        }
        Ok(self.inputs)
    }
}

impl Inputs {
    pub(super) fn faceplates<'a>(
        &'a self,
        root: &'a Path,
        start: Instant,
        remaining: u64,
    ) -> FaceplateReader<'a> {
        let entries = self
            .saved
            .iter()
            .filter(|(name, _)| name.starts_with("faceplates/"))
            .map(|(name, stamp)| (name.to_ascii_lowercase(), (name.as_str(), stamp)))
            .collect();
        FaceplateReader {
            root,
            entries,
            remaining,
            start,
        }
    }

    pub(super) fn screens<'a>(
        &'a self,
        root: &'a Path,
        start: Instant,
        remaining: u64,
        list_bytes: u64,
    ) -> ScreenReader<'a> {
        let mut screens = BTreeMap::new();
        for (name, stamp) in &self.saved {
            if name.starts_with("screens/") {
                let lower = name.to_ascii_lowercase();
                if let Some(number) = lower
                    .strip_prefix("screens/screen_")
                    .and_then(|n| n.strip_suffix(".rdf"))
                    && let Ok(id) = number.parse::<u32>()
                    && number == id.to_string()
                {
                    screens.insert(id, (name.as_str(), stamp));
                }
            }
        }
        ScreenReader {
            root,
            screens,
            remaining,
            list_bytes,
            start,
        }
    }

    pub(super) fn verify(&self, root: &Path, start: Instant) -> Result<()> {
        let current = Capture::new(root, start, ReadMode::Bundle, 0)
            .and_then(Capture::finish)
            .context(CHANGED)?;
        ensure!(*self == current, CHANGED);
        Ok(())
    }

    pub(super) fn saved_content_id(&self) -> String {
        // BinaryWriter.Write(string) prefixes each UTF-8 string with a
        // seven-bit encoded byte length. Ordering is .NET ordinal UTF-16.
        fn field(sha: &mut Sha256, text: &str) {
            let mut n = text.len();
            while n >= 128 {
                sha.update([(n as u8 & 0x7f) | 0x80]);
                n >>= 7;
            }
            sha.update([n as u8]);
            sha.update(text.as_bytes());
        }
        let mut sha = Sha256::new();
        field(&mut sha, "Deifinu Saved resources v1");
        // The managed fingerprint uses constants for the two singleton
        // list files, but preserves enumerated file names for other inputs.
        let mut ordered: Vec<_> = self
            .saved
            .iter()
            .map(|(name, stamp)| {
                let key = [
                    "general/textListLibrary.rdf",
                    "graphics/graphicListLibrary.rdf",
                ]
                .into_iter()
                .find(|path| name.eq_ignore_ascii_case(path))
                .unwrap_or(name);
                (key, stamp)
            })
            .collect();
        ordered.sort_unstable_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
        for (name, stamp) in ordered {
            field(&mut sha, name);
            field(&mut sha, &crate::hash::hex_upper(&stamp.digest));
        }
        crate::hash::hex_lower(&sha.finalize())
    }
}
