//! Shared .editor/history.json format. Each step stores old bytes and
//! fingerprints of the versions that must still exist before undo.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use journal::Change;
use serde::{Deserialize, Serialize};

const MAX_STEPS: usize = 50;

#[derive(Serialize, Deserialize)]
struct Document {
    version: u8,
    steps: Vec<Step>,
}
#[derive(Serialize, Deserialize)]
struct Step {
    changes: Vec<Inverse>,
    guards: Vec<Guard>,
}
#[derive(Serialize, Deserialize)]
struct Inverse {
    path: String,
    #[serde(deserialize_with = "Option::deserialize")]
    before: Option<String>,
    #[serde(deserialize_with = "Option::deserialize")]
    after: Option<Stamp>,
}
#[derive(Serialize, Deserialize)]
pub(super) struct Guard {
    pub path: String,
    #[serde(deserialize_with = "Option::deserialize")]
    pub expected: Option<Stamp>,
}
#[derive(Serialize, Deserialize)]
pub(super) struct Stamp {
    pub hash: String,
    pub length: u64,
}

pub(super) struct Update {
    pub change: Change,
    pub guards: Vec<Guard>,
}

fn invalid() -> Problem {
    Problem(
        "undo_history_invalid",
        "The saved project undo history is invalid.".into(),
    )
}

fn load(project: &Project) -> Result<(Option<Vec<u8>>, Document)> {
    let path = resolve(&project.root, HISTORY)?;
    if !path.try_exists()? {
        return Ok((
            None,
            Document {
                version: 1,
                steps: vec![],
            },
        ));
    }
    let bytes = binary(&path, MAX_HISTORY)?;
    let document: Document = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    ensure!(
        document.version == 1 && (1..=MAX_STEPS).contains(&document.steps.len()),
        invalid()
    );
    for step in &document.steps {
        let mut paths = BTreeSet::new();
        ensure!(
            !step.changes.is_empty()
                && step
                    .changes
                    .iter()
                    .all(|c| c.before.is_some() || c.after.is_some()),
            invalid()
        );
        for (path, stamp) in step
            .changes
            .iter()
            .map(|c| (&c.path, &c.after))
            .chain(step.guards.iter().map(|g| (&g.path, &g.expected)))
        {
            ensure!(
                paths::validate(path).is_ok()
                    && paths.insert(path.to_lowercase())
                    && (path == METADATA || !path.to_lowercase().starts_with(".editor/"))
                    && stamp.as_ref().is_none_or(|s| paths::is_hash(&s.hash)),
                invalid()
            );
        }
    }
    Ok((Some(bytes), document))
}

// Keep guards for the other files in each touched screen package, including
// absent companions. An external edit to one of them can invalidate an undo.
fn guards(project: &Project, changes: &[Change]) -> Vec<Guard> {
    let written: BTreeSet<_> = changes.iter().map(|c| c.path.to_lowercase()).collect();
    let mut candidates = BTreeSet::from([MANIFEST.to_owned(), METADATA.to_owned()]);
    for screen in project.screens() {
        let source = format!("source/{}", screen.source_path);
        let stem = &source[..source.len() - SCREEN_SUFFIX.len()];
        let prefix = format!("{stem}.screen.").to_lowercase();
        if written.contains(&screen.view_path.to_lowercase())
            || written
                .range(prefix.clone()..)
                .next()
                .is_some_and(|p| p.starts_with(&prefix))
        {
            candidates.insert(screen.view_path.clone());
            for suffix in [
                "hmi.yml",
                "TextLibrary.hmi.yml",
                "FontLibrary.hmi.yml",
                "VirtualEventModule.hmi.js",
                "VirtualTriggerModule.hmi.js",
            ] {
                candidates.insert(format!("{stem}.screen.{suffix}"));
            }
        }
    }
    let names: BTreeMap<_, _> = project
        .files()
        .keys()
        .map(|p| (p.to_lowercase(), p))
        .collect();
    candidates
        .into_iter()
        .filter(|p| !written.contains(&p.to_lowercase()))
        .map(|path| {
            let path = names
                .get(&path.to_lowercase())
                .copied()
                .cloned()
                .unwrap_or(path);
            Guard {
                expected: project.files().get(&path).map(|file| Stamp {
                    hash: file.version.clone(),
                    length: file.size,
                }),
                path,
            }
        })
        .collect()
}

