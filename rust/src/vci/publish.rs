use super::{Bundle, MAX_FILES, MIB};
#[cfg(windows)]
use crate::windows;
use anyhow::{Context, Result, ensure};
use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File};
use std::io::{Cursor, ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use tempfile::Builder;
use zip::{ZipWriter, write::SimpleFileOptions};

#[cfg(test)]
mod tests;

/// Portable, unambiguous relative names on Windows as well as POSIX filesystems.
pub fn validate_path(path: &str) -> Result<()> {
    for segment in path.split('/') {
        let base = segment
            .split('.')
            .next()
            .unwrap()
            .trim_end()
            .to_ascii_uppercase();
        let reserved = matches!(
            base.as_str(),
            "CON" | "NUL" | "AUX" | "PRN" | "CONIN$" | "CONOUT$"
        ) || matches!(
            base.strip_prefix("COM")
                .or_else(|| base.strip_prefix("LPT")),
            Some("1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
        );
        ensure!(
            !segment.is_empty()
                && !segment.ends_with(['.', ' '])
                && !reserved
                && !segment.contains(['\\', ':', '<', '>', '"', '|', '?', '*'])
                && !segment.chars().any(|c| c < ' '),
            "A file name cannot be represented in the portable bundle: {path}"
        );
    }
    Ok(())
}

/// Keep the resolved destination stable from before workspace ingestion
/// through publication, even when a caller uses a directory junction.
pub struct BundleDestination {
    output: PathBuf,
    resolved: PathBuf,
    pub(super) zip: bool,
}

impl BundleDestination {
    pub fn pin(destination: &Path, zip: bool) -> Result<Self> {
        let output = std::path::absolute(destination)?;
        let resolved = resolve_destination(&output)?;
        Ok(Self {
            output,
            resolved,
            zip,
        })
    }

    pub fn resolved(&self) -> &Path {
        &self.resolved
    }

    pub(super) fn check(
        &self,
        workspace: &Path,
        live_project: Option<&Path>,
        compiled: Option<&crate::rdf::Stamp>,
    ) -> Result<()> {
        if self.zip {
            ensure!(
                self.output
                    .as_os_str()
                    .to_string_lossy()
                    .to_ascii_lowercase()
                    .ends_with(".deifinu"),
                "Choose a .deifinu file for the ZIP destination. (Parameter 'outputArchive')"
            );
        }
        ensure!(
            !self
                .resolved
                .ancestors()
                .any(|path| same_path(path, workspace)),
            "Choose a bundle destination outside the VCI workspace."
        );
        if let Some(project) = live_project {
            ensure!(
                !self
                    .resolved
                    .ancestors()
                    .any(|path| same_path(path, project)),
                "Choose a bundle destination outside the live TIA Portal project."
            );
        }
        if let Some(stamp) = compiled {
            stamp.check_destination(&self.resolved)?;
        }
        self.unchanged()
    }

    fn unchanged(&self) -> Result<()> {
        ensure!(
            same_path(&resolve_destination(&self.output)?, &self.resolved),
            "The bundle destination changed during publication."
        );
        ensure!(
            !present(&self.output)?,
            "The bundle destination already exists. Choose a new folder."
        );
        Ok(())
    }
}

impl Bundle {
    /// Stage beside the destination, never replacing an existing file or folder.
    pub fn publish(&self, destination: &Path, zip: bool) -> Result<PathBuf> {
        self.publish_to(&BundleDestination::pin(destination, zip)?)
    }

    pub fn publish_to(&self, destination: &BundleDestination) -> Result<PathBuf> {
        self.publish_checked(destination, || Ok(()))
    }

    pub fn publish_checked(
        &self,
        destination: &BundleDestination,
        check: impl Fn() -> Result<()>,
    ) -> Result<PathBuf> {
        check()?;
        destination.check(
            &self.workspace,
            self.live_project.as_deref(),
            self.compiled.as_ref(),
        )?;
        if let Some(stamp) = &self.compiled {
            stamp.verify(std::time::Instant::now(), true)?;
        }
        let parent = destination
            .resolved
            .parent()
            .context("Choose a bundle destination outside the VCI workspace.")?;
        self.check_entries()?;
        if destination.zip {
            self.check_archive_limits()?;
        }
        destination.unchanged()?;
        #[cfg(windows)]
        let _parents = windows::pin_directory(parent, true)?;
        #[cfg(not(windows))]
        fs::create_dir_all(parent)?;
        destination.unchanged()?;
        let verify = || {
            check()?;
            self.recheck_pair()?;
            destination.unchanged()
        };
        if destination.zip {
            // The archive on disk is not the authority for its own contents.
            let mut writer = ZipWriter::new(Cursor::new(Vec::new()));
            for (name, data) in &self.files {
                check()?;
                writer.start_file(name, SimpleFileOptions::default())?;
                writer.write_all(data)?;
            }
            let bytes = writer.finish()?.into_inner();
            ensure!(
                bytes.len() <= 128 * MIB,
                "The .deifinu archive file exceeds 128 MiB."
            );
            publish_zip(parent, &destination.resolved, &bytes, verify, &check)?;
        } else {
            let mut stage = Folder::new(parent)?;
            stage.write(&self.files, &check)?;
            let prepare = || {
                verify()?;
                stage.verify_at(&stage.root, false)?;
                check()
            };
            #[cfg(windows)]
            stage.install(&destination.resolved, prepare)?;
            #[cfg(not(windows))]
            move_directory_checked(&stage.root, &destination.resolved, prepare)?;
            stage.published = true;
        }
        Ok(destination.output.clone())
    }

    fn recheck_pair(&self) -> Result<()> {
        if let Some(stamp) = &self.compiled {
            // Staging a large archive can take time. Recheck both inputs
            // immediately before publication, while the result is private.
            // The live VCI source is the immutable worker snapshot. Its
            // protected root is a TIA project, never a VCI input folder.
            if !stamp.is_live() {
                self.check_workspace(&super::Workspace::read(&self.workspace)?)?;
            }
            stamp.verify(std::time::Instant::now(), true)?;
        }
        Ok(())
    }

    pub(crate) fn check_entries(&self) -> Result<()> {
        let mut names = HashSet::new();
        for path in self.files.keys() {
            validate_path(path)?;
            ensure!(
                names.insert(crate::ordinal_path_key(path)),
                "Multiple files share the same archive path: {path}"
            );
        }
        for name in &names {
            for (separator, _) in name.match_indices('/') {
                ensure!(
                    !names.contains(&name[..separator]),
                    "A bundle entry is used as both a file and directory: {name}"
                );
            }
        }
        Ok(())
    }

    fn check_archive_limits(&self) -> Result<()> {
        ensure!(
            self.files.len() <= MAX_FILES,
            "The .deifinu archive cannot contain more than 8,192 entries."
        );
        let mut total = 0;
        let mut directory_bytes = 0;
        for (path, data) in &self.files {
            // These archives have no extra fields or entry comments. Account
            // for the fixed ZIP directory header and UTF-8 name per entry.
            directory_bytes += 46 + path.len();
            ensure!(
                directory_bytes <= 16 * MIB && path.len() <= u16::MAX as usize,
                "The .deifinu archive directory exceeds viewer limits."
            );
            ensure!(
                data.len() <= 32 * MIB,
                "A .deifinu archive entry exceeds 32 MiB: {path}"
            );
            total += data.len();
            ensure!(
                total <= 128 * MIB,
                "The .deifinu archive contents exceed 128 MiB."
            );
        }
        Ok(())
    }
}

const CHANGED: &str = "The staged bundle changed during publication.";
type Identity = (u64, u64);

fn identity(file: &File) -> Result<Identity> {
    #[cfg(windows)]
    {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::Storage::FileSystem::{
            BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
        };
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // SAFETY: file owns the handle throughout the call and info is writable.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        Ok((
            info.dwVolumeSerialNumber.into(),
            (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
        ))
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let metadata = file.metadata()?;
        Ok((metadata.dev(), metadata.ino()))
    }
}

fn directory(path: &Path) -> Result<File> {
    #[cfg(windows)]
    let file = windows::pin_child(path)?;
    #[cfg(unix)]
    let file = {
        use rustix::fs::OFlags;
        use std::os::unix::fs::OpenOptionsExt;
        File::options()
            .read(true)
            .custom_flags((OFlags::NOFOLLOW | OFlags::DIRECTORY).bits() as i32)
            .open(path)?
    };
    Ok(file)
}

fn verify_file(path: &Path, id: Identity, bytes: &[u8], exclusive: bool) -> Result<File> {
    #[cfg(windows)]
    let mut file = {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{DELETE, FILE_GENERIC_READ, FILE_SHARE_READ};
        let mut options = File::options();
        options.read(true);
        if exclusive {
            options
                .access_mode(FILE_GENERIC_READ | DELETE)
                .share_mode(FILE_SHARE_READ);
        }
        windows::open_file(path, &mut options)?
    };
    #[cfg(unix)]
    let mut file = {
        let _ = exclusive;
        use rustix::fs::OFlags;
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        let file = File::options()
            .read(true)
            .custom_flags((OFlags::NOFOLLOW | OFlags::NONBLOCK).bits() as i32)
            .open(path)?;
        let metadata = file.metadata()?;
        ensure!(metadata.is_file() && metadata.nlink() == 1, CHANGED);
        file
    };
    ensure!(
        identity(&file)? == id && file.metadata()?.len() == bytes.len() as u64,
        CHANGED
    );
    let mut buffer = [0; 64 * 1024];
    for chunk in bytes.chunks(buffer.len()) {
        file.read_exact(&mut buffer[..chunk.len()])?;
        ensure!(&buffer[..chunk.len()] == chunk, CHANGED);
    }
    ensure!(file.read(&mut buffer[..1])? == 0, CHANGED);
    Ok(file)
}

struct Folder<'a> {
    root: PathBuf,
    entries: BTreeMap<PathBuf, (Identity, Option<&'a [u8]>)>,
    published: bool,
}

impl<'a> Folder<'a> {
    fn new(parent: &Path) -> Result<Self> {
        // A recursive TempDir drop could remove files added by another process.
        let root = Builder::new()
            .prefix(".deifinu-")
            .tempdir_in(parent)?
            .keep();
        let id = identity(&directory(&root)?)?;
        Ok(Self {
            entries: BTreeMap::from([(root.clone(), (id, None))]),
            root,
            published: false,
        })
    }

    fn write(
        &mut self,
        files: &'a BTreeMap<String, Vec<u8>>,
        check: &impl Fn() -> Result<()>,
    ) -> Result<()> {
        let mut pins = self.pin_directories()?;
        for (name, data) in files {
            check()?;
            for (separator, _) in name.match_indices('/') {
                let folder = self.root.join(&name[..separator]);
                if let std::collections::btree_map::Entry::Vacant(entry) =
                    self.entries.entry(folder)
                {
                    fs::create_dir(entry.key())?;
                    let pin = directory(entry.key())?;
                    entry.insert((identity(&pin)?, None));
                    pins.push(pin);
                }
            }
            let path = self.root.join(name);
            let mut file = File::create_new(&path)?;
            self.entries.insert(path, (identity(&file)?, Some(data)));
            file.write_all(data)?;
        }
        Ok(())
    }

    // Path order checks parents before children, so a replaced directory is
    // never traversed, even when deciding what to clean up after a failed move.
    fn pin_directories(&self) -> Result<Vec<File>> {
        let mut pins = Vec::new();
        for (path, (id, data)) in &self.entries {
            if data.is_none() {
                let file = directory(path)?;
                ensure!(identity(&file)? == *id, CHANGED);
                pins.push(file);
            }
        }
        Ok(pins)
    }

    fn verify_at(&self, root: &Path, root_pinned: bool) -> Result<()> {
        let mut pins = Vec::new();
        for (path, (id, data)) in &self.entries {
            let relative = path.strip_prefix(&self.root)?;
            let current = if path == &self.root {
                root.to_owned()
            } else {
                root.join(relative)
            };
            if let Some(bytes) = data {
                pins.push(verify_file(&current, *id, bytes, true)?);
            } else {
                if path != &self.root || !root_pinned {
                    let pin = directory(&current)?;
                    ensure!(identity(&pin)? == *id, CHANGED);
                    pins.push(pin);
                }
                for child in fs::read_dir(&current)? {
                    ensure!(
                        self.entries.contains_key(&path.join(child?.file_name())),
                        CHANGED
                    );
                }
            }
        }
        Ok(())
    }

    #[cfg(windows)]
    fn install(&self, output: &Path, prepare: impl Fn() -> Result<()>) -> Result<()> {
        // Windows requires closing child handles for the move. Keep ownership
        // of the root and check every child again with writes denied afterwards.
        let mut moved = None;
        retry_move(output, || {
            prepare()?;
            let handle = windows::movable_directory(&self.root)?;
            ensure!(identity(&handle)? == self.entries[&self.root].0, CHANGED);
            windows::rename_new(&handle, output)?;
            moved = Some(handle);
            Ok(())
        })?;
        let handle = moved.context("No bundle directory was moved.")?;
        if let Err(error) = self.verify_at(output, true) {
            windows::rename_new(&handle, &self.root).with_context(|| {
                format!(
                    "{error} The unverified bundle remains at '{}'.",
                    output.display()
                )
            })?;
            return Err(error);
        }
        Ok(())
    }
}

impl Drop for Folder<'_> {
    fn drop(&mut self) {
        if self.published {
            return;
        }
        let Ok(mut pins) = self.pin_directories() else {
            return;
        };
        for (path, (id, data)) in self.entries.iter().rev() {
            if let Some(bytes) = data {
                if let Ok(verified) = verify_file(path, *id, bytes, true) {
                    #[cfg(windows)]
                    let _ = windows::delete_on_close(&verified, true);
                    #[cfg(not(windows))]
                    if identity(&verified).ok() == Some(*id) {
                        let _ = fs::remove_file(path);
                    }
                }
            } else {
                pins.pop();
                let _ = fs::remove_dir(path);
            }
        }
    }
}

