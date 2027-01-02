//! Bind intake to the original source set and to the exact staged bytes.
//! A normal editor snapshot deliberately ignores unrelated files and history.
use crate::editor::{
    BASELINE, Changes, HISTORY, MANIFEST, MAX_FILE, Problem, Project, Version, paths,
};
use anyhow::{Result, ensure};
use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

#[cfg(test)]
mod tests;

const LOCK: &str = ".editor/write.lock";

pub(super) fn changed() -> Problem {
    Problem(
        "project_changed",
        "The project changed during intake. Start creation again.".into(),
    )
}

fn check_size(path: &str, size: u64) -> Result<()> {
    ensure!(
        size <= MAX_FILE as u64,
        Problem(
            "editor_file_too_large",
            format!("'{path}' exceeds the 32 MiB editor file limit.")
        )
    );
    Ok(())
}

pub(super) fn validate_replacement(path: &str, original: &[u8], replacement: &[u8]) -> Result<()> {
    check_size(path, original.len() as u64)?;
    check_size(path, replacement.len() as u64)?;
    const BOM: &[u8] = b"\xef\xbb\xbf";
    ensure!(
        original.starts_with(BOM) == replacement.starts_with(BOM),
        "The encoding of '{path}' changed during intake."
    );
    ensure!(
        std::str::from_utf8(original).is_ok() && std::str::from_utf8(replacement).is_ok(),
        "The screen '{path}' must contain valid UTF-8."
    );
    Ok(())
}

/// The workspace reader shares one source count, byte and YAML event budget
/// across the adjusted screens and every eligible file in the source tree.
pub(super) fn validate_workspace(project: &Project, changes: &Changes) -> Result<()> {
    // The full snapshot includes unlisted companions omitted by the manifest.
    // Intake only replaces existing screen sources, never adds or removes one.
    let mut sources: Vec<_> = project
        .files()
        .keys()
        .filter_map(|path| path.strip_prefix("source/"))
        .collect();
    sources.sort_unstable_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    crate::vci::Workspace::project_inventory(sources.into_iter(), |relative| {
        let path = format!("source/{relative}");
        if let Some(replacement) = changes.get(&path) {
            return replacement.clone().ok_or_else(|| changed().into());
        }
        // Project::read enforces the same per-file cap with a different
        // diagnostic. Reject oversized unchanged sources before allocating.
        ensure!(
            project.files()[&path].size <= MAX_FILE as u64,
            "SIMATIC SD source exceeds the 32 MiB file or 64 MiB workspace limit."
        );
        project.read(&path).map_err(|_| changed().into())
    })?;
    Ok(())
}

fn check_file(path: &Path, expected: &Version) -> Result<()> {
    ensure!(
        fs::metadata(path)?.len() == expected.size
            && paths::version(path)?.as_ref() == Some(expected),
        changed()
    );
    Ok(())
}

pub(super) struct Input {
    root: PathBuf,
    workspace_paths: Option<Vec<String>>,
}

impl Input {
    pub(super) fn capture(source: &Path) -> Result<Self> {
        let root = paths::absolute(source)?;
        let workspace_paths = if paths::resolve(&root, MANIFEST)?.is_file() {
            ensure!(
                !paths::resolve(&root, ".editor")?.try_exists()?,
                "Open the existing editable project with project inspect."
            );
            None
        } else {
            Some(crate::vci::source_paths(&root)?)
        };
        Ok(Self {
            root,
            workspace_paths,
        })
    }

    fn verify(&self, original: &Project) -> Result<()> {
        let root = paths::absolute(&self.root)?;
        let bundle = self.workspace_paths.is_none();
        ensure!(
            paths::resolve(&root, MANIFEST)?.is_file() == bundle,
            changed()
        );
        if bundle {
            ensure!(!paths::resolve(&root, ".editor")?.try_exists()?, changed());
        }
        let mut retained = BTreeSet::new();
        for (path, expected) in original.files() {
            if path.starts_with(".editor/") {
                continue;
            }
            let relative = if bundle {
                retained.insert(path.clone());
                path.as_str()
            } else if let Some(relative) = path.strip_prefix("source/") {
                relative
            } else {
                continue;
            };
            check_file(&paths::resolve(&root, relative)?, expected)?;
        }
        if let Some(paths) = &self.workspace_paths {
            ensure!(*paths == crate::vci::source_paths(&root)?, changed());
        } else {
            ensure!(retained == original.view.bundle.entries(&root)?, changed());
        }
        Ok(())
    }
}

pub(super) struct Guard<'a> {
    original: &'a Project,
    input: Option<Input>,
}

impl<'a> Guard<'a> {
    pub(super) fn capture(original: &'a Project, input: Option<Input>) -> Result<Self> {
        let guard = Self { original, input };
        let files = original.files();
        let baseline = &original.view.state.baseline;
        ensure!(baseline.len() == original.sources().len(), changed());
        for entry in baseline {
            let current = files.get(&entry.path).ok_or_else(changed)?;
            ensure!(
                original.sources().contains(&entry.path)
                    && current.version.eq_ignore_ascii_case(&entry.hash)
                    && files.get(&format!("{BASELINE}{}", entry.path)) == Some(current),
                changed()
            );
        }
        for screen in original.screens() {
            let source = format!("source/{}", screen.source_path);
            check_size(&source, files.get(&source).ok_or_else(changed)?.size)?;
        }
        guard.check_stage(&Changes::new()).map_err(|_| changed())?;
        Ok(guard)
    }

    pub(super) fn verify(&self, adjustments: &Changes) -> Result<()> {
        if let Some(input) = &self.input {
            input.verify(self.original).map_err(|_| changed())?;
        }
        self.check_stage(adjustments).map_err(|_| changed().into())
    }

    fn check_stage(&self, adjustments: &Changes) -> Result<()> {
        let root = paths::absolute(self.original.root())?;
        let mut expected = self.original.files().clone();
        let mut adjustable = BTreeSet::new();
        if !adjustments.is_empty() {
            for screen in self.original.screens() {
                adjustable.insert(format!("source/{}", screen.source_path));
                adjustable.insert(screen.view_path.clone());
            }
        }
        for (path, replacement) in adjustments {
            let bytes = replacement.as_ref().ok_or_else(changed)?;
            let file = expected.get_mut(path).ok_or_else(changed)?;
            ensure!(adjustable.contains(path), changed());
            *file = Version {
                version: paths::hash(bytes),
                size: bytes.len() as u64,
            };
        }
        let mut need_lock = !adjustments.is_empty();
        let mut folders = vec![root.clone()];
        while let Some(folder) = folders.pop() {
            for entry in fs::read_dir(folder)? {
                let path = entry?.path();
                let relative = path
                    .strip_prefix(&root)?
                    .to_str()
                    .ok_or_else(changed)?
                    .replace(std::path::MAIN_SEPARATOR, "/");
                let file = paths::resolve(&root, &relative)?;
                ensure!(
                    !relative.eq_ignore_ascii_case(HISTORY)
                        && !relative.eq_ignore_ascii_case(".editor/transaction"),
                    changed()
                );
                if relative.eq_ignore_ascii_case(LOCK) {
                    ensure!(relative == LOCK && need_lock && file.is_file(), changed());
                    need_lock = false;
                } else if file.is_dir() {
                    folders.push(file);
                } else {
                    let version = expected.remove(&relative).ok_or_else(changed)?;
                    check_file(&file, &version)?;
                }
            }
        }
        ensure!(expected.is_empty() && !need_lock, changed());
        Ok(())
    }
}
