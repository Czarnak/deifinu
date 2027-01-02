mod recovery;

use super::{Registry, review, validate_hashes};
use crate::vci::{move_directory, validate_path};
use anyhow::{Context, Result, ensure};
use serde_json::json;
use std::fs::{self, File, Metadata};
use std::io::{ErrorKind, Read, Write};
#[cfg(windows)]
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;
use std::time::{Duration, Instant};
#[cfg(windows)]
use windows_sys::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_DELETE, FILE_SHARE_READ,
};

const TRANSACTION: &str = ".registry-transaction";
const LIMIT: &str = "Faceplate file or catalog exceeds the byte limit.";

fn metadata(path: &Path) -> Result<Option<Metadata>> {
    let info = match path.symlink_metadata() {
        Ok(info) => info,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    check_link(&info)?;
    Ok(Some(info))
}

fn check_link(info: &Metadata) -> Result<()> {
    #[cfg(windows)]
    ensure!(
        info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0,
        "Faceplate storage cannot traverse reparse points."
    );
    ensure!(
        !info.is_symlink(),
        "Faceplate storage cannot traverse filesystem links."
    );
    Ok(())
}

pub(super) fn directory(path: &Path) -> Result<bool> {
    let Some(info) = metadata(path)? else {
        return Ok(false);
    };
    ensure!(info.is_dir(), "Expected a faceplate directory.");
    Ok(true)
}

pub(super) struct Budget(usize);

impl Budget {
    pub fn new() -> Self {
        Self(128 * 1024 * 1024)
    }

    fn debit(&mut self, size: usize) -> Result<()> {
        ensure!(size <= 16 * 1024 * 1024 && size <= self.0, LIMIT);
        self.0 -= size;
        Ok(())
    }

    pub fn read(&mut self, root: &Path, relative: &str) -> Result<Option<Vec<u8>>> {
        validate_path(relative)?;
        let mut path = root.to_path_buf();
        let mut parts = relative.split('/').peekable();
        while let Some(segment) = parts.next() {
            path.push(segment);
            let Some(info) = metadata(&path)? else {
                return Ok(None);
            };
            ensure!(
                if parts.peek().is_some() {
                    info.is_dir()
                } else {
                    info.is_file()
                },
                "Expected a regular faceplate file."
            );
        }
        let mut options = File::options();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32);
        }
        #[cfg(windows)]
        {
            let share = if relative == "catalog.json" {
                FILE_SHARE_READ | FILE_SHARE_DELETE
            } else {
                FILE_SHARE_READ
            };
            options
                .share_mode(share)
                .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
        }
        let mut file = options.open(path)?;
        let info = file.metadata()?;
        check_link(&info)?;
        ensure!(info.is_file(), "Expected a regular faceplate file.");
        let size = usize::try_from(info.len())?;
        self.debit(size)?;
        let mut bytes = vec![0; size];
        file.read_exact(&mut bytes)?;
        ensure!(
            file.read(&mut [0])? == 0,
            "Faceplate file changed while being read."
        );
        Ok(Some(bytes))
    }
}

pub(super) fn acquire(root: &Path) -> Result<File> {
    review::folder(root)?;
    fs::create_dir_all(root)?;
    review::folder(root)?;
    let path = root.join(".registry.lock");
    ensure!(
        metadata(&path)?.is_none_or(|m| m.is_file()),
        "Invalid faceplate lock file."
    );
    let mut options = File::options();
    options.create(true).write(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32);
    }
    #[cfg(windows)]
    options
        .share_mode(0)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    let start = Instant::now();
    loop {
        // A managed writer holds FileShare.None, so contention on Windows
        // happens at open, before we could take an advisory file lock.
        review::folder(root)?;
        let acquired = options.open(&path);
        #[cfg(not(windows))]
        let acquired = acquired.and_then(|file| {
            file.try_lock()?;
            Ok(file)
        });
        match acquired {
            Ok(file) => {
                review::folder(root)?;
                let info = file.metadata()?;
                check_link(&info)?;
                ensure!(info.is_file(), "Invalid faceplate lock file.");
                return Ok(file);
            }
            Err(error)
                if start.elapsed() < Duration::from_secs(10)
                    && (error.kind() == ErrorKind::WouldBlock
                        || cfg!(windows) && matches!(error.raw_os_error(), Some(32 | 33))) =>
            {
                std::thread::sleep(Duration::from_millis(30));
            }
            Err(error) => return Err(error.into()),
        }
    }
}

