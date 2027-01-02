//! Reviewed registry operations. Reading a capture never creates a
//! registry. A write revalidates the entire catalog under its publication lock.
use super::{Entry, Registry, canonical, directory, package, storage};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::path::{Component, Path, PathBuf};

mod desktop;
mod inspection;
mod sections;
#[cfg(test)]
mod tests;

#[derive(Clone, Copy, PartialEq)]
enum Access {
    Chooser,
    CommandLine,
}

pub struct CaptureReview {
    registry: PathBuf,
    access: Access,
    source: PathBuf,
    digest: [u8; 32],
    saved_types: Option<Vec<String>>,
    snapshot: Option<String>,
    details: inspection::Details,
    candidates: Vec<Value>,
    diagnostics: Vec<Value>,
    evidence: Vec<Value>,
}

impl CaptureReview {
    pub fn token(&self) -> String {
        crate::hash::hex_lower(&self.digest)
    }
    pub fn source(&self) -> &Path {
        &self.source
    }
    pub fn candidates(&self) -> &[Value] {
        &self.candidates
    }
    pub fn diagnostics(&self) -> &[Value] {
        &self.diagnostics
    }
}

pub(super) fn folder(path: &Path) -> Result<PathBuf> {
    ensure!(!path.as_os_str().is_empty(), "Choose a folder first.");
    ensure!(
        !path.components().any(|c| c == Component::ParentDir),
        "Use a folder path without parent traversal."
    );
    let mut full = PathBuf::new();
    for component in std::path::absolute(path)?.components() {
        full.push(component);
        if !matches!(component, Component::Prefix(_)) {
            directory(&full)?;
        }
    }
    ensure!(full.file_name().is_some(), "Choose a named folder.");
    Ok(full)
}

// Match the managed CLI's Path.GetFullPath without canonicalize(), which
// requires an existing path and can add a verbatim prefix to the review token.
fn cli_path(path: &Path) -> Result<PathBuf> {
    ensure!(!path.as_os_str().is_empty(), "Choose a folder first.");
    let mut full = PathBuf::new();
    for component in std::path::absolute(path)?.components() {
        if component == Component::ParentDir {
            full.pop();
        } else {
            full.push(component);
        }
    }
    Ok(full)
}

fn external(path: &Path, access: Access) -> Result<PathBuf> {
    let root = folder(path)?;
    for folder in root.ancestors() {
        ensure!(
            !folder.join("bundle.json").try_exists()?
                && !folder.join(".editor/project.json").try_exists()?
                && !folder.join(".editor/transaction").try_exists()?,
            "Choose a registry outside project and bundle folders."
        );
    }
    if access == Access::Chooser && directory(&root)? {
        // Avoid adopting arbitrary folders when the chooser pointed to a
        // project, source tree, capture, or parent of a registry by mistake.
        for entry in fs::read_dir(&root)? {
            let name = entry?.file_name();
            ensure!(
                matches!(
                    name.to_str(),
                    Some(
                        "entries"
                            | "catalog.json"
                            | "choices.json"
                            | ".registry.lock"
                            | ".registry-transaction"
                            | ".DS_Store"
                            | "desktop.ini"
                            | "Thumbs.db"
                    )
                ),
                "Use an empty folder or a dedicated faceplate registry."
            );
        }
    }
    Ok(root)
}

fn inside(root: &Path, source: &Path) -> bool {
    #[cfg(any(windows, target_os = "macos"))]
    let (root, source) = (
        PathBuf::from(root.to_string_lossy().to_lowercase()),
        PathBuf::from(source.to_string_lossy().to_lowercase()),
    );
    #[cfg(any(windows, target_os = "macos"))]
    let (root, source) = (root.as_path(), source.as_path());
    root.starts_with(source)
}

