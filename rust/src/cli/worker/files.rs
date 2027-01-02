//! WorkerFileSet inventory and BinaryWriter-compatible cache identity.
//! Keep the checked handles open, including subdirectories, until launch.
use super::{EXE, cancelled};
use crate::startup::workspaces::paths;
use anyhow::{Context, Result, bail, ensure};
use deifinu::{hash::hex_lower, ordinal_path_key};
use serde::Deserialize;
use serde::de::IgnoredAny;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, Read, Seek};
use std::os::windows::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ};

#[cfg(test)]
mod tests;

// Bound open handles (files plus directories), traversal depth and bytes
// for both bundled and cached trees. The lock has a separate JSON budget.
const MAX_ENTRIES: usize = 8192;
const MAX_DEPTH: usize = 64;
const MAX_BYTES: u64 = 512 * 1024 * 1024;
const MAX_LOCK: u64 = 16 * 1024 * 1024;
const BLOCK: usize = 64 * 1024;
const INVALID_MANIFEST: &str = "The bundled worker manifest is invalid.";
const INVALID_ENTRY: &str = "The bundled worker manifest has an invalid file entry.";
const INVALID_FILE: &str = "The worker file set contains an invalid or duplicate entry.";
const MISMATCH: &str = "The bundled worker files do not match the worker manifest.";

pub(super) struct Inventory {
    pub key: String,
    pub entries: Vec<Entry>,
    directories: Vec<(PathBuf, File)>,
}

pub(super) struct Entry {
    pub path: String,
    pub hash: String,
    pub file: File,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    worker_version: String,
    // Decode entries separately so malformed entries preserve their own
    // diagnostic, distinct from an invalid manifest header.
    files: Vec<ManifestEntry>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum ManifestEntry {
    File { path: String, sha256: String },
    Invalid(IgnoredAny),
}

fn check_cancelled() -> Result<()> {
    if cancelled() {
        return Err(
            io::Error::new(io::ErrorKind::Interrupted, "The operation was canceled.").into(),
        );
    }
    Ok(())
}

fn require_plain(path: &Path, metadata: &fs::Metadata) -> Result<()> {
    ensure!(
        paths::plain(metadata),
        "The worker path '{}' is a filesystem link.",
        path.display()
    );
    Ok(())
}

fn read_only(path: &Path, cached: bool) -> Result<File> {
    let mut options = File::options();
    options.read(true).share_mode(FILE_SHARE_READ);
    if cached {
        // Cache and manifest files must not alias another file.
        return Ok(paths::open_file(path, &mut options)?);
    }
    // A bundled source can itself be a hard link. Never permit writing or
    // deleting the underlying file through another name while it is in use.
    let file = options
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let metadata = file.metadata()?;
    require_plain(path, &metadata)?;
    ensure!(metadata.is_file(), INVALID_FILE);
    Ok(file)
}

fn relative_name(root: &Path, path: &Path) -> Result<String> {
    let name = path
        .strip_prefix(root)?
        .to_str()
        .context(INVALID_FILE)?
        .replace('\\', "/");
    // Reject ambiguous Win32 components before the path can be
    // used by the cache as a relative copy destination.
    deifinu::vci::validate_path(&name).context(INVALID_FILE)?;
    Ok(name)
}

fn validate_and_sort<T>(files: &mut [(String, T)], mut seen: HashSet<String>) -> Result<()> {
    for (path, _) in files.iter() {
        check_cancelled()?;
        ensure!(
            !path.contains(['\\', ':'])
                && !path.split('/').any(|part| matches!(part, "" | "." | ".."))
                && seen.insert(ordinal_path_key(path)),
            INVALID_FILE
        );
    }
    ensure!(
        files.iter().any(|(path, _)| path == EXE),
        "The worker file set is missing '{EXE}'."
    );
    files.sort_unstable_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
    Ok(())
}

impl Inventory {
    // The cache holds the enclosing root and its ancestors. Pin each child
    // before traversing it and authenticate the file handles used for copying.
    pub(super) fn read(root: &Path, cached: bool) -> Result<Self> {
        check_cancelled()?;
        require_plain(root, &root.symlink_metadata()?)?;
        let mut pending = vec![(root.to_owned(), 0)];
        let mut directories = Vec::new();
        let mut directory_names = HashSet::new();
        let mut files = Vec::new();
        while let Some((folder, depth)) = pending.pop() {
            check_cancelled()?;
            for entry in fs::read_dir(folder)? {
                check_cancelled()?;
                ensure!(
                    files.len() + directories.len() < MAX_ENTRIES,
                    "Too many worker files or directories."
                );
                let entry = entry?;
                let path = entry.path();
                let metadata = entry.metadata()?;
                require_plain(&path, &metadata)?;
                let name = relative_name(root, &path)?;
                if metadata.is_dir() {
                    ensure!(depth < MAX_DEPTH, "The worker directory tree is too deep.");
                    ensure!(
                        directory_names.insert(ordinal_path_key(&name)),
                        INVALID_FILE
                    );
                    directories.push((path.clone(), paths::pin_child(&path)?));
                    pending.push((path, depth + 1));
                } else {
                    ensure!(metadata.is_file(), INVALID_FILE);
                    files.push((name, read_only(&path, cached)?));
                }
            }
        }
        validate_and_sort(&mut files, directory_names)?;
        let mut key = Sha256::new();
        key.update((files.len() as i32).to_le_bytes());
        let mut entries = Vec::with_capacity(files.len());
        let mut remaining = MAX_BYTES;
        let mut buffer = vec![0; BLOCK];
        for (path, mut file) in files {
            let size = file.metadata()?.len();
            remaining = remaining
                .checked_sub(size)
                .context("The worker file set exceeds 512 MiB.")?;
            let mut digest = Sha256::new();
            let mut left = size;
            let mut reader = (&mut file).take(size + 1);
            loop {
                check_cancelled()?;
                let n = reader.read(&mut buffer)?;
                if n == 0 {
                    break;
                }
                left = left
                    .checked_sub(n as u64)
                    .context("The worker file changed while reading it.")?;
                digest.update(&buffer[..n]);
            }
            ensure!(left == 0, "The worker file changed while reading it.");
            file.rewind()?;
            let digest: [u8; 32] = digest.finalize().into();
            // BinaryWriter.Write(string) emits a 7-bit encoded UTF-8 byte
            // length, followed by those bytes and the raw SHA-256 digest.
            let mut len = path.len();
            while len >= 128 {
                key.update([len as u8 | 0x80]);
                len >>= 7;
            }
            key.update([len as u8]);
            key.update(path.as_bytes());
            key.update(digest);
            entries.push(Entry {
                path,
                hash: hex_lower(&digest),
                file,
            });
        }
        let inventory = Self {
            key: hex_lower(&key.finalize()),
            entries,
            directories,
        };
        inventory.verify_membership(root)?;
        Ok(inventory)
    }

