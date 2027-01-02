//! Check worker manifests against leased export or defaults probe folders.
//! Only names enumerated beneath pinned directories are opened. The bytes
//! returned here are the same bytes whose digests were checked.
use crate::startup::workspaces::paths;
use crate::worker::{Failure, cancelled};
use anyhow::{Context, Result, bail, ensure};
use deifinu::{hash::hex_lower, ordinal_path_key, vci::validate_path};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Read};
use std::os::windows::fs::OpenOptionsExt;
use std::path::Path;
use windows_sys::Win32::Storage::FileSystem::FILE_SHARE_READ;

#[cfg(test)]
mod tests;

// Apply VCI's source budgets to the whole response, including companions
// and unrecognized files, and bound the pinned directory handles and names.
const MIB: u64 = 1024 * 1024;
const MAX_FILES: usize = 8192;
const MAX_DIRECTORIES: usize = 8192;
const MAX_DEPTH: usize = 64;
const MAX_NAMES: usize = 16 * 1024 * 1024;
const MISMATCH: &str = "The worker's export does not match its manifest:";
const INVALID: &str = "The worker's export manifest is invalid.";
const UNSAFE: &str = "The worker's export contains an unsafe or ambiguous path.";
const CHANGED: &str = "The worker's export changed during verification.";
const TOO_MANY: &str = "SIMATIC SD workspace exceeds the 8192 file limit.";

fn check_cancelled() -> Result<()> {
    if cancelled() {
        return Err(Failure::remote("cancelled", "The operation was canceled.").into());
    }
    Ok(())
}

// WorkFolderManifest checks the resolved name before StageBatch rejects
// aliases. Resolve only for lookup in our own inventory, never for IO.
fn claim_name(path: &str) -> Option<(String, bool)> {
    if path.starts_with(['/', '\\']) || path.contains(':') {
        return None;
    }
    let mut name = String::new();
    let mut alias = false;
    for part in path.split(['/', '\\']) {
        match part {
            "" | "." => alias = true,
            ".." if name.is_empty() => return None,
            ".." => {
                alias = true;
                name.truncate(name.rfind('/').unwrap_or(0));
            }
            _ => {
                if !name.is_empty() {
                    name.push('/');
                }
                name.push_str(part);
            }
        }
    }
    validate_path(&name).ok()?;
    Some((name, alias))
}

pub(super) fn read(
    folder: &Path,
    device_path: &str,
    manifest: &Value,
) -> Result<BTreeMap<String, Vec<u8>>> {
    check_cancelled()?;
    validate_path(device_path).context(UNSAFE)?;
    let prefix = ordinal_path_key(&format!("{device_path}/"));
    let rows = manifest_rows(manifest)?;
    let mut snapshot = Snapshot::open(folder)?;
    let (problems, invalid_path) = check_rows(&mut snapshot, rows, &prefix)?;
    if !problems.is_empty() {
        bail!("{MISMATCH} {}", problems.join(" "));
    }
    if let Some(path) = invalid_path {
        bail!("The worker's file '{path}' is outside the export device or listed twice.");
    }
    snapshot.verify_membership(folder)?;
    Ok(snapshot.into_files())
}

pub(in crate::worker) struct ProbeOutput {
    pub(in crate::worker) files: BTreeMap<String, Vec<u8>>,
    pub(in crate::worker) warnings: Vec<String>,
}

// Probe diagnostics are warnings, and there is no device-prefix restriction.
// As with VCI, publish only the bytes read from the pinned work folder.
pub(in crate::worker) fn probe_output(folder: &Path, manifest: &Value) -> Result<ProbeOutput> {
    let rows = manifest_rows(manifest)?;
    let mut snapshot = Snapshot::open(folder)?;
    ensure!(
        snapshot
            .files
            .contains_key(&ordinal_path_key("defaults.json")),
        "The worker did not produce defaults.json."
    );
    let (warnings, _) = check_rows(&mut snapshot, rows, "")?;
    // Unlisted files and rows with stale sizes were not read by check_rows.
    for file in snapshot.files.values_mut() {
        file.digest()?;
    }
    snapshot.verify_membership(folder)?;
    Ok(ProbeOutput {
        files: snapshot.into_files(),
        warnings,
    })
}

fn manifest_rows(manifest: &Value) -> Result<&[Value]> {
    let rows = manifest["files"].as_array().context(INVALID)?;
    ensure!(rows.len() <= MAX_FILES, TOO_MANY);
    Ok(rows)
}

fn check_rows<'a>(
    snapshot: &mut Snapshot,
    rows: &'a [Value],
    prefix: &str,
) -> Result<(Vec<String>, Option<&'a str>)> {
    let mut listed = HashSet::new();
    let mut problems = Vec::new();
    let mut invalid_path = None;
    let mut path_budget = MAX_NAMES;
    for row in rows {
        check_cancelled()?;
        let path = row["path"].as_str().context(INVALID)?;
        let size = row["bytes"].as_i64().context(INVALID)?;
        let hash = row["sha256"].as_str().context(INVALID)?;
        path_budget = path_budget.checked_sub(path.len()).context(UNSAFE)?;
        let Some((name, alias)) = claim_name(path) else {
            problems.push(format!("{path}: the path leaves the work folder."));
            continue;
        };
        let key = ordinal_path_key(&name);
        let source = snapshot.files.get_mut(&key);
        // Defer StageBatch's device and uniqueness error until all managed
        // manifest diagnostics have been collected. Never accept aliases.
        let owned = key.starts_with(prefix) && source.as_ref().is_none_or(|s| s.name == name);
        if !listed.insert(key) || !owned || alias {
            invalid_path.get_or_insert(path);
        }
        match source {
            None => problems.push(format!("{path}: the file is missing.")),
            Some(file) if file.size != size => {
                problems.push(format!("{path}: the size differs from the manifest."));
            }
            Some(file) => {
                if !file.digest()?.eq_ignore_ascii_case(hash) {
                    problems.push(format!("{path}: the content differs from the manifest."));
                }
            }
        }
    }
    let mut extras: Vec<_> = snapshot
        .files
        .iter()
        .filter(|(key, _)| !listed.contains(*key))
        .map(|(_, file)| &file.name)
        .collect();
    extras.sort_unstable_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    problems.extend(
        extras
            .into_iter()
            .map(|name| format!("{name}: the file is not in the manifest.")),
    );
    if snapshot.directories.is_empty() {
        problems.push("The work folder is missing.".to_owned());
    }
    Ok((problems, invalid_path))
}

