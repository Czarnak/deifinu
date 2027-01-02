//! Reviewed registry operations. Reading a capture never creates a
//! registry. A write revalidates the entire catalog under its publication lock.
use super::{Entry, Registry, canonical, directory, package, storage};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
use std::fs::{self, File};
use std::path::{Component, Path, PathBuf};

pub struct CaptureReview {
    registry: PathBuf,
    source: PathBuf,
    digest: [u8; 32],
    saved_types: Option<Vec<String>>,
    candidates: Vec<Value>,
    diagnostics: Vec<Value>,
    evidence: Vec<Value>,
}

impl CaptureReview {
    pub fn token(&self) -> String {
        self.digest.iter().map(|b| format!("{b:02x}")).collect()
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

fn folder(path: &Path) -> Result<PathBuf> {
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

fn external(path: &Path) -> Result<PathBuf> {
    let root = folder(path)?;
    for folder in root.ancestors() {
        ensure!(
            !folder.join("bundle.json").try_exists()?
                && !folder.join(".editor/project.json").try_exists()?
                && !folder.join(".editor/transaction").try_exists()?,
            "Choose a registry outside project and bundle folders."
        );
    }
    if directory(&root)? {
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

fn overlaps(root: &Path, source: &Path) -> bool {
    #[cfg(any(windows, target_os = "macos"))]
    let (root, source) = (
        PathBuf::from(root.to_string_lossy().to_lowercase()),
        PathBuf::from(source.to_string_lossy().to_lowercase()),
    );
    #[cfg(any(windows, target_os = "macos"))]
    let (root, source) = (root.as_path(), source.as_path());
    root.starts_with(source) || source.starts_with(root)
}

impl Registry {
    pub fn open_external(root: &Path) -> Result<Self> {
        Self::open(&external(root)?)
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// Explicit registry preference, distinct from an unambiguous single entry.
    pub fn preference(&self, token: &str) -> Option<&str> {
        self.index.choices.get(token).map(String::as_str)
    }

    fn locked_snapshot(&self) -> Result<(File, Registry)> {
        let root = external(&self.root)?;
        let lock = storage::acquire(&root)?;
        let current = Self::open_external(&root)?;
        ensure!(
            current.index == self.index && current.entries == self.entries,
            "The registry changed. Reload it and review the current definitions."
        );
        Ok((lock, current))
    }

    /// Keep a reviewed registry stable while committing an independent
    /// project operation. The callback must not lock this registry again.
    pub fn with_current<T>(&self, commit: impl FnOnce() -> Result<T>) -> Result<T> {
        let (_lock, _current) = self.locked_snapshot()?;
        commit()
    }

    pub fn select_reviewed(&mut self, token: &str, hash: &str) -> Result<()> {
        ensure!(
            self.matches(token, hash),
            "Choose a variant of the selected type."
        );
        let (_lock, mut current) = self.locked_snapshot()?;
        current.recover()?;
        current.choose(token, hash)?;
        *self = current;
        Ok(())
    }

    pub fn review_capture(&self, source: &Path) -> Result<CaptureReview> {
        self.inspect(source, None).map(|(review, _)| review)
    }

    pub fn review_saved(&self, source: &Path, types: &[String]) -> Result<CaptureReview> {
        self.inspect(source, Some(types)).map(|(review, _)| review)
    }

    fn inspect(
        &self,
        source: &Path,
        types: Option<&[String]>,
    ) -> Result<(CaptureReview, Vec<Entry>)> {
        let source = folder(source)?;
        ensure!(
            !overlaps(&self.root, &source),
            "The registry and capture must use separate folders."
        );
        let mut digest = Sha256::new();
        let mut evidence = Vec::new();
        let (entries, diagnostics) = if let Some(types) = types {
            let saved = crate::rdf::Saved::open(&source)?;
            let ancestor = self
                .root
                .ancestors()
                .find(|p| p.is_dir())
                .context("Missing registry parent")?;
            saved
                .snapshot()
                .check_destination(&ancestor.canonicalize()?)?;
            canonical::block(&mut digest, saved.snapshot().id.as_bytes());
            canonical::block(&mut digest, &serde_json::to_vec(types)?);
            canonical::block(&mut digest, source.as_os_str().as_encoded_bytes());
            canonical::block(&mut digest, self.root.as_os_str().as_encoded_bytes());
            package::from_saved(&saved, types, &mut evidence)?
        } else {
            package::capture(&source)?
        };
        let mut tokens: BTreeSet<_> = self
            .entries
            .values()
            .map(|e| e.metadata["containedType"].as_str().unwrap())
            .collect();
        canonical::block(&mut digest, &serde_json::to_vec(&self.index)?);
        canonical::block(&mut digest, &serde_json::to_vec(&diagnostics)?);
        canonical::block(&mut digest, &crate::wire::bytes(&evidence)?);
        let mut candidates = Vec::new();
        for entry in &entries {
            // Semantic content hashes intentionally omit original source and
            // decoded XML. Review also binds every byte about to be written.
            canonical::block(&mut digest, &serde_json::to_vec(&entry.metadata)?);
            canonical::block(&mut digest, &serde_json::to_vec(&entry.missing)?);
            for (file, bytes) in &entry.files {
                canonical::block(&mut digest, file.as_bytes());
                canonical::block(&mut digest, bytes);
            }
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
                source,
                digest: digest.finalize().into(),
                saved_types: types.map(<[String]>::to_vec),
                candidates,
                diagnostics,
                evidence,
            },
            entries,
        ))
    }

    pub fn add_reviewed(&mut self, review: &CaptureReview) -> Result<Value> {
        ensure!(
            self.root == review.registry,
            "The registry changed. Review the capture again."
        );
        ensure!(
            review.candidates.iter().any(|e| e["existing"] == false),
            "No new definitions to add."
        );
        let (_lock, mut current) = self.locked_snapshot()?;
        let (fresh, entries) = current.inspect(&review.source, review.saved_types.as_deref())?;
        ensure!(
            review.digest == fresh.digest,
            "The capture or registry changed. Review the capture again."
        );
        current.recover()?;
        let result = current.import(entries, fresh.diagnostics, fresh.evidence)?;
        *self = current;
        Ok(result)
    }
}
