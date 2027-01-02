//! Pin the same Saved inputs as NativeRdfInputFingerprint. Project and screen
//! files are hashed in chunks; the offline reader never parses the project.
use super::*;
use std::ffi::OsString;
use std::time::SystemTime;

mod context;
pub(super) use context::has_unsaved_context;
#[cfg(test)]
mod tests;

const FILE_LIMIT: usize = 8192;
const FINGERPRINT_LIMIT: u64 = 512 * MIB as u64;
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
            return read(&path, false, Instant::now());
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
struct FileStamp {
    length: u64,
    modified: SystemTime,
    digest: [u8; 32],
}

#[derive(Clone, PartialEq)]
pub(super) struct Inputs {
    project: Option<(OsString, FileStamp)>,
    saved: BTreeMap<String, FileStamp>,
}

#[derive(Default)]
pub(super) struct Capture {
    pub files: BTreeMap<String, Vec<u8>>,
    pub images: Vec<(u32, ImageInput)>,
}

pub(super) enum ImageInput {
    Bytes(Vec<u8>),
    OverLimit,
}

enum Source {
    Device,
    Image(u32),
    Tables,
    HashOnly,
}

fn source(name: &str, capture_faceplates: bool) -> Source {
    if matches!(name, IDENTIFICATION | MANIFEST | MAIN | STAMP) {
        return Source::Device;
    }
    if name.starts_with("screens/") || (!capture_faceplates && name.starts_with("faceplates/")) {
        return Source::HashOnly;
    }
    let lower = name.to_ascii_lowercase();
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
    start: Instant,
}

impl ScreenReader<'_> {
    pub(super) fn screen_bytes(&mut self, id: u32) -> Result<Option<Vec<u8>>> {
        check(self.start)?;
        let Some(&(name, expected)) = self.screens.get(&id) else {
            return Ok(None);
        };
        if expected.length > self.remaining.min(32 * MIB as u64) {
            return Ok(None);
        }
        let mut bytes = vec![];
        let stamp = fingerprint(
            &self.root.join(name),
            false,
            &mut self.remaining,
            self.start,
            Some(Retain {
                bytes: &mut bytes,
                limit: 32 * MIB,
                optional_image: false,
            }),
        )
        .context(CHANGED)?;
        ensure!(stamp == *expected, CHANGED);
        Ok(Some(bytes))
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

impl Inputs {
    pub(super) fn screens<'a>(&'a self, root: &'a Path, start: Instant) -> ScreenReader<'a> {
        let mut screens = BTreeMap::new();
        let mut remaining = 128 * MIB as u64;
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
            } else if matches!(source(name, false), Source::Device | Source::Image(_))
                && stamp.length <= 32 * MIB as u64
            {
                // NativeRdfGraphics joins screen names before reading lists.
                remaining = remaining.saturating_sub(stamp.length);
            }
        }
        ScreenReader {
            root,
            screens,
            remaining,
            start,
        }
    }

    pub(super) fn capture(
        root: &Path,
        start: Instant,
        mut data: Option<&mut Capture>,
        capture_faceplates: bool,
    ) -> Result<Self> {
        let names = relative_paths(root, start)?;
        let mut remaining = FINGERPRINT_LIMIT;
        let mut decode = 128 * MIB;
        let project = if let Some(project) = unique_project(root, start)? {
            ensure!(
                names.len() < FILE_LIMIT,
                "The selected snapshot has too many input files."
            );
            let stamp = fingerprint(&project, true, &mut remaining, start, None)?;
            Some((project.file_name().unwrap().to_owned(), stamp))
        } else {
            None
        };
        let mut saved = BTreeMap::new();
        let mut seen = HashSet::new();
        // Reserve the neutral library first, then localized libraries in
        // ordinal order, before list and faceplate data.
        let mut sources: Vec<_> = names
            .into_iter()
            .map(|name| {
                let kind = source(&name, capture_faceplates);
                (name, kind)
            })
            .collect();
        let order = |kind: &Source| match kind {
            Source::Device => 0,
            Source::Image(127) => 1,
            Source::Image(_) => 2,
            Source::Tables => 3,
            Source::HashOnly => 4,
        };
        sources.sort_unstable_by(|(name, kind), (other, other_kind)| {
            order(kind)
                .cmp(&order(other_kind))
                .then_with(|| name.cmp(other))
        });
        for (key, kind) in sources {
            ensure!(
                seen.insert(key.to_ascii_lowercase()),
                "Duplicate compiled resource path {key}"
            );
            let limit = match key.as_str() {
                MANIFEST | MAIN => 2 * MIB,
                STAMP => 128,
                _ => 32 * MIB,
            };
            let mut bytes = vec![];
            let keep = data.is_some() && !matches!(kind, Source::HashOnly);
            let retain = keep.then_some(Retain {
                bytes: &mut bytes,
                limit: limit.min(decode),
                optional_image: matches!(kind, Source::Image(_)),
            });
            let stamp = fingerprint(&root.join(&key), false, &mut remaining, start, retain)?;
            if keep && let Some(capture) = data.as_deref_mut() {
                if let Source::Image(locale) = kind {
                    let input = if stamp.length > limit.min(decode) as u64 {
                        ImageInput::OverLimit
                    } else {
                        ImageInput::Bytes(bytes)
                    };
                    capture.images.push((locale, input));
                } else {
                    capture.files.insert(key.clone(), bytes);
                }
                // RdfReadBudget checks file size before reserving aggregate bytes.
                if stamp.length <= limit as u64 {
                    decode = decode.saturating_sub(stamp.length as usize);
                }
            }
            saved.insert(key, stamp);
        }
        Ok(Self { project, saved })
    }

    pub(super) fn verify(&self, root: &Path, start: Instant) -> Result<()> {
        let current = Self::capture(root, start, None, false).context(CHANGED)?;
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
