//! An editable ZIP is a portable copy of the reviewed project, independent
//! of the source folder's transaction, undo and draft-recovery state.
use super::*;
use crate::bundle::Document;
use std::fs;
use std::io::Write;
use tempfile::NamedTempFile;
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

// Match the limits in both Deifinu archive readers.
const MAX_ENTRIES: usize = 8192;
const MAX_ARCHIVE: u64 = 128 * 1024 * 1024;
const MAX_DIRECTORY: usize = 16 * 1024 * 1024;

impl Project {
    /// Export only files reachable from the manifest, plus the editor metadata
    /// and original sources. Other files in a project folder can be private.
    pub fn export_zip(&self, document: &Document, destination: &Path) -> Result<()> {
        let target = absolute(destination)?;
        paths::validate(
            target
                .file_name()
                .and_then(|n| n.to_str())
                .context("Choose a ZIP file name.")?,
        )?;
        ensure!(
            target.extension().is_some_and(
                |ext| ext.eq_ignore_ascii_case("zip") || ext.eq_ignore_ascii_case("deifinu")
            ) && !target.try_exists()?,
            "Choose a new .zip or .deifinu file."
        );
        let root = absolute(self.root())?.canonicalize()?;
        let parent = target.parent().context("Choose a ZIP destination.")?;
        let existing = parent
            .ancestors()
            .find(|p| p.exists())
            .context("Missing ZIP destination folder.")?;
        ensure!(
            !existing.canonicalize()?.starts_with(&root),
            "Export outside the project folder."
        );
        let files = self.export_files()?;
        fs::create_dir_all(parent)?;
        ensure!(
            !absolute(parent)?.canonicalize()?.starts_with(&root),
            "Export outside the project folder."
        );
        let mut stage = NamedTempFile::new_in(parent)?;
        let mut zip = ZipWriter::new(stage.as_file_mut());
        let options = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
        for path in files {
            zip.start_file(&path, options)?;
            if path.starts_with(".editor/") {
                zip.write_all(&self.read(&path)?)?;
            } else {
                // A concurrent edit can prevent saving in place. The visible
                // document still has the exact bytes that the user reviewed.
                let bytes = document
                    .files
                    .get(&path)
                    .with_context(|| format!("Missing preview file '{path}'."))?;
                let version = &self.files()[&path];
                ensure!(
                    bytes.len() as u64 == version.size && hash(bytes) == version.version,
                    "The open preview does not match '{path}'."
                );
                zip.write_all(bytes)?;
            }
        }
        let file = zip.finish()?;
        ensure!(
            file.metadata()?.len() <= MAX_ARCHIVE,
            "The ZIP exceeds 128 MiB."
        );
        file.sync_all()?;
        stage.persist_noclobber(target)?;
        Ok(())
    }

    fn export_files(&self) -> Result<BTreeSet<String>> {
        let mut files = self.view.bundle.references.clone();
        files.insert(METADATA.to_string());
        for entry in &self.view.state.baseline {
            let path = format!("{BASELINE}{}", entry.path);
            ensure!(
                self.files()
                    .get(&path)
                    .is_some_and(|v| v.version.eq_ignore_ascii_case(&entry.hash)),
                "The original snapshot for '{}' was modified.",
                entry.path
            );
            files.insert(path);
        }
        ensure!(files.len() <= MAX_ENTRIES, "The ZIP exceeds 8,192 files.");
        let names: BTreeSet<_> = files.iter().map(|p| p.to_lowercase()).collect();
        ensure!(names.len() == files.len(), "Duplicate ZIP path.");
        for name in &names {
            ensure!(
                name.match_indices('/')
                    .all(|(i, _)| !names.contains(&name[..i])),
                "A ZIP file is also used as a folder: '{name}'."
            );
        }
        let mut directory = 0;
        // Stored entries use a 30-byte local header, a 46-byte directory
        // header, and the same UTF-8 name twice. The end record is 22 bytes.
        let mut size = 22;
        for path in &files {
            paths::validate(path)?;
            let version = self
                .files()
                .get(path)
                .with_context(|| format!("Missing project file '{path}'."))?;
            ensure!(
                version.size <= MAX_FILE as u64 && path.len() <= u16::MAX as usize,
                "The ZIP entry exceeds viewer limits: '{path}'."
            );
            directory += 46 + path.len();
            size += 30 + 46 + 2 * path.len() as u64 + version.size;
            ensure!(
                directory <= MAX_DIRECTORY && size <= MAX_ARCHIVE,
                "The ZIP exceeds the supported archive size."
            );
        }
        Ok(files)
    }
}