struct Source {
    name: String,
    file: File,
    size: i64,
    data: Vec<u8>,
    digest: Option<String>,
}

impl Source {
    // At most one bounded read even when the worker repeats a name.
    fn digest(&mut self) -> Result<&str> {
        if self.digest.is_none() {
            self.data.resize(self.size as usize, 0);
            let mut hash = Sha256::new();
            for block in self.data.chunks_mut(64 * 1024) {
                check_cancelled()?;
                self.file.read_exact(block)?;
                hash.update(block);
            }
            ensure!(self.file.read(&mut [0])? == 0, CHANGED);
            self.digest = Some(hex_lower(&hash.finalize()));
        }
        self.digest.as_deref().context(CHANGED)
    }
}

#[derive(Default)]
struct Snapshot {
    pins: Vec<File>,
    directories: Vec<(String, usize)>,
    files: HashMap<String, Source>,
}

fn entries(folder: &Path) -> Result<fs::ReadDir> {
    let metadata = folder.symlink_metadata()?;
    ensure!(metadata.is_dir() && paths::plain(&metadata), UNSAFE);
    Ok(fs::read_dir(folder)?)
}

fn relative_name(root: &Path, path: &Path) -> Result<String> {
    let name = path
        .strip_prefix(root)?
        .to_str()
        .context(UNSAFE)?
        .replace('\\', "/");
    validate_path(&name).context(UNSAFE)?;
    Ok(name)
}

impl Snapshot {
    fn into_files(self) -> BTreeMap<String, Vec<u8>> {
        self.files
            .into_values()
            .map(|file| (file.name, file.data))
            .collect()
    }

    fn open(root: &Path) -> Result<Self> {
        let pins = match paths::pin_directory(root, false) {
            Ok(pins) => pins,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Self::default()),
            Err(error) => return Err(error.into()),
        };
        let mut snapshot = Self {
            pins,
            directories: vec![(String::new(), 0)],
            files: HashMap::new(),
        };
        let mut names = HashSet::new();
        let mut path_budget = MAX_NAMES;
        let mut remaining = 64 * MIB;
        let mut index = 0;
        while let Some((folder, depth)) = snapshot.directories.get(index) {
            check_cancelled()?;
            let folder = root.join(folder);
            let depth = *depth;
            index += 1;
            for entry in entries(&folder)? {
                check_cancelled()?;
                let entry = entry?;
                let path = entry.path();
                let metadata = entry.metadata()?;
                ensure!(paths::plain(&metadata), UNSAFE);
                let name = relative_name(root, &path)?;
                path_budget = path_budget.checked_sub(name.len()).context(UNSAFE)?;
                let key = ordinal_path_key(&name);
                ensure!(names.insert(key.clone()), UNSAFE);
                if metadata.is_dir() {
                    ensure!(
                        depth < MAX_DEPTH && snapshot.directories.len() <= MAX_DIRECTORIES,
                        UNSAFE
                    );
                    snapshot.pins.push(paths::pin_child(&path)?);
                    snapshot.directories.push((name, depth + 1));
                    continue;
                }
                ensure!(metadata.is_file(), UNSAFE);
                ensure!(snapshot.files.len() < MAX_FILES, TOO_MANY);
                let file = paths::open_file(
                    &path,
                    File::options().read(true).share_mode(FILE_SHARE_READ),
                )?;
                let size = file.metadata()?.len();
                ensure!(
                    size <= (32 * MIB).min(remaining),
                    "SIMATIC SD source exceeds the 32 MiB file or 64 MiB workspace limit."
                );
                remaining -= size;
                snapshot.files.insert(
                    key,
                    Source {
                        name,
                        file,
                        size: size as i64,
                        data: Vec::new(),
                        digest: None,
                    },
                );
            }
        }
        Ok(snapshot)
    }

    // Open handles prevent removals or replacements. Check for new siblings
    // after reading the payload, without recursing into unexpected paths.
    fn verify_membership(&self, root: &Path) -> Result<()> {
        let mut expected: HashSet<_> = self
            .files
            .values()
            .map(|file| file.name.as_str())
            .chain(
                self.directories
                    .iter()
                    .skip(1)
                    .map(|(name, _)| name.as_str()),
            )
            .collect();
        for (dir, _) in &self.directories {
            check_cancelled()?;
            for entry in entries(&root.join(dir))? {
                check_cancelled()?;
                let entry = entry?;
                let name = relative_name(root, &entry.path())?;
                ensure!(
                    paths::plain(&entry.metadata()?) && expected.remove(name.as_str()),
                    CHANGED
                );
            }
        }
        ensure!(expected.is_empty(), CHANGED);
        Ok(())
    }
}
