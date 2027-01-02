//! Restore an already opened editable ZIP to a new folder. Never extract raw
//! entries, replay archive journals or replace the original TIA baseline.
use super::*;
use crate::bundle::Document;

// Keep extracted folders within the document reader's limits as well. A
// single ZIP entry can imply many intermediate directories.
const MAX_ENTRIES: usize = 8192;

impl Project {
    /// This marker distinguishes a project ZIP from a bundle. Validation
    /// happens in restore_archive before any files can be published.
    pub fn archive_metadata(doc: &Document) -> bool {
        doc.files.contains_key(METADATA)
    }

    /// Validate before replacing a preview with a selected project ZIP.
    pub fn check_archive(doc: &Document) -> Result<()> {
        retained(doc).map(|_| ())
    }

    /// Revalidate the snapshot before extraction. No path in the archive
    /// controls which files are read from the machine.
    pub fn restore_archive(path: &Path, doc: &Document) -> Result<()> {
        let target = destination(path)?;
        paths::validate(
            target
                .file_name()
                .and_then(|n| n.to_str())
                .context("Choose a project folder name.")?,
        )?;
        let parent = target
            .parent()
            .filter(|p| p.is_dir())
            .context("Choose an existing parent folder.")?;
        let files = retained(doc)?;
        let workspace = tempfile::Builder::new()
            .prefix(".deifinu-project-")
            .tempdir_in(parent)?;
        let stage = workspace.path().join("project.deifinu");
        let count = files.len();
        stage_files(&stage, doc, files)?;
        let copy = Self::capture(&stage)?;
        ensure!(
            copy.files().len() == count
                && copy.files().iter().all(|(name, version)| doc
                    .files
                    .get(name)
                    .is_some_and(|bytes| hash(bytes) == version.version)),
            "The staged project changed during extraction."
        );
        Document::from_project(&copy)?;
        crate::vci::move_directory(&stage, &target)
    }
}

fn retained(doc: &Document) -> Result<BTreeSet<String>> {
    ensure!(
        doc.files.len() <= MAX_ENTRIES,
        "Too many project archive entries."
    );
    let mut budget = 128 * 1024 * 1024;
    for file in doc.files.values() {
        ensure!(
            file.len() <= budget.min(MAX_FILE),
            "Project archive exceeds size limits."
        );
        budget -= file.len();
    }
    let bytes = |path: &str| {
        doc.files
            .get(path)
            .with_context(|| format!("Missing archived project file '{path}'."))
    };
    let (bundle, state) = read_with(|path| decode_json(bytes(path)?, path))?;
    let mut files = bundle.references;
    files.insert(METADATA.into());
    for entry in state.baseline {
        let name = format!("{BASELINE}{}", entry.path);
        ensure!(
            hash(bytes(&name)?).eq_ignore_ascii_case(&entry.hash),
            "The original snapshot for '{}' was modified.",
            entry.path
        );
        files.insert(name);
    }
    // Archive names are untrusted even when relative to the selected bundle.
    // In particular, never turn a lock, interrupted save or recovery draft
    // into an action on the user's computer.
    let mut seen = BTreeSet::new();
    for path in doc.files.keys() {
        paths::validate(path)?;
        let lower = path.to_lowercase();
        ensure!(
            lower != ".editor" && (!lower.starts_with(".editor/") || files.contains(path)),
            "Unexpected editor metadata in the archive at '{path}'."
        );
        ensure!(seen.insert(lower), "Duplicate archive path '{path}'.");
    }
    let mut directories = BTreeSet::new();
    for name in &seen {
        for (i, _) in name.rmatch_indices('/') {
            let folder = &name[..i];
            if !directories.insert(folder) {
                // All ancestors were checked with the first file in this folder.
                break;
            }
            ensure!(
                directories.len() <= MAX_ENTRIES,
                "Too many project archive directories."
            );
            ensure!(
                !seen.contains(folder),
                "An archived file is also used as a folder at '{folder}'."
            );
        }
    }
    for path in &files {
        bytes(path)?;
    }
    Ok(files)
}

#[cfg(test)]
mod tests;
