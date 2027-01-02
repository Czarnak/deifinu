//! Worker cache maintenance runs under the publication gate with the root
//! pinned. Ownership is external to each version's verified file inventory.
use super::{EXE, cancelled};
use crate::startup::{self, workspaces::paths};
use anyhow::{Context, Result, ensure};
use std::fs::{self, File};
use std::io::{self, Read};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};
use std::time::SystemTime;
use windows_sys::Win32::Storage::FileSystem::{
    DELETE, FILE_DISPOSITION_INFO, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
    FILE_GENERIC_READ, FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_TRAVERSE, FileDispositionInfo,
    SetFileInformationByHandle,
};

#[cfg(test)]
mod tests;

pub(super) const STAGE_MARKER: &[u8] = b"deifinu-worker-stage-v1";
const RETAINED: usize = 3;

pub(super) fn active(dir: &Path) -> bool {
    // An unreadable worker may outlive the host that started it.
    startup::running_image(&dir.join(EXE)).unwrap_or(true)
}

fn lower_hex(name: &str, len: usize) -> bool {
    name.len() == len && name.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub(super) fn recover(root: &Path) {
    let _ = sweep(root, active, cancelled);
}

fn sweep(root: &Path, busy: impl Fn(&Path) -> bool, stop: impl Fn() -> bool) -> Result<()> {
    for entry in fs::read_dir(root)? {
        if stop() {
            break;
        }
        let _ = clean_stage(&entry?.path(), &busy);
    }
    Ok(())
}

// The stage guard must be able to clean up on cancellation too.
pub(super) fn recover_stage(marker: &Path) {
    let _ = clean_stage(marker, active);
}

fn clean_stage(marker: &Path, busy: impl Fn(&Path) -> bool) -> Result<()> {
    let Some(id) = marker
        .file_name()
        .and_then(|n| n.to_str())
        .and_then(|name| name.strip_prefix(".stage-"))
        .and_then(|name| name.strip_suffix(".owned"))
        .filter(|id| lower_hex(id, 32))
    else {
        return Ok(());
    };
    let mut owner = paths::open_file(
        marker,
        File::options()
            .access_mode(FILE_GENERIC_READ | DELETE)
            .share_mode(FILE_SHARE_READ),
    )?;
    let mut bytes = [0; STAGE_MARKER.len()];
    if owner.metadata()?.len() != bytes.len() as u64 {
        return Ok(());
    }
    owner.read_exact(&mut bytes)?;
    if bytes != STAGE_MARKER {
        return Ok(());
    }

    let stage = marker.with_file_name(format!(".stage-{id}"));
    match stage.symlink_metadata() {
        Ok(_) if busy(&stage) => return Ok(()),
        Ok(_) => delete_regular_tree(&stage)?,
        Err(e) if e.kind() == io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    delete(owner)
}

fn cache_key<'a>(root: &Path, folder: &'a Path) -> Result<&'a str> {
    folder
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|name| lower_hex(name, 64) && folder.parent() == Some(root))
        .context("Invalid worker cache folder.")
}

fn marker(root: &Path, prefix: &str, name: &str) -> io::Result<File> {
    paths::open_file(
        &root.join(format!("{prefix}{name}")),
        File::options()
            .write(true)
            .create(true)
            .truncate(false)
            .share_mode(FILE_SHARE_READ),
    )
}

pub(super) fn pin_owner(root: &Path, folder: &Path, create: bool) -> Result<File> {
    let name = cache_key(root, folder)?;
    Ok(paths::open_file(
        &root.join(format!(".owned-{name}")),
        File::options()
            .write(true)
            .create(create)
            .truncate(false)
            .share_mode(FILE_SHARE_READ),
    )?)
}

fn mark_owned(root: &Path, folder: &Path) -> Result<()> {
    pin_owner(root, folder, true)?;
    Ok(())
}

pub(super) fn record_use(root: &Path, folder: &Path) {
    // A maintenance failure cannot turn a successful launch into a failure.
    let _ = record(root, folder, active, cancelled);
}

