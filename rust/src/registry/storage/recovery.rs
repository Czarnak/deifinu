//! A journal names candidate entries. It does not prove ownership of a directory.
use super::{Budget, TRANSACTION, directory, metadata};
use crate::registry::{Entry, Index, Registry, review, unbom, valid_hash, validate_hashes};
use crate::vci::move_directory;
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

const UNKNOWN: &str = "Unrecognized files in the registry transaction directory.";

// Only unlink files checked during recovery or created by this writer. Remove
// directories only when empty, so a late arrival is never recursively deleted.
#[derive(Default)]
pub(super) struct Cleanup {
    files: Vec<PathBuf>,
    directories: BTreeSet<PathBuf>,
}

impl Cleanup {
    pub(super) fn create_parents(&mut self, stage: &Path, file: &Path) -> Result<()> {
        let mut folder = stage.to_owned();
        for component in file
            .strip_prefix(stage)?
            .parent()
            .context(UNKNOWN)?
            .components()
        {
            folder.push(component);
            if !self.directories.contains(&folder) {
                fs::create_dir(&folder)?;
                // Even the first file creation in this folder can fail.
                self.directories.insert(folder.clone());
            }
            ensure!(directory(&folder)?, UNKNOWN);
        }
        Ok(())
    }

    pub(super) fn track(&mut self, stage: &Path, file: &Path) {
        self.files.push(file.to_owned());
        self.directories.extend(
            file.ancestors()
                .skip(1)
                .take_while(|path| *path != stage)
                .map(Path::to_owned),
        );
    }

    pub(super) fn remove(self, stage: &Path) -> Result<()> {
        review::folder(stage)?;
        for folder in &self.directories {
            directory(folder)?;
        }
        let mut ready = Vec::new();
        for file in self.files {
            let Some(info) = metadata(&file)? else {
                continue;
            };
            ensure!(info.is_file(), UNKNOWN);
            // Hold delete access to every file before removing even one.
            // A sharing violation must leave a verifiable package for retry.
            #[cfg(windows)]
            let access = {
                use std::os::windows::fs::OpenOptionsExt;
                use windows_sys::Win32::Storage::FileSystem::{
                    DELETE, FILE_FLAG_OPEN_REPARSE_POINT,
                };
                ensure!(
                    !info.permissions().readonly(),
                    "Read-only registry transaction file."
                );
                fs::File::options()
                    .access_mode(DELETE)
                    .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
                    .open(&file)?
            };
            #[cfg(not(windows))]
            let access = ();
            ready.push((file, access));
        }
        for (file, _access) in ready {
            fs::remove_file(file)?;
        }
        for folder in self.directories.into_iter().rev() {
            fs::remove_dir(folder)?;
        }
        fs::remove_dir(stage)?;
        Ok(())
    }

    fn check_entry(
        &mut self,
        budget: &mut Budget,
        stage: &Path,
        source: &Path,
        hash: &str,
    ) -> Result<()> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Metadata {
            format_version: u32,
            version_guid: Option<String>,
        }
        let bytes = budget.read(source, "entry.json")?.context(UNKNOWN)?;
        let metadata: Metadata = serde_json::from_slice(unbom(&bytes))?;
        ensure!(metadata.format_version == 1, UNKNOWN);
        if let Some(guid) = &metadata.version_guid {
            uuid::Uuid::parse_str(guid)?;
        }
        let entry = Entry::read(budget, source, None, metadata.version_guid)?;
        ensure!(entry.metadata["contentHash"] == hash, UNKNOWN);
        let destination = stage.join(hash);
        let mut allowed = BTreeSet::new();
        for relative in entry.files.keys().map(String::as_str).chain(["entry.json"]) {
            let path = Path::new(relative);
            allowed.extend(
                path.ancestors()
                    .filter(|p| !p.as_os_str().is_empty())
                    .map(Path::to_owned),
            );
            self.track(stage, &destination.join(path));
        }
        let mut pending = vec![source.to_owned()];
        while let Some(folder) = pending.pop() {
            for child in fs::read_dir(folder)? {
                let path = child?.path();
                ensure!(allowed.remove(path.strip_prefix(source)?), UNKNOWN);
                let info = super::metadata(&path)?.context(UNKNOWN)?;
                ensure!(info.is_file() || info.is_dir(), UNKNOWN);
                if info.is_dir() {
                    pending.push(path);
                }
            }
        }
        ensure!(allowed.is_empty(), UNKNOWN);
        Ok(())
    }
}

impl Registry {
    pub(in crate::registry) fn recover(&self) -> Result<()> {
        review::folder(&self.root)?;
        let stage = self.root.join(TRANSACTION);
        if !directory(&stage)? {
            return Ok(());
        }
        let mut budget = Budget::new();
        let mut cleanup = Cleanup::default();
        let mut journal = Vec::new();
        for child in fs::read_dir(&stage)? {
            let path = child?.path();
            let name = path.file_name().and_then(|n| n.to_str()).context(UNKNOWN)?;
            let info = metadata(&path)?.context(UNKNOWN)?;
            if info.is_dir() && valid_hash(name) {
                cleanup.check_entry(&mut budget, &stage, &path, name)?;
                continue;
            }
            ensure!(info.is_file(), UNKNOWN);
            ensure!(
                matches!(
                    name,
                    "created.json"
                        | "created.tmp"
                        | "created.json.tmp"
                        | "catalog.json"
                        | "baseline.json"
                ),
                UNKNOWN
            );
            let bytes = Budget::new().read(&stage, name)?.context(UNKNOWN)?;
            match name {
                "created.json" | "created.tmp" | "created.json.tmp" => {
                    let hashes: Vec<String> = serde_json::from_slice(unbom(&bytes))?;
                    validate_hashes(&hashes)?;
                    if name == "created.json" {
                        journal = hashes;
                    }
                }
                "catalog.json" | "baseline.json" => {
                    let index: Index = serde_json::from_slice(unbom(&bytes))?;
                    ensure!(index.format_version == 1, UNKNOWN);
                    validate_hashes(&index.entries)?;
                }
                _ => anyhow::bail!(UNKNOWN),
            }
            cleanup.track(&stage, &path);
        }
        let entries = self.root.join("entries");
        directory(&entries)?;
        let mut moves = Vec::new();
        for hash in journal {
            let source = entries.join(&hash);
            let destination = stage.join(&hash);
            if !self.entries.contains_key(&hash) && !directory(&destination)? && directory(&source)?
            {
                cleanup.check_entry(&mut budget, &stage, &source, &hash)?;
                moves.push((source, destination));
            }
        }
        // Validate every orphan before moving even the first one.
        for (source, destination) in moves {
            move_directory(&source, &destination)?;
        }
        cleanup.remove(&stage)
    }
}
