use super::{check, directory, paths, require_empty, sibling};
use anyhow::{Result, bail, ensure};
use deifinu::vci::validate_path;
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{self, Read, Write};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};
use windows_sys::Win32::Storage::FileSystem::{
    BY_HANDLE_FILE_INFORMATION, DELETE, FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_SHARE_READ,
    GetFileInformationByHandle,
};

const CHUNK: usize = 64 * 1024;
const CHANGED: &str = "The staged live export changed during publication.";

pub(super) struct Stage<'a> {
    pub(super) path: PathBuf,
    root: File,
    // Path order pins each directory before its descendants. Reverse order
    // releases and removes children before deleting an empty directory.
    owned: BTreeMap<PathBuf, Entry<'a>>,
    cleanup_on_drop: bool,
}

struct Entry<'a> {
    handle: Option<File>,
    id: (u32, u32, u32),
    bytes: Option<&'a [u8]>,
}

fn identity(file: &File) -> io::Result<(u32, u32, u32)> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the borrowed handle outlives the call and info is writable.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((
        info.dwVolumeSerialNumber,
        info.nFileIndexHigh,
        info.nFileIndexLow,
    ))
}

impl<'a> Stage<'a> {
    pub(super) fn create(parent: &Path) -> Result<Self> {
        let path = sibling(parent);
        fs::create_dir(&path)?;
        let root = directory(&path)?;
        let stage = Self {
            path,
            root,
            owned: BTreeMap::new(),
            cleanup_on_drop: true,
        };
        require_empty(&stage.path)?;
        Ok(stage)
    }

    fn record(&mut self, relative: PathBuf, file: File, bytes: Option<&'a [u8]>) -> Result<()> {
        let id = identity(&file)?;
        self.owned.insert(
            relative,
            Entry {
                handle: Some(file),
                id,
                bytes,
            },
        );
        Ok(())
    }

    pub(super) fn write(
        &mut self,
        files: &'a BTreeMap<String, Vec<u8>>,
        cancelled: &impl Fn() -> bool,
    ) -> Result<()> {
        for (name, bytes) in files {
            check(cancelled)?;
            validate_path(name)?;
            let relative = name.split('/').collect::<PathBuf>();
            let parent = relative.parent().unwrap();
            let mut dir = PathBuf::new();
            for component in parent {
                dir.push(component);
                if self.owned.contains_key(&dir) {
                    continue;
                }
                let folder = self.path.join(&dir);
                fs::create_dir(&folder)?;
                self.record(dir.clone(), directory(&folder)?, None)?;
            }
            let file = paths::open_file(
                &self.path.join(&relative),
                File::options()
                    .write(true)
                    .access_mode(FILE_GENERIC_READ | FILE_GENERIC_WRITE | DELETE)
                    .share_mode(FILE_SHARE_READ)
                    .create_new(true),
            )?;
            self.record(relative.clone(), file, Some(bytes))?;
            let mut file = self.owned[&relative].handle.as_ref().unwrap();
            for chunk in bytes.chunks(CHUNK) {
                check(cancelled)?;
                file.write_all(chunk)?;
            }
        }
        Ok(())
    }

    pub(super) fn check_inventory(&self) -> Result<()> {
        let mut count = 0;
        let folders = self
            .owned
            .iter()
            .filter_map(|(name, entry)| entry.bytes.is_none().then_some(name.as_path()));
        for dir in std::iter::once(Path::new("")).chain(folders) {
            for item in fs::read_dir(self.path.join(dir))? {
                ensure!(
                    self.owned.contains_key(&dir.join(item?.file_name())),
                    CHANGED
                );
                count += 1;
            }
        }
        ensure!(count == self.owned.len(), CHANGED);
        Ok(())
    }

    // Windows directory renames can fail with open children. Keep exclusive
    // ownership of the root, and validate both identity and contents across
    // the brief interval where descendant handles must be released.
    fn move_to(&mut self, path: &Path) -> Result<()> {
        // Even a failed rename opens a window for in-place writes. From here
        // on, deletion requires a fully verified tree back in private staging.
        self.cleanup_on_drop = false;
        for entry in self.owned.values_mut() {
            entry.handle = None;
        }
        paths::rename_new(&self.root, path)?;
        self.path = path.to_owned();
        Ok(())
    }

    fn reopen(&mut self) -> Result<()> {
        for (relative, entry) in &mut self.owned {
            let path = self.path.join(relative);
            let handle = if entry.bytes.is_none() {
                directory(&path)?
            } else {
                paths::open_file(
                    &path,
                    File::options()
                        .access_mode(FILE_GENERIC_READ | DELETE)
                        .share_mode(FILE_SHARE_READ),
                )?
            };
            ensure!(identity(&handle)? == entry.id, CHANGED);
            entry.handle = Some(handle);
        }
        Ok(())
    }

    fn verify(&mut self, cancelled: &impl Fn() -> bool) -> Result<()> {
        check(cancelled)?;
        self.reopen()?;
        let mut buf = [0; CHUNK];
        for entry in self.owned.values() {
            let Some(bytes) = entry.bytes else { continue };
            let mut file = entry.handle.as_ref().unwrap();
            ensure!(file.metadata()?.len() == bytes.len() as u64, CHANGED);
            for chunk in bytes.chunks(CHUNK) {
                check(cancelled)?;
                file.read_exact(&mut buf[..chunk.len()])?;
                ensure!(&buf[..chunk.len()] == chunk, CHANGED);
            }
        }
        self.check_inventory()?;
        check(cancelled)
    }

    pub(super) fn install(
        &mut self,
        output: &Path,
        cancelled: &impl Fn() -> bool,
        finish: impl FnOnce() -> Result<()>,
    ) -> Result<()> {
        check(cancelled)?;
        let staging = self.path.clone();
        let result = self
            .move_to(output)
            .and_then(|_| self.verify(cancelled))
            .and_then(|_| finish());
        let Err(error) = result else { return Ok(()) };

        if self.path != staging
            && let Err(rollback) = self.move_to(&staging)
        {
            bail!(
                "{error} The live export remains at '{}' because rollback failed: {rollback}",
                self.path.display()
            );
        }
        // Keep the entire export together if any file has changed or cannot
        // be checked. Never use a matching file ID as proof of unchanged bytes.
        if self.verify(&|| false).is_err() {
            bail!(
                "{error} The unverified live export remains at '{}'.",
                self.path.display()
            );
        }
        self.cleanup_on_drop = true;
        Err(error)
    }
}

impl Drop for Stage<'_> {
    fn drop(&mut self) {
        if !self.cleanup_on_drop {
            return;
        }
        // Never walk or recursively remove a tree supplied by another writer.
        for entry in self.owned.values_mut().rev() {
            if let Some(file) = entry.handle.take() {
                let _ = paths::delete_on_close(&file, true);
            }
        }
        let _ = paths::delete_on_close(&self.root, true);
    }
}