fn publish_zip(
    parent: &Path,
    output: &Path,
    bytes: &[u8],
    verify: impl Fn() -> Result<()>,
    check: &impl Fn() -> Result<()>,
) -> Result<()> {
    let mut builder = Builder::new();
    builder.prefix(".deifinu-").disable_cleanup(true);
    #[cfg(windows)]
    let mut stage = builder.make_in(parent, |path| {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::{
            DELETE, FILE_GENERIC_READ, FILE_GENERIC_WRITE, FILE_SHARE_READ,
        };
        windows::open_file(
            path,
            File::options()
                .write(true)
                .create_new(true)
                .access_mode(FILE_GENERIC_READ | FILE_GENERIC_WRITE | DELETE)
                .share_mode(FILE_SHARE_READ),
        )
    })?;
    #[cfg(not(windows))]
    let mut stage = builder.tempfile_in(parent)?;
    let id = identity(stage.as_file())?;
    let prepared = (|| {
        stage.write_all(bytes)?;
        verify()?;
        verify_file(stage.path(), id, bytes, false)?;
        check()
    })();
    #[cfg(windows)]
    {
        // The original handle denies writes and substitution through rename.
        let result = prepared.and_then(|()| Ok(windows::rename_new(stage.as_file(), output)?));
        if result.is_err() {
            let _ = windows::delete_on_close(stage.as_file(), true);
        }
        result
    }
    #[cfg(not(windows))]
    {
        if prepared.is_ok() || verify_file(stage.path(), id, bytes, false).is_ok() {
            stage.disable_cleanup(false);
        }
        prepared?;
        stage.persist_noclobber(output)?;
        Ok(())
    }
}

