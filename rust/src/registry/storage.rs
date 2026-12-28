use super::{Registry, unbom, validate_hashes};
use crate::vci::{move_directory, validate_path};
use anyhow::{Context, Result, ensure};
use serde_json::json;
use std::fs::{self, File, Metadata};
use std::io::{ErrorKind, Read, Write};
use std::path::Path;
use std::time::{Duration, Instant};

const TRANSACTION: &str = ".registry-transaction";
const LIMIT: &str = "Faceplate file or catalog exceeds the byte limit.";

fn metadata(path: &Path) -> Result<Option<Metadata>> {
    let info = match path.symlink_metadata() {
        Ok(info) => info,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        ensure!(
            info.file_attributes() & 0x400 == 0,
            "Faceplate storage cannot traverse reparse points."
        );
    }
    ensure!(
        !info.is_symlink(),
        "Faceplate storage cannot traverse filesystem links."
    );
    Ok(Some(info))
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
        let mut file = options.open(path)?;
        let size = usize::try_from(file.metadata()?.len())?;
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
    fs::create_dir_all(root)?;
    directory(root)?;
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
    let file = options.open(path)?;
    let start = Instant::now();
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(fs::TryLockError::WouldBlock) if start.elapsed() < Duration::from_secs(10) => {
                std::thread::sleep(Duration::from_millis(30));
            }
            Err(error) => return Err(error.into()),
        }
    }
}

fn write(path: &Path, data: &[u8]) -> Result<()> {
    let mut file = File::create_new(path)?;
    file.write_all(data)?;
    file.sync_all()?;
    Ok(())
}

impl Registry {
    pub(super) fn recover(&self) -> Result<()> {
        let stage = self.root.join(TRANSACTION);
        if !directory(&stage)? {
            return Ok(());
        }
        // A user may point at an unrelated folder. Leave it untouched if
        // the transaction directory contains anything outside our format.
        for child in fs::read_dir(&stage)? {
            let child = child?;
            let name = child.file_name();
            let name = name
                .to_str()
                .context("Unexpected registry transaction filename.")?;
            let info = metadata(&child.path())?.context("Transaction directory changed.")?;
            ensure!(
                info.is_dir() && super::valid_hash(name)
                    || info.is_file()
                        && matches!(
                            name,
                            "created.json"
                                | "created.tmp"
                                | "created.json.tmp"
                                | "catalog.json"
                                | "baseline.json"
                        ),
                "Unrecognized files in the registry transaction directory."
            );
        }
        if let Some(raw) = Budget::new().read(&stage, "created.json")? {
            let hashes = serde_json::from_slice::<Vec<String>>(unbom(&raw))?;
            validate_hashes(&hashes)?;
            for hash in hashes {
                let path = self.root.join("entries").join(&hash);
                if !self.entries.contains_key(&hash) && directory(&path)? {
                    move_directory(&path, &stage.join(hash))?;
                }
            }
        }
        fs::remove_dir_all(stage)?;
        Ok(())
    }

    pub(super) fn commit(&self, added: &[String], baseline: Option<Vec<u8>>) -> Result<()> {
        let index = serde_json::to_vec(&self.index)?;
        let entries = self.root.join("entries");
        let catalog = self.root.join("catalog.json");
        let stage = self.root.join(TRANSACTION);
        let mut budget = Budget::new();
        budget.debit(index.len())?;
        let mut new_metadata = std::collections::BTreeMap::new();
        for hash in added {
            ensure!(
                metadata(&entries.join(hash))?.is_none(),
                "An entry would overwrite an unregistered path."
            );
            let data =
                json!({"formatVersion":1,"versionGuid":self.entries[hash].metadata["versionGuid"]});
            new_metadata.insert(hash, serde_json::to_vec(&data)?);
        }
        for (hash, entry) in &self.entries {
            if let Some(data) = new_metadata.get(hash) {
                budget.debit(data.len())?;
            } else {
                budget
                    .read(&entries.join(hash), "entry.json")?
                    .context("Registry entry changed during publication.")?;
            }
            for file in entry.files.values() {
                budget.debit(file.len())?;
            }
        }

        fs::create_dir_all(&entries)?;
        fs::create_dir(&stage)?;
        let publish = || -> Result<()> {
            for (hash, metadata) in new_metadata {
                let folder = stage.join(hash);
                fs::create_dir(&folder)?;
                write(&folder.join("entry.json"), &metadata)?;
                for (relative, file) in &self.entries[hash].files {
                    let path = folder.join(relative);
                    fs::create_dir_all(path.parent().unwrap())?;
                    write(&path, file)?;
                }
            }
            write(&stage.join("catalog.json"), &index)?;
            // A legacy reader without a catalog scans all entry folders. The
            // baseline makes the old snapshot explicit before the first move.
            if let Some(previous) = baseline
                && !catalog.exists()
            {
                write(&stage.join("baseline.json"), &previous)?;
                fs::rename(stage.join("baseline.json"), &catalog)?;
            }
            write(&stage.join("created.tmp"), &serde_json::to_vec(added)?)?;
            fs::rename(stage.join("created.tmp"), stage.join("created.json"))?;
            for hash in added {
                move_directory(&stage.join(hash), &entries.join(hash))?;
            }
            fs::rename(stage.join("catalog.json"), &catalog)?;
            Ok(())
        };
        if let Err(error) = publish() {
            // Recover according to the last published catalog. A failed
            // cleanup is retried by the next writer under the same lock.
            Self::open(&self.root)?.recover()?;
            return Err(error);
        }
        let _ = fs::remove_dir_all(stage);
        Ok(())
    }
}