    // Handles protect existing names, but a directory can still gain a
    // sibling while hashing. Reject any additions before returning the set.
    fn verify_membership(&self, root: &Path) -> Result<()> {
        let changed = || io::Error::other("The worker file set changed while reading it.");
        let mut files: HashSet<_> = self.entries.iter().map(|e| e.path.as_str()).collect();
        let folders = || self.directories.iter().map(|(path, _)| path.as_path());
        let mut dirs: HashSet<_> = folders().collect();
        for folder in std::iter::once(root).chain(folders()) {
            check_cancelled()?;
            require_plain(folder, &folder.symlink_metadata()?)?;
            for entry in fs::read_dir(folder)? {
                check_cancelled()?;
                let entry = entry?;
                let path = entry.path();
                let metadata = entry.metadata()?;
                require_plain(&path, &metadata)?;
                let expected = if metadata.is_dir() {
                    dirs.remove(path.as_path())
                } else {
                    metadata.is_file() && files.remove(relative_name(root, &path)?.as_str())
                };
                ensure!(expected, changed());
            }
        }
        ensure!(files.is_empty() && dirs.is_empty(), changed());
        Ok(())
    }

    pub(super) fn verify_lock(&self, path: &Path) -> Result<()> {
        check_cancelled()?;
        let metadata = match path.symlink_metadata() {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                bail!("Could not find file '{}'.", path.display())
            }
            Err(error) => return Err(error.into()),
        };
        require_plain(path, &metadata)?;
        let mut file = read_only(path, true)?;
        let size = file.metadata()?.len();
        ensure!(size <= MAX_LOCK, INVALID_MANIFEST);
        let mut bytes = vec![0; size as usize];
        for chunk in bytes.chunks_mut(BLOCK) {
            check_cancelled()?;
            file.read_exact(chunk)?;
        }
        ensure!(file.read(&mut [0])? == 0, INVALID_MANIFEST);
        let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes);
        // A derived struct also accepts a positional array. The managed
        // worker contract requires objects for both manifest and records.
        ensure!(bytes.trim_ascii_start().starts_with(b"{"), INVALID_MANIFEST);
        let manifest: Manifest = serde_json::from_slice(bytes).context(INVALID_MANIFEST)?;
        ensure!(!manifest.worker_version.trim().is_empty(), INVALID_MANIFEST);
        ensure!(manifest.files.len() <= MAX_ENTRIES, INVALID_MANIFEST);
        let mut files = Vec::with_capacity(manifest.files.len());
        for record in manifest.files {
            check_cancelled()?;
            let ManifestEntry::File { path, sha256 } = record else {
                bail!(INVALID_ENTRY);
            };
            files.push((path, sha256));
        }
        ensure!(
            files.iter().all(|(_, hash)| hash.len() == 64
                && hash.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))),
            INVALID_FILE
        );
        validate_and_sort(&mut files, HashSet::new())?;
        ensure!(
            self.records().eq(files
                .iter()
                .map(|(path, hash)| (path.as_str(), hash.as_str()))),
            MISMATCH
        );
        Ok(())
    }

    pub(super) fn matches(&self, other: &Self) -> bool {
        self.records().eq(other.records())
    }

    fn records(&self) -> impl Iterator<Item = (&str, &str)> {
        self.entries
            .iter()
            .map(|entry| (entry.path.as_str(), entry.hash.as_str()))
    }
}