pub(super) fn resolve_destination(output: &Path) -> Result<PathBuf> {
    let mut existing = output
        .parent()
        .context("Choose a bundle destination outside the VCI workspace.")?;
    while !present(existing)? {
        existing = existing.parent().context("No existing parent directory.")?;
    }
    let suffix = output.strip_prefix(existing)?;
    ensure!(
        suffix
            .components()
            .all(|c| matches!(c, std::path::Component::Normal(_))),
        "Choose an unambiguous destination path."
    );
    Ok(existing.canonicalize()?.join(suffix))
}

fn present(path: &Path) -> Result<bool> {
    match path.symlink_metadata() {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

fn same_path(left: &Path, right: &Path) -> bool {
    #[cfg(windows)]
    {
        left.to_string_lossy().to_lowercase() == right.to_string_lossy().to_lowercase()
    }
    #[cfg(not(windows))]
    {
        left == right
    }
}

pub(crate) fn move_directory(stage: &Path, output: &Path) -> Result<()> {
    move_directory_checked(stage, output, || Ok(()))
}

#[cfg(any(target_os = "linux", target_os = "android", target_vendor = "apple"))]
pub(crate) fn move_directory_checked(
    stage: &Path,
    output: &Path,
    mut verify: impl FnMut() -> Result<()>,
) -> Result<()> {
    use rustix::fs::{CWD, RenameFlags, renameat_with};
    verify()?;
    renameat_with(CWD, stage, CWD, output, RenameFlags::NOREPLACE)?;
    Ok(())
}

#[cfg(not(any(target_os = "linux", target_os = "android", target_vendor = "apple")))]
pub(crate) fn move_directory_checked(
    stage: &Path,
    output: &Path,
    mut verify: impl FnMut() -> Result<()>,
) -> Result<()> {
    retry_move(output, || {
        verify()?;
        Ok(fs::rename(stage, output)?)
    })
}

#[cfg(not(any(target_os = "linux", target_os = "android", target_vendor = "apple")))]
fn retry_move(output: &Path, mut attempt: impl FnMut() -> Result<()>) -> Result<()> {
    // Windows refuses replacement of an existing directory. An open child
    // (e.g. antivirus scanning a staged source) can briefly prevent a move.
    let mut delay = 25;
    loop {
        ensure!(!present(output)?, "The bundle destination already exists.");
        // A retry can follow a change to the input or the staging directory.
        // Check the same snapshot immediately before every publication attempt.
        match attempt() {
            Err(error)
                if cfg!(windows)
                    && delay <= 200
                    && matches!(
                        error
                            .downcast_ref::<std::io::Error>()
                            .and_then(std::io::Error::raw_os_error),
                        Some(5 | 32 | 33)
                    ) =>
            {
                std::thread::sleep(std::time::Duration::from_millis(delay));
                delay *= 2;
            }
            result => return result,
        }
    }
}
