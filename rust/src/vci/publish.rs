use super::{Bundle, MAX_FILES, MIB};
use anyhow::{Context, Result, ensure};
use std::collections::HashSet;
use std::fs;
use std::io::Write;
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

impl Bundle {
    /// Stage beside the destination, never replacing an existing file or folder.
    pub fn publish(&self, destination: &Path, zip: bool) -> Result<PathBuf> {
        if let Some(stamp) = &self.compiled {
            stamp.verify(std::time::Instant::now(), true)?;
        }
        if zip {
            ensure!(
                destination
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("deifinu")),
                "Choose a .deifinu file for the ZIP destination."
            );
        }
        let output = std::path::absolute(destination)?;
        let parent = output
            .parent()
            .context("Choose a destination outside the workspace.")?;
        let existing = parent
            .ancestors()
            .find(|p| p.exists())
            .context("No existing parent directory.")?;
        // Check before creating even the missing parent folders.
        self.check_parent(existing)?;
        ensure!(
            parent
                .strip_prefix(existing)?
                .components()
                .all(|c| matches!(c, std::path::Component::Normal(_))),
            "Choose an unambiguous destination path."
        );
        ensure!(
            output.symlink_metadata().is_err(),
            "The bundle destination already exists. Choose a new path."
        );
        self.check_entries()?;
        fs::create_dir_all(parent)?;
        self.check_parent(parent)?;
        if zip {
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
            stage.persist_noclobber(&output)?;
        } else {
            let stage = Builder::new().prefix(".deifinu-").tempdir_in(parent)?;
            for (name, data) in &self.files {
                let path = stage.path().join(name);
                fs::create_dir_all(path.parent().unwrap())?;
                fs::File::create_new(path)?.write_all(data)?;
            }
            self.recheck_pair()?;
            super::move_directory(stage.path(), &output)?;
            let _ = stage.keep();
        }
        Ok(output)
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

    fn check_parent(&self, parent: &Path) -> Result<()> {
        let resolved = parent.canonicalize()?;
        if let Some(stamp) = &self.compiled {
            stamp.check_destination(&resolved)?;
        }
        ensure!(
            !resolved.starts_with(&self.workspace),
            "Choose a bundle destination outside the VCI workspace."
        );
        Ok(())
    }

    pub(crate) fn check_entries(&self) -> Result<()> {
        ensure!(
            self.files.len() <= MAX_FILES,
            "The .deifinu archive cannot contain more than 8,192 entries."
        );
        let mut names = HashSet::new();
        let mut total = 0;
        let mut directory_bytes = 0;
        for (path, data) in &self.files {
            validate_path(path)?;
            // These archives have no extra fields or entry comments. Account
            // for the fixed ZIP directory header and UTF-8 name per entry.
            directory_bytes += 46 + path.len();
            ensure!(
                directory_bytes <= 16 * MIB && path.len() <= u16::MAX as usize,
                "The .deifinu archive directory exceeds viewer limits."
            );
            ensure!(
                names.insert(path.to_lowercase()),
                "Multiple files share the same archive path: {path}"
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
}

#[cfg(any(target_os = "linux", target_os = "android", target_vendor = "apple"))]
pub(crate) fn move_directory(stage: &Path, output: &Path) -> Result<()> {
    use rustix::fs::{CWD, RenameFlags, renameat_with};
    renameat_with(CWD, stage, CWD, output, RenameFlags::NOREPLACE)?;
    Ok(())
}

#[cfg(not(any(target_os = "linux", target_os = "android", target_vendor = "apple")))]
pub(crate) fn move_directory(stage: &Path, output: &Path) -> Result<()> {
    // Windows refuses replacement of an existing directory. An open child
    // (e.g. antivirus scanning a staged source) can briefly prevent a move.
    let mut delay = 25;
    loop {
        ensure!(
            output.symlink_metadata().is_err(),
            "The bundle destination already exists."
        );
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