fn separate_registry(root: &Path, source: &Path) -> Result<()> {
    // Both paths have already passed the link/reparse checks. Also compare
    // the nearest existing ancestor to catch aliases such as DOS short names.
    let parent = root
        .ancestors()
        .find(|p| p.is_dir())
        .context("Missing registry parent")?;
    ensure!(
        !inside(root, source) && !inside(&parent.canonicalize()?, &source.canonicalize()?),
        "Choose a faceplate registry outside the compiled source folder."
    );
    Ok(())
}

fn decoded_digest(
    registry: &Registry,
    entries: &[Entry],
    diagnostics: &[Value],
) -> Result<[u8; 32]> {
    let mut digest = Sha256::new();
    canonical::block(&mut digest, &serde_json::to_vec(&registry.index)?);
    canonical::block(&mut digest, &serde_json::to_vec(diagnostics)?);
    canonical::block(&mut digest, b"[]");
    // Semantic content hashes intentionally omit original source and
    // decoded XML. Review also binds every byte about to be written.
    for entry in entries {
        canonical::block(&mut digest, &serde_json::to_vec(&entry.metadata)?);
        canonical::block(&mut digest, &serde_json::to_vec(&entry.missing)?);
        for (file, bytes) in &entry.files {
            canonical::block(&mut digest, file.as_bytes());
            canonical::block(&mut digest, bytes);
        }
    }
    Ok(digest.finalize().into())
}

impl Registry {
    pub fn open_external(root: &Path) -> Result<Self> {
        Self::open(&external(root, Access::Chooser)?)
    }

    /// An explicit CLI path may name a managed registry with companion
    /// files. Keep the chooser's dedicated-folder checks on all other paths.
    pub fn review_saved_cli(
        root: &Path,
        source: &Path,
        types: &[String],
    ) -> Result<(Registry, CaptureReview)> {
        let registry = Self::open(&external(&cli_path(root)?, Access::CommandLine)?)?;
        let mut review = registry.review_saved(&cli_path(source)?, types)?;
        review.access = Access::CommandLine;
        Ok((registry, review))
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Explicit registry preference, distinct from an unambiguous single entry.
    pub fn preference(&self, token: &str) -> Option<&str> {
        self.index.choices.get(token).map(String::as_str)
    }

    fn locked_snapshot(&self, access: Access) -> Result<(File, Registry)> {
        let root = external(&self.root, access)?;
        let lock = storage::acquire(&root)?;
        let current = Self::open(&external(&root, access)?)?;
        ensure!(
            current.index == self.index && current.entries == self.entries,
            "The registry changed. Reload it and review the current definitions."
        );
        Ok((lock, current))
    }

    /// Keep a reviewed registry stable while committing an independent
    /// project operation. The callback must not lock this registry again.
    pub fn with_current<T>(&self, commit: impl FnOnce() -> Result<T>) -> Result<T> {
        let (_lock, _current) = self.locked_snapshot(Access::Chooser)?;
        commit()
    }

    pub fn select_reviewed(&mut self, token: &str, hash: &str) -> Result<()> {
        ensure!(
            self.matches(token, hash),
            "Faceplate selection does not name an entry in the registry."
        );
        let (_lock, mut current) = self.locked_snapshot(Access::Chooser)?;
        current.recover()?;
        current.choose(token, hash)?;
        *self = current;
        Ok(())
    }

    pub fn review_capture(&self, source: &Path) -> Result<CaptureReview> {
        self.inspect(source, None).map(|(review, _)| review)
    }

    pub fn review_saved(&self, source: &Path, types: &[String]) -> Result<CaptureReview> {
        ensure!(
            types.len() <= 1,
            "Choose at most one compiled faceplate type."
        );
        self.inspect(source, Some(types)).map(|(review, _)| review)
    }

    fn inspect(
        &self,
        source: &Path,
        types: Option<&[String]>,
    ) -> Result<(CaptureReview, Vec<Entry>)> {
        let source = folder(source)?;
        let mut snapshot = None;
        let mut evidence = Vec::new();
        let (entries, diagnostics) = if let Some(types) = types {
            let saved = crate::rdf::Saved::open_for_review(&source).map_err(|error| {
                if error
                    .downcast_ref::<std::io::Error>()
                    .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound)
                    && !source.exists()
                {
                    anyhow::anyhow!("The selected Saved folder has no HMI identification catalog.")
                } else {
                    error
                }
            })?;
            separate_registry(&self.root, &source)?;
            snapshot = Some(saved.snapshot().id.clone());
            package::from_saved(&saved, types, &mut evidence)?
        } else {
            ensure!(
                !inside(&self.root, &source) && !inside(&source, &self.root),
                "The registry and capture must use separate folders."
            );
            package::capture(&source)?
        };
        let digest = match types {
            Some(types) => desktop::digest(
                self,
                types.first().map(String::as_str),
                &entries,
                &diagnostics,
                &evidence,
            )?,
            None => decoded_digest(self, &entries, &diagnostics)?,
        };
        let details = inspection::details(self, &entries)?;
        let mut tokens: BTreeSet<_> = self
            .entries
            .values()
            .map(|e| e.metadata["containedType"].as_str().unwrap())
            .collect();
        let mut candidates = Vec::new();
        for entry in &entries {
            let token = entry.metadata["containedType"]
                .as_str()
                .context("Missing compiled name")?;
            let hash = entry.metadata["contentHash"]
                .as_str()
                .context("Missing content hash")?;
            let mut candidate = entry.metadata.clone();
            candidate["existing"] = json!(self.entries.contains_key(hash));
            candidate["conflict"] =
                json!(!tokens.insert(token) && !self.entries.contains_key(hash));
            candidate["graphics"] = json!(
                entry
                    .files
                    .keys()
                    .filter(|name| name.starts_with("graphics/"))
                    .count()
            );
            candidate["missingGraphics"] = json!(entry.missing);
            candidate["decodedXml"] = json!(entry.files.contains_key("decoded.xml"));
            candidates.push(candidate);
        }
        Ok((
            CaptureReview {
                registry: self.root.clone(),
                access: Access::Chooser,
                source,
                digest,
                saved_types: types.map(<[String]>::to_vec),
                snapshot,
                details,
                candidates,
                diagnostics,
                evidence,
            },
            entries,
        ))
    }

