//! Versioned, folder-backed editor projects shared by the desktop and CLI.
//! The baseline is read-only. Only the declared source files and screen views
//! can be edited. A project never authorizes a TIA import or script execution.
mod bundle;
mod history;
mod inventory;
mod journal;
mod links;
mod paths;
mod references;
#[cfg(test)]
mod tests;

use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use bundle::{Bundle, State};
pub use bundle::{Screen, create, create_from_document};
pub use history::undo;
pub use links::validate_links;
pub use paths::move_new;
use paths::{absolute, binary, hash, resolve};

const MANIFEST: &str = "bundle.json";
const METADATA: &str = ".editor/project.json";
const BASELINE: &str = ".editor/baseline/";
const HISTORY: &str = ".editor/history.json";
const MAX_FILE: usize = 32 * 1024 * 1024;
const MAX_JSON: usize = 16 * 1024 * 1024;
const MAX_HISTORY: usize = 64 * 1024 * 1024;
const SCREEN_SUFFIX: &str = ".screen.hmi.yml";

pub type Changes = BTreeMap<String, Option<Vec<u8>>>;

#[derive(Debug)]
pub(crate) struct Problem(pub(crate) &'static str, pub(crate) String);
impl std::fmt::Display for Problem {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.1)
    }
}
impl std::error::Error for Problem {}

pub fn error_code(error: &anyhow::Error) -> &'static str {
    if let Some(problem) = error.downcast_ref::<Problem>() {
        problem.0
    } else if error.is::<serde_json::Error>() {
        "invalid_json"
    } else if error.is::<std::str::Utf8Error>() {
        "invalid_encoding"
    } else {
        "file_error"
    }
}