// Bound JSON escaping and metadata overhead as in EditorProjectHistory.
fn size_bound(step: &Step) -> usize {
    64 + step
        .changes
        .iter()
        .map(|item| 160 + 6 * item.path.len() + item.before.as_ref().map_or(0, String::len))
        .sum::<usize>()
        + step
            .guards
            .iter()
            .map(|item| 160 + 6 * item.path.len())
            .sum::<usize>()
}

pub(super) fn record(project: &Project, changes: &[Change]) -> Result<Update> {
    let (before, mut document) = load(project)?;
    let mut previous_bytes = 0;
    let mut inverse = Vec::new();
    for change in changes {
        previous_bytes += change
            .before
            .as_ref()
            .map_or(0, |b| b.len().div_ceil(3) * 4);
        ensure!(previous_bytes <= MAX_HISTORY, limit());
        inverse.push(Inverse {
            path: change.path.clone(),
            before: change.before.as_ref().map(|b| STANDARD.encode(b)),
            after: change.after.as_ref().map(|b| Stamp {
                hash: hash(b),
                length: b.len() as u64,
            }),
        });
    }
    document.steps.push(Step {
        changes: inverse,
        guards: guards(project, changes),
    });
    let mut size = 64 + document.steps.iter().map(size_bound).sum::<usize>();
    while document.steps.len() > MAX_STEPS || size > MAX_HISTORY {
        ensure!(document.steps.len() > 1, limit());
        size -= size_bound(&document.steps.remove(0));
    }
    Ok(Update {
        change: Change {
            path: HISTORY.into(),
            before,
            after: Some(serde_json::to_vec(&document)?),
        },
        guards: vec![],
    })
}

fn limit() -> Problem {
    Problem(
        "undo_history_limit",
        "The edit is too large to retain in undo history. Split it into smaller batches.".into(),
    )
}

pub(super) fn verify(root: &Path, path: &str, expected: Option<&Stamp>) -> Result<()> {
    let actual = paths::version(&resolve(root, path)?)?;
    let matches = match (actual, expected) {
        (None, None) => true,
        (Some(current), Some(stamp)) => {
            current.version.eq_ignore_ascii_case(&stamp.hash) && current.size == stamp.length
        }
        _ => false,
    };
    ensure!(
        matches,
        Problem(
            "undo_conflict",
            format!("Cannot undo because '{path}' changed after the edit.")
        )
    );
    Ok(())
}

pub fn undo(root: &Path) -> Result<Vec<String>> {
    let root = absolute(root)?;
    let _lock = journal::lock(&root)?;
    undo_locked(&Project::capture(&root)?)
}

impl Project {
    /// Undo a saved step only if this window still represents the disk
    /// revision and no other window has a draft based on it.
    pub fn undo_reviewed(&self) -> Result<Vec<String>> {
        ensure!(
            self.pending().is_empty(),
            "Resolve unsaved edits before undoing a save."
        );
        let root = absolute(self.root())?;
        let _lock = journal::lock(&root)?;
        recovery::verify(&root, None)?;
        undo_locked(&self.verify_saved()?)
    }
}

fn undo_locked(project: &Project) -> Result<Vec<String>> {
    let root = project.root();
    let (before, mut document) = load(project)?;
    let step = document.steps.pop().ok_or_else(|| {
        Problem(
            "nothing_to_undo",
            "There are no saved edits to undo.".into(),
        )
    })?;
    let mut pending = Changes::new();
    for change in step.changes {
        verify(root, &change.path, change.after.as_ref())?;
        let original = change
            .before
            .map(|s| STANDARD.decode(s))
            .transpose()
            .map_err(|_| invalid())?;
        pending.insert(change.path, original);
    }
    for guard in &step.guards {
        verify(root, &guard.path, guard.expected.as_ref())?;
    }
    let paths = pending.keys().cloned().collect();
    let after = (!document.steps.is_empty())
        .then(|| serde_json::to_vec(&document))
        .transpose()?;
    project.commit(
        pending,
        Some(Update {
            change: Change {
                path: HISTORY.into(),
                before,
                after,
            },
            guards: step.guards,
        }),
    )?;
    Ok(paths)
}
