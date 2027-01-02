//! Versioned, folder-backed editor projects for the Rust library and CLI.
//! The baseline is read-only. Only the declared source files and screen views
//! can be edited. A project never authorizes a TIA import or script execution.
mod bundle;
mod embed;
mod export;
mod handoff;
mod history;
pub mod import;
mod inventory;
mod journal;
mod links;
mod paths;
mod readiness;
mod recovery;
mod references;
mod structures;
#[cfg(test)]
mod tests;

use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use bundle::{Bundle, State};
pub use bundle::{Screen, create, create_from_document, create_report};
pub use embed::EmbedPlan;
pub use handoff::Handoff;
pub use history::undo;
pub use links::validate_links;
pub use paths::move_new;
use paths::{absolute, binary, hash, resolve};
pub use structures::StructureTags;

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

fn changed_externally(path: &str) -> Problem {
    Problem(
        "file_error",
        format!(
            "The project file changed while preparing the save: {path}. Read it again before editing."
        ),
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Version {
    pub version: String,
    pub size: u64,
}

#[derive(Debug)]
struct Snapshot {
    bundle: Bundle,
    state: State,
    files: BTreeMap<String, Version>,
}

impl Snapshot {
    fn revision(&self) -> String {
        let mut digest = Sha256::new();
        // Ordered paths with a length prefix and fixed-width version fields.
        for (path, file) in &self.files {
            digest.update((path.len() as u64).to_le_bytes());
            digest.update(path.as_bytes());
            digest.update(file.version.as_bytes());
            digest.update(file.size.to_le_bytes());
        }
        crate::hash::hex_upper(&digest.finalize())
    }
}

#[derive(Debug)]
pub struct Project {
    root: PathBuf,
    saved: Arc<Snapshot>,
    view: Arc<Snapshot>,
    pending: Changes,
}

/// Keep the same writer lock while a CLI batch selects files, checks its
/// dependencies and publishes the resulting history entry. Dry runs simply
/// drop the transaction after planning.
pub struct ProjectEdit {
    project: Project,
    _lock: std::fs::File,
}

/// A batch can only be committed against the snapshot used to plan it.
pub(crate) struct PlanOrigin(std::sync::Weak<Snapshot>);

#[derive(Clone, Copy)]
enum Capture {
    Complete,
    CheckSources,
    PlanEdit,
}

impl ProjectEdit {
    pub fn open(path: &Path) -> Result<Self> {
        Self::open_with(path, Capture::Complete)
    }

    /// Let the typed reference validator report missing or ambiguous graphics.
    /// Publication still requires a complete snapshot.
    pub fn open_for_apply(path: &Path) -> Result<Self> {
        Self::open_with(path, Capture::PlanEdit)
    }

    fn open_with(path: &Path, mode: Capture) -> Result<Self> {
        let root = absolute(path)?;
        let lock = journal::lock(&root)?;
        Ok(Self {
            project: Project::snapshot(&root, mode)?,
            _lock: lock,
        })
    }

    pub fn project(&self) -> &Project {
        &self.project
    }

    /// Once the batch has resolved its typed references, an unrelated missing
    /// image must prevent success even for a preview or a no-op.
    pub fn require_complete(&self) -> Result<()> {
        let snapshot = &self.project.saved;
        for path in &snapshot.bundle.graphic_assets {
            ensure!(
                snapshot.files.contains_key(path),
                "Missing project file '{path}'."
            );
        }
        Ok(())
    }

    pub fn commit(self, plan: &mut crate::batch::Plan) -> Result<()> {
        ensure!(plan.success(), "A failed edit cannot be committed.");
        ensure!(
            plan.origin
                .as_ref()
                .is_some_and(|origin| origin.0.ptr_eq(&Arc::downgrade(&self.project.view))),
            changed("The project")
        );
        let changes = std::mem::take(&mut plan.changes);
        self.project.commit_transaction(
            changes,
            None,
            &BTreeSet::new(),
            Some((&plan.order, &plan.guards)),
        )?;
        Ok(())
    }
}

impl Project {
    pub(crate) fn plan_origin(&self) -> PlanOrigin {
        PlanOrigin(Arc::downgrade(&self.view))
    }

    pub(crate) fn resolve(&self, path: &str) -> Result<PathBuf> {
        resolve(self.root(), path)
    }

    pub fn open(path: &Path) -> Result<Self> {
        let root = absolute(path)?;
        let _lock = journal::lock(&root)?;
        Self::capture(&root)
    }

    /// Keep a reader's stable view under the same cooperative writer lock
    /// from recovery through the last source or companion read.
    pub fn inspect_at(path: &Path, selector: Option<&str>, kind: Option<&str>) -> Result<Value> {
        let root = absolute(path)?;
        let _lock = journal::lock(&root)?;
        Self::capture(&root)?.inspect(selector, kind)
    }

    pub fn diff_at(path: &Path, selector: Option<&str>) -> Result<Vec<Value>> {
        let root = absolute(path)?;
        let _lock = journal::lock(&root)?;
        // A missing working copy is a removal. Never hand a partially
        // loaded project to an editor or publish it as a new project.
        Self::snapshot(&root, Capture::CheckSources)?.diff(selector)
    }

    pub fn check_at(path: &Path, selector: Option<&str>) -> Result<Vec<Value>> {
        let root = absolute(path)?;
        let _lock = journal::lock(&root)?;
        // Check reports missing sources alongside other preflight diagnostics.
        // A partial snapshot must never escape to an editing operation.
        Self::snapshot(&root, Capture::CheckSources)?.check(selector)
    }

    fn capture(root: &Path) -> Result<Self> {
        Self::snapshot(root, Capture::Complete)
    }

    fn snapshot(root: &Path, mode: Capture) -> Result<Self> {
        Self::snapshot_with(root, mode, || {})
    }

    fn snapshot_with(root: &Path, mode: Capture, after_read: impl FnOnce()) -> Result<Self> {
        let pending = Changes::new();
        let mut files = BTreeMap::new();
        let (bundle, state) = bundle::read_snapshot(root, &mut files)?;
        after_read();
        for path in bundle
            .entries(root)?
            .into_iter()
            .chain(std::iter::once(METADATA.to_owned()))
            .chain(
                state
                    .baseline
                    .iter()
                    .map(|b| format!("{BASELINE}{}", b.path)),
            )
        {
            match paths::version(&resolve(root, &path)?)? {
                Some(version) => {
                    ensure!(
                        files.get(&path).is_none_or(|read| *read == version),
                        changed(&path)
                    );
                    files.insert(path, version);
                }
                None if !files.contains_key(&path)
                    && match mode {
                        Capture::Complete => false,
                        Capture::CheckSources => bundle.sources.contains(&path),
                        Capture::PlanEdit => bundle.graphic_assets.contains(&path),
                    } => {}
                None => bail!("Missing project file '{path}'."),
            }
        }
        let saved = Arc::new(Snapshot {
            bundle,
            state,
            files,
        });
        Ok(Self {
            root: root.to_path_buf(),
            view: Arc::clone(&saved),
            saved,
            pending,
        })
    }

    pub fn root(&self) -> &Path {
        &self.root
    }
    /// Fingerprint of the last saved file set, unchanged by staging.
    pub fn base_revision(&self) -> String {
        self.saved.revision()
    }
    /// Fingerprint of the file set that would result from saving this draft.
    pub fn revision(&self) -> String {
        self.view.revision()
    }
    /// Net changes relative to the last saved file set.
    pub fn pending(&self) -> &Changes {
        &self.pending
    }
    pub fn name(&self) -> &str {
        self.manifest()["name"].as_str().unwrap()
    }
    pub fn files(&self) -> &BTreeMap<String, Version> {
        &self.view.files
    }
    /// File versions at the last successful save, excluding in-memory edits.
    pub fn saved_files(&self) -> &BTreeMap<String, Version> {
        &self.saved.files
    }
    pub fn screens(&self) -> &[Screen] {
        &self.view.bundle.screens
    }
    pub fn sources(&self) -> &BTreeSet<String> {
        &self.view.bundle.sources
    }
    pub fn manifest(&self) -> &Value {
        &self.view.bundle.manifest
    }

    pub fn screen(&self, selector: &str) -> Result<&Screen> {
        let path = crate::ordinal_path_key(&selector.replace('\\', "/"));
        let path = path.strip_prefix("SOURCE/").unwrap_or(&path);
        if let Some(exact) = self
            .screens()
            .iter()
            .find(|s| crate::ordinal_path_key(&s.source_path) == path)
        {
            return Ok(exact);
        }
        let mut matches = self.screens().iter().filter(|s| s.name == selector);
        let screen = matches.next().ok_or_else(|| {
            Problem(
                "screen_not_found",
                format!("The project has no screen named '{selector}'."),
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
        if let Some(Some(bytes)) = self.pending.get(path) {
            return Ok(bytes.clone());
        }
        let expected = self.files().get(path).ok_or_else(|| {
            Problem(
                "editor_file_unavailable",
                format!("'{path}' is not in this project."),
            )
        })?;
        let bytes = binary(&resolve(&self.root, path)?, MAX_FILE)?;
        ensure!(hash(&bytes) == expected.version, changed(path));
        Ok(bytes)
    }

    /// Apply checked changes in memory. All edits, including edits to previous
    /// drafts, must form one valid transaction against the original project.
    pub fn stage(&self, changes: Changes) -> Result<Self> {
        self.stage_with_assets(changes, &BTreeSet::new())
    }

    // Only the reviewed registry plan and its validated inverse can
    // authorize changes to immutable faceplate packages.
    fn stage_with_assets(&self, changes: Changes, assets: &BTreeSet<String>) -> Result<Self> {
        self.stage_inputs(changes, assets, false)
    }

    fn stage_inputs(
        &self,
        changes: Changes,
        assets: &BTreeSet<String>,
        preserve_ordered_writes: bool,
    ) -> Result<Self> {
        let mut pending = self.pending.clone();
        let base = &self.saved;
        for (path, bytes) in changes {
            // A new draft file can disappear through rename, delete, or undo.
            // Do not turn that into a request to delete an unrelated disk file.
            if bytes.is_none() && !base.files.contains_key(&path) && pending.remove(&path).is_some()
            {
                continue;
            }
            pending.insert(path, bytes);
        }
        for entry in &base.state.baseline {
            ensure!(
                base.files[&format!("{BASELINE}{}", entry.path)]
                    .version
                    .eq_ignore_ascii_case(&entry.hash),
                Problem(
                    "baseline_changed",
                    format!("The original snapshot for '{}' was modified.", entry.path)
                )
            );
        }
        let (next, state) = bundle::read(&self.root, &pending, Some(base))?;
        ensure!(
            base.state.baseline == state.baseline,
            "A save cannot change the original TIA baseline."
        );
        for screen in base.bundle.screens.iter().filter(|s| !s.draft) {
            ensure!(
                next.screens
                    .iter()
                    .any(|s| s.source_path == screen.source_path
                        && s.name == screen.name
                        && !s.draft),
                "Rename or delete an original screen in TIA."
            );
        }
        let mut files = base.files.clone();
        let mut paths = BTreeSet::new();
        for (path, after) in &pending {
            let lower = path.to_lowercase();
            ensure!(
                paths.insert(crate::ordinal_path_key(path)),
                "Duplicate path '{path}'."
            );
            let source = (base.bundle.sources.contains(path) || next.sources.contains(path))
                && (lower.ends_with(".hmi.yml") || lower.ends_with(".hmi.js"));
            let view = base.bundle.screens.iter().any(|s| s.view_path == *path)
                || (path.starts_with("screens/")
                    && next.screens.iter().any(|s| s.view_path == *path));
            ensure!(
                matches!(path.as_str(), MANIFEST | METADATA)
                    || (view && !embed::reserved(path))
                    || source
                    || assets.contains(path),
                "'{path}' is not an editable project file."
            );
            let target = resolve(&self.root, path)?;
            if !base.files.contains_key(path) {
                ensure!(!target.try_exists()?, changed(path));
            }
            if let Some(bytes) = after {
                ensure!(
                    bytes.len() <= MAX_FILE,
                    "'{path}' exceeds the 32 MiB editor limit."
                );
                files.insert(
                    path.clone(),
                    Version {
                        version: hash(bytes),
                        size: bytes.len() as u64,
                    },
                );
            } else {
                files.remove(path);
            }
        }
        for reference in &next.references {
            ensure!(
                files.contains_key(reference),
                "The edited project refers to missing file '{reference}'."
            );
        }
        paths.clear();
        ensure!(
            files
                .keys()
                .all(|p| paths.insert(crate::ordinal_path_key(p))),
            "Project file paths differ only in case."
        );
        if !preserve_ordered_writes {
            pending.retain(|path, _| files.get(path) != base.files.get(path));
        }
        let view = if pending.is_empty() {
            Arc::clone(base)
        } else {
            Arc::new(Snapshot {
                bundle: next,
                state,
                files,
            })
        };
        Ok(Self {
            root: self.root.clone(),
            view,
            saved: Arc::clone(base),
            pending,
        })
    }

    /// Save all staged edits and any additional changes in one journal step.
    pub fn save(&self, changes: Changes) -> Result<Self> {
        let _lock = journal::lock(&self.root)?;
        self.commit(changes, None)
    }

    // Called with the journal lock held. Compare disk against the original
    // capture, never against the projected files of an unsaved draft.
    fn verify_saved(&self) -> Result<Self> {
        Self::capture(&self.root)
            .ok()
            .filter(|p| p.files() == &self.saved.files)
            .ok_or_else(|| changed("The project").into())
    }

    // Undo is validated exactly like a normal save. The history is never
    // trusted to authorize a write to an unrelated project file.
    fn commit(&self, changes: Changes, undo: Option<history::Update>) -> Result<Self> {
        let assets = if undo.is_some()
            && (changes.contains_key(MANIFEST) || changes.keys().any(|path| embed::reserved(path)))
        {
            embed::undo_assets(self, &changes)?
        } else {
            BTreeSet::new()
        };
        self.commit_with_assets(changes, undo, &assets)
    }

    fn commit_with_assets(
        &self,
        changes: Changes,
        undo: Option<history::Update>,
        assets: &BTreeSet<String>,
    ) -> Result<Self> {
        self.commit_transaction(changes, undo, assets, None)
    }

    fn commit_transaction(
        &self,
        changes: Changes,
        undo: Option<history::Update>,
        assets: &BTreeSet<String>,
        plan: Option<(&[String], &[String])>,
    ) -> Result<Self> {
        let root = &self.root;
        let original = self.verify_saved()?;
        let order = plan
            .map(|(paths, _)| paths)
            .or_else(|| undo.as_ref().map(|u| u.order.as_slice()));
        let mut staged = self.stage_inputs(changes, assets, order.is_some())?;
        if !assets.is_empty() {
            crate::bundle::Document::from_project(&staged)?;
        }
        // A projected view may be byte-identical after a script edit. It is
        // still a protected part of the same desktop-compatible undo entry.
        let mut pending = std::mem::take(&mut staged.pending);
        let mut changes = Vec::with_capacity(pending.len() + 1);
        let mut add = |path: String, after: Option<Vec<u8>>| -> Result<()> {
            let before = original
                .files()
                .get(&path)
                .map(|_| original.read(&path))
                .transpose()?;
            changes.push(journal::Change {
                path,
                before,
                after,
            });
            Ok(())
        };
        if let Some(paths) = order {
            for path in paths {
                let (key, after) = pending
                    .remove_entry(path)
                    .context("The batch write order contains a duplicate or unknown path.")?;
                add(key, after)?;
            }
            ensure!(pending.is_empty(), "The batch write order is incomplete.");
        } else {
            for (path, after) in pending {
                add(path, after)?;
            }
        }
        if !changes.is_empty() || undo.is_some() {
            let history = match undo {
                Some(update) => update,
                None => history::record(&original, &changes, plan.map(|(_, guards)| guards))?,
            };
            changes.push(history.change);
            journal::commit(root, &changes, &history.guards, staged.files())?;
        }
        staged.saved = Arc::clone(&staged.view);
        Ok(staged)
    }
}