    pub fn add_reviewed(&mut self, review: &CaptureReview) -> Result<Value> {
        self.add_reviewed_with_choices(review, &BTreeMap::new())
    }

    pub fn add_reviewed_with_choices(
        &mut self,
        review: &CaptureReview,
        choices: &BTreeMap<String, String>,
    ) -> Result<Value> {
        ensure!(
            self.root == review.registry,
            "The registry changed. Review the capture again."
        );
        let choices: BTreeMap<_, _> = choices
            .iter()
            .map(|(token, hash)| (token.clone(), hash.to_ascii_lowercase()))
            .collect();
        if review.saved_types.is_some() {
            ensure!(
                review.can_register(),
                "Resolve capture diagnostics before registering definitions."
            );
            review.validate_choices(&choices)?;
            separate_registry(&self.root, &review.source)?;
        } else {
            ensure!(
                review.candidates.iter().any(|e| e["existing"] == false),
                "No new definitions to add."
            );
            ensure!(choices.is_empty(), "Selections require a compiled capture.");
        }
        let (_lock, mut current) = self.locked_snapshot(review.access)?;
        let (fresh, entries) = current.inspect(&review.source, review.saved_types.as_deref())?;
        ensure!(
            review.digest == fresh.digest && review.snapshot == fresh.snapshot,
            "The capture or faceplate registry changed. Review it again."
        );
        current.recover()?;
        let result = current.import(entries, fresh.diagnostics, fresh.evidence, &choices)?;
        *self = current;
        Ok(result)
    }
}