impl Registry {
    pub(super) fn commit(
        &self,
        current: &Registry,
        added: &[String],
        baseline: &[u8],
        index: &[u8],
    ) -> Result<()> {
        let entries = self.root.join("entries");
        review::folder(&self.root)?;
        let catalog = self.root.join("catalog.json");
        let stage = self.root.join(TRANSACTION);
        validate_hashes(added)?;
        directory(&entries)?;
        let mut budget = Budget::new();
        budget.debit(index.len())?;
        let mut previous = Budget::new();
        let migrating = metadata(&catalog)?.is_none();
        if migrating {
            previous.debit(baseline.len())?;
        }
        let mut new_metadata = std::collections::BTreeMap::new();
        for hash in added {
            ensure!(
                metadata(&entries.join(hash))?.is_none(),
                "A new faceplate entry would overwrite an unregistered path."
            );
            for path in self.entries[hash].files.keys() {
                ensure!(
                    validate_path(path).is_ok()
                        && (matches!(path.as_str(), "definition.json" | "decoded.xml")
                            || path.starts_with("graphics/")),
                    "Faceplate registry entry has an unsafe path."
                );
            }
            let data =
                json!({"formatVersion":1,"versionGuid":self.entries[hash].metadata["versionGuid"]});
            new_metadata.insert(hash, crate::wire::bytes(&data)?);
        }
        for (hash, entry) in &self.entries {
            if let Some(data) = new_metadata.get(hash) {
                budget.debit(data.len())?;
            } else {
                let metadata = budget
                    .read(&entries.join(hash), "entry.json")?
                    .context("Registry entry changed during publication.")?;
                if migrating {
                    previous.debit(metadata.len())?;
                    for file in entry.files.values() {
                        previous.debit(file.len())?;
                    }
                }
            }
            for file in entry.files.values() {
                budget.debit(file.len())?;
            }
        }

        review::folder(&entries)?;
        fs::create_dir_all(&entries)?;
        fs::create_dir(&stage)?;
        let mut cleanup = recovery::Cleanup::default();
        let mut journal_ready = false;
        let publish = || -> Result<()> {
            let mut write = |path: &Path, data: &[u8]| -> Result<()> {
                cleanup.create_parents(&stage, path)?;
                let mut file = File::create_new(path)?;
                cleanup.track(&stage, path);
                file.write_all(data)?;
                file.sync_all()?;
                Ok(())
            };
            for (hash, metadata) in new_metadata {
                let folder = stage.join(hash);
                write(&folder.join("entry.json"), &metadata)?;
                for (relative, file) in &self.entries[hash].files {
                    write(&folder.join(relative), file)?;
                }
            }
            write(&stage.join("catalog.json"), index)?;
            write(
                &stage.join("created.json.tmp"),
                &crate::wire::bytes(&added)?,
            )?;
            // A legacy reader without a catalog scans all entry folders. The
            // baseline makes the old snapshot explicit before the first move.
            if migrating {
                write(&stage.join("baseline.json"), baseline)?;
                fs::rename(stage.join("baseline.json"), &catalog)?;
            }
            fs::rename(stage.join("created.json.tmp"), stage.join("created.json"))?;
            journal_ready = true;
            for hash in added {
                move_directory(&stage.join(hash), &entries.join(hash))?;
            }
            fs::rename(stage.join("catalog.json"), &catalog)?;
            Ok(())
        };
        if let Err(error) = publish() {
            // Recover according to the last published catalog. A failed
            // cleanup is retried by the next writer under the same lock.
            if journal_ready {
                current.recover()?;
            } else {
                // We know exactly which files this writer created, even if a
                // partial write failed before the metadata could be parsed.
                cleanup.remove(&stage)?;
            }
            return Err(error);
        }
        let _ = fs::remove_file(stage.join("created.json"));
        let _ = fs::remove_dir(stage);
        Ok(())
    }
}