fn record(
    root: &Path,
    folder: &Path,
    busy: impl Fn(&Path) -> bool,
    stop: impl Fn() -> bool,
) -> Result<()> {
    mark_owned(root, folder)?;
    marker(root, ".used-", cache_key(root, folder)?)?.set_modified(SystemTime::now())?;

    let mut versions = Vec::new();
    for entry in fs::read_dir(root)? {
        if stop() {
            return Ok(());
        }
        let entry = entry?;
        let dir = entry.path();
        let Ok(name) = cache_key(root, &dir) else {
            continue;
        };
        let metadata = entry.metadata()?;
        if metadata.is_dir()
            && paths::plain(&metadata)
            && let Ok(version) = Version::read(root, name)
        {
            versions.push(version);
        }
    }

    // A published copy whose launch failed has no use marker. It does
    // not consume one of the slots reserved for successfully used copies.
    let keep = versions
        .iter()
        .filter(|v| v.last_use.is_some())
        .count()
        .min(RETAINED);
    versions.sort_unstable_by(|a, b| b.last_use.cmp(&a.last_use).then_with(|| a.dir.cmp(&b.dir)));
    for version in versions.into_iter().skip(keep) {
        if stop() {
            break;
        }
        if version.dir != folder && !busy(&version.dir) {
            let _ = version.remove();
        }
    }
    Ok(())
}

struct Version {
    dir: PathBuf,
    owner: File,
    usage: Option<File>,
    last_use: Option<SystemTime>,
}

impl Version {
    fn read(root: &Path, name: &str) -> Result<Self> {
        // Keep the exact ownership and usage markers pinned through pruning.
        let owner = removable(&root.join(format!(".owned-{name}")))?;
        let usage = match removable(&root.join(format!(".used-{name}"))) {
            Ok(file) => Some(file),
            Err(e) if e.kind() == io::ErrorKind::NotFound => None,
            Err(e) => return Err(e.into()),
        };
        let last_use = usage
            .as_ref()
            .map(|file| file.metadata()?.modified())
            .transpose()?;
        Ok(Self {
            dir: root.join(name),
            owner,
            usage,
            last_use,
        })
    }

    fn remove(self) -> Result<()> {
        delete_regular_tree(&self.dir)?;
        if let Some(usage) = self.usage {
            delete(usage)?;
        }
        delete(self.owner)
    }
}

fn removable(path: &Path) -> io::Result<File> {
    let file = paths::open_file(
        path,
        File::options()
            .access_mode(FILE_READ_ATTRIBUTES | DELETE)
            .share_mode(FILE_SHARE_READ),
    )?;
    if file.metadata()?.permissions().readonly() {
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    Ok(file)
}

pub(super) fn delete_regular_file(path: &Path) -> Result<()> {
    delete(removable(path)?)
}

pub(super) fn delete_regular_tree(dir: &Path) -> Result<()> {
    let mut handles = Vec::new();
    inspect(dir, 0, &mut handles)?;
    for handle in handles {
        delete(handle)?;
    }
    Ok(())
}

// Validate the entire tree before any deletion. Holding the handles without
// sharing deletion prevents a rename or link swap between check and removal.
// Children precede their parent so the directory is empty when it is marked.
fn inspect(dir: &Path, depth: usize, handles: &mut Vec<File>) -> Result<()> {
    ensure!(depth <= 128, "Worker cache directory nesting is too deep.");
    let handle = File::options()
        .access_mode(FILE_READ_ATTRIBUTES | FILE_TRAVERSE | DELETE)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(dir)?;
    let metadata = handle.metadata()?;
    ensure!(
        metadata.is_dir() && paths::plain(&metadata),
        "Expected a plain worker cache directory."
    );
    for entry in fs::read_dir(dir)? {
        ensure!(
            handles.len() < 16_384,
            "Too many entries in the worker cache directory."
        );
        let entry = entry?;
        let name = entry.file_name();
        deifinu::vci::validate_path(name.to_str().context("Invalid worker cache filename.")?)?;
        if entry.file_type()?.is_dir() {
            inspect(&entry.path(), depth + 1, handles)?;
        } else {
            handles.push(removable(&entry.path())?);
        }
    }
    handles.push(handle);
    Ok(())
}

fn delete(file: File) -> Result<()> {
    let info = FILE_DISPOSITION_INFO { DeleteFile: true };
    // SAFETY: the exclusively delete-capable handle remains owned until
    // the synchronous call completes. The buffer has the specified layout.
    let ok = unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileDispositionInfo,
            (&raw const info).cast(),
            size_of::<FILE_DISPOSITION_INFO>() as u32,
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error().into());
    }
    Ok(())
}
