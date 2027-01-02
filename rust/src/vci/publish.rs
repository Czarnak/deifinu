use super::{Bundle, MAX_FILES, MIB};
use anyhow::{Context, Result, ensure};
use std::collections::HashSet;
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use tempfile::{Builder, NamedTempFile};
use zip::{ZipWriter, write::SimpleFileOptions};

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
        destination.check(&self.workspace, self.compiled.as_ref())?;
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
        fs::create_dir_all(parent)?;
        destination.unchanged()?;
        if destination.zip {
            let mut stage = NamedTempFile::new_in(parent)?;
            let mut writer = ZipWriter::new(stage.as_file_mut());
            for (name, data) in &self.files {
                writer.start_file(name, SimpleFileOptions::default())?;
                writer.write_all(data)?;
            }
            ensure!(
                writer.finish()?.metadata()?.len() <= (128 * MIB) as u64,
                "The .deifinu archive file exceeds 128 MiB."
            );
            self.recheck_pair()?;
            destination.unchanged()?;
            stage.persist_noclobber(&destination.resolved)?;
        } else {
            let stage = Builder::new().prefix(".deifinu-").tempdir_in(parent)?;
            for (name, data) in &self.files {
                let path = stage.path().join(name);
                fs::create_dir_all(path.parent().unwrap())?;
                fs::File::create_new(path)?.write_all(data)?;
            }
            self.recheck_pair()?;
            destination.unchanged()?;
            super::move_directory(stage.path(), &destination.resolved)?;
            let _ = stage.keep();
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

fn resolve_destination(output: &Path) -> Result<PathBuf> {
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
    // Windows refuses replacement of an existing directory. An open child
    // (e.g. antivirus scanning a staged source) can briefly prevent a move.
    let mut delay = 25;
    loop {
        ensure!(!present(output)?, "The bundle destination already exists.");
        // A retry can follow a change to the input or the staging directory.
        // Check the same snapshot immediately before every publication attempt.
        verify()?;
        match fs::rename(stage, output) {
            Err(error)
                if cfg!(windows)
                    && delay <= 200
                    && matches!(error.raw_os_error(), Some(5 | 32 | 33)) =>
            {
                std::thread::sleep(std::time::Duration::from_millis(delay));
                delay *= 2;
            }
            result => return Ok(result?),
        }
    }
}