fn changed(path: &str) -> Problem {
    Problem(
        "project_changed",
        format!("{path} changed on disk. Reopen the project before saving."),
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Version {
    pub version: String,
    pub size: u64,
}

#[derive(Debug)]
pub struct Project {
    root: PathBuf,
    bundle: Bundle,
    state: State,
    files: BTreeMap<String, Version>,
}

impl Project {
    pub fn open(path: &Path) -> Result<Self> {
        let root = absolute(path)?;
        let _lock = journal::lock(&root)?;
        Self::capture(&root)
    }

    fn capture(root: &Path) -> Result<Self> {
        let pending = Changes::new();
        let (bundle, state) = bundle::read(root, &pending)?;
        let files = bundle
            .entries(root)?
            .into_iter()
            .chain(std::iter::once(METADATA.to_owned()))
            .chain(
                state
                    .baseline
                    .iter()
                    .map(|b| format!("{BASELINE}{}", b.path)),
            )
            .map(|path| {
                Ok((
                    path.clone(),
                    paths::version(&resolve(root, &path)?)?
                        .with_context(|| format!("Missing project file '{path}'."))?,
                ))
            })
            .collect::<Result<BTreeMap<_, _>>>()?;
        Ok(Self {
            root: root.to_path_buf(),
            bundle,
            state,
            files,
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }
    pub fn name(&self) -> &str {
        self.bundle.manifest["name"].as_str().unwrap()
    }
    pub fn files(&self) -> &BTreeMap<String, Version> {
        &self.files
    }
    pub fn screens(&self) -> &[Screen] {
        &self.bundle.screens
    }
    pub fn sources(&self) -> &BTreeSet<String> {
        &self.bundle.sources
    }
    pub fn manifest(&self) -> &Value {
        &self.bundle.manifest
    }

    pub fn screen(&self, selector: &str) -> Result<&Screen> {
        let path = selector.replace('\\', "/").to_lowercase();
        let path = path.strip_prefix("source/").unwrap_or(&path);
        if let Some(exact) = self
            .screens()
            .iter()
            .find(|s| s.source_path.to_lowercase() == path)
        {
            return Ok(exact);
        }
        let mut matches = self.screens().iter().filter(|s| s.name == selector);
        let screen = matches.next().ok_or_else(|| {
            Problem(
                "screen_not_found",
                format!("No screen named '{selector}' in the project."),
            )
        })?;
        ensure!(
            matches.next().is_none(),
            Problem(
                "ambiguous_screen",
                format!("More than one screen is named '{selector}'. Select its source path.")
            )
        );
        Ok(screen)
    }

    pub fn read(&self, path: &str) -> Result<Vec<u8>> {
        let expected = self.files.get(path).ok_or_else(|| {
            Problem(
                "editor_file_unavailable",
                format!("'{path}' is not in this project."),
            )
        })?;
        let bytes = binary(&resolve(&self.root, path)?, MAX_FILE)?;
        ensure!(hash(&bytes) == expected.version, changed(path));
        Ok(bytes)
    }

    pub fn save(&self, pending: Changes) -> Result<Self> {
        let _lock = journal::lock(&self.root)?;
        self.commit(pending, None)
    }

    // Undo is validated exactly like a normal save. The history is never
    // trusted to authorize a write to an unrelated project file.
    fn commit(&self, pending: Changes, undo: Option<history::Update>) -> Result<Self> {
        let root = &self.root;
        ensure!(
            Self::capture(root).is_ok_and(|p| p.files == self.files),
            changed("The project")
        );
        for entry in &self.state.baseline {
            ensure!(
                self.files[&format!("{BASELINE}{}", entry.path)]
                    .version
                    .eq_ignore_ascii_case(&entry.hash),
                Problem(
                    "baseline_changed",
                    format!("The original snapshot for '{}' was modified.", entry.path)
                )
            );
        }
        let (next, state) = bundle::read(root, &pending)?;
        ensure!(
            self.state.baseline == state.baseline,
            "A save cannot change the original TIA baseline."
        );
        for screen in self.screens().iter().filter(|s| !s.draft) {
            ensure!(
                next.screens
                    .iter()
                    .any(|s| s.source_path == screen.source_path
                        && s.name == screen.name
                        && !s.draft),
                "Rename or delete an original screen in TIA."
            );
        }
        let mut expected = self.files.clone();
        let mut changes = Vec::new();
        let mut paths = BTreeSet::new();
        for (path, after) in pending {
            let lower = path.to_lowercase();
            ensure!(paths.insert(lower.clone()), "Duplicate path '{path}'.");
            let source = (self.sources().contains(&path) || next.sources.contains(&path))
                && (lower.ends_with(".hmi.yml") || lower.ends_with(".hmi.js"));
            let view = self.screens().iter().any(|s| s.view_path == path)
                || (path.starts_with("screens/")
                    && next.screens.iter().any(|s| s.view_path == path));
            ensure!(
                matches!(path.as_str(), MANIFEST | METADATA) || view || source,
                "'{path}' is not an editable project file."
            );
            let before = self
                .files
                .get(&path)
                .map(|_| self.read(&path))
                .transpose()?;
            if before == after {
                continue;
            }
            if let Some(bytes) = &after {
                ensure!(
                    bytes.len() <= MAX_FILE,
                    "'{path}' exceeds the 32 MiB editor limit."
                );
                expected.insert(
                    path.clone(),
                    Version {
                        version: hash(bytes),
                        size: bytes.len() as u64,
                    },
                );
            } else {
                expected.remove(&path);
            }
            changes.push(journal::Change {
                path,
                before,
                after,
            });
        }
        for reference in &next.references {
            ensure!(
                expected.contains_key(reference),
                "The edited project refers to missing file '{reference}'."
            );
        }
        if !changes.is_empty() || undo.is_some() {
            let history = match undo {
                Some(update) => update,
                None => history::record(self, &changes)?,
            };
            changes.push(history.change);
            journal::commit(root, &changes, &history.guards, &expected)?;
        }
        Ok(Self {
            root: root.clone(),
            bundle: next,
            state,
            files: expected,
        })
    }
}
