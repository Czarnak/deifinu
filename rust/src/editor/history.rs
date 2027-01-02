//! Shared .editor/history.json format. Each step stores old bytes and
//! fingerprints of the versions that must still exist before undo.
use super::*;
use crate::ordinal_path_key;
use base64::{Engine, engine::general_purpose::STANDARD};
use journal::Change;
use serde::de::{MapAccess, Visitor, value::MapAccessDeserializer};
use serde::{Deserialize, Deserializer, Serialize};
use std::io::Read;

#[cfg(test)]
mod tests;

const MAX_STEPS: usize = 50;

#[derive(Serialize, Deserialize)]
struct Document {
    version: u8,
    #[serde(deserialize_with = "objects")]
    steps: Vec<Step>,
}
#[derive(Serialize, Deserialize)]
struct Step {
    #[serde(deserialize_with = "objects")]
    changes: Vec<Inverse>,
    #[serde(deserialize_with = "objects")]
    guards: Vec<Guard>,
}
#[derive(Serialize, Deserialize)]
struct Inverse {
    path: String,
    #[serde(deserialize_with = "decode_before", serialize_with = "encode_before")]
    before: Option<Vec<u8>>,
    #[serde(deserialize_with = "stamp")]
    after: Option<Stamp>,
}
#[derive(Serialize, Deserialize)]
pub(super) struct Guard {
    pub path: String,
    #[serde(deserialize_with = "stamp")]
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
    pub order: Vec<String>,
}

// Serde's derived struct decoder also accepts positional arrays. Require
// a JSON object at each record boundary, without buffering a second JSON tree.
pub(super) struct Object<T>(pub(super) T);

impl<'de, T: Deserialize<'de>> Deserialize<'de> for Object<T> {
    fn deserialize<D: Deserializer<'de>>(reader: D) -> Result<Self, D::Error> {
        struct ObjectVisitor<T>(std::marker::PhantomData<T>);

        impl<'de, T: Deserialize<'de>> Visitor<'de> for ObjectVisitor<T> {
            type Value = Object<T>;

            fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                formatter.write_str("a project history object")
            }

            fn visit_map<M: MapAccess<'de>>(self, map: M) -> Result<Self::Value, M::Error> {
                T::deserialize(MapAccessDeserializer::new(map)).map(Object)
            }
        }

        reader.deserialize_map(ObjectVisitor(std::marker::PhantomData))
    }
}

fn objects<'de, D: Deserializer<'de>, T: Deserialize<'de>>(reader: D) -> Result<Vec<T>, D::Error> {
    Ok(Vec::<Object<T>>::deserialize(reader)?
        .into_iter()
        .map(|object| object.0)
        .collect())
}

fn stamp<'de, D: Deserializer<'de>>(reader: D) -> Result<Option<Stamp>, D::Error> {
    Ok(Option::<Object<Stamp>>::deserialize(reader)?.map(|object| object.0))
}

// Decode every step on load. A bad older snapshot must block both append
// and undo, even when the most recent step is intact.
fn decode_before<'de, D: serde::Deserializer<'de>>(reader: D) -> Result<Option<Vec<u8>>, D::Error> {
    Option::<String>::deserialize(reader)?
        .map(|s| STANDARD.decode(s).map_err(serde::de::Error::custom))
        .transpose()
}

fn encode_before<S: serde::Serializer>(
    bytes: &Option<Vec<u8>>,
    writer: S,
) -> Result<S::Ok, S::Error> {
    let Some(bytes) = bytes else {
        return writer.serialize_none();
    };
    // The Web encoder escapes '+' in paths, while System.Text.Json writes
    // a byte[] as a literal Base64 token. Only encode bytes we generated.
    let mut encoded = String::with_capacity(bytes.len().div_ceil(3) * 4 + 2);
    encoded.push('"');
    STANDARD.encode_string(bytes, &mut encoded);
    encoded.push('"');
    serde_json::value::RawValue::from_string(encoded)
        .map_err(serde::ser::Error::custom)?
        .serialize(writer)
}

fn valid(step: &Step) -> bool {
    let mut paths = BTreeSet::new();
    let mut register = |path: &str, stamp: Option<&Stamp>| {
        let key = ordinal_path_key(path);
        paths::validate(path).is_ok()
            && (path == METADATA || (key != ".EDITOR" && !key.starts_with(".EDITOR/")))
            && paths.insert(key)
            && stamp.is_none_or(|s| paths::is_hash(&s.hash) && s.length <= i32::MAX as u64)
    };
    !step.changes.is_empty()
        && step.changes.iter().all(|change| {
            (change.before.is_some() || change.after.is_some())
                && register(&change.path, change.after.as_ref())
        })
        && step
            .guards
            .iter()
            .all(|guard| register(&guard.path, guard.expected.as_ref()))
}

fn invalid() -> Problem {
    Problem(
        "undo_history_invalid",
        "The saved project undo history is invalid.".into(),
    )
}

fn load(project: &Project) -> Result<(Option<Vec<u8>>, Document)> {
    let path = resolve(&project.root, HISTORY)?;
    let file = match std::fs::File::open(path) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Ok((
                None,
                Document {
                    version: 1,
                    steps: vec![],
                },
            ));
        }
        Err(e) => return Err(e.into()),
    };
    let size = file.metadata()?.len();
    ensure!(size <= MAX_HISTORY as u64, invalid());
    let mut bytes = Vec::with_capacity(size as usize);
    file.take(size + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 == size, invalid());
    let Object(document): Object<Document> =
        serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    ensure!(
        document.version == 1
            && (1..=MAX_STEPS).contains(&document.steps.len())
            && document.steps.iter().all(valid),
        invalid()
    );
    Ok((Some(bytes), document))
}

// The captured version already includes the length and digest. A guard for
// an unchanged asset must not allocate another copy of the file.
fn guard(project: &Project, path: String) -> Guard {
    Guard {
        expected: project.files().get(&path).map(|file| Stamp {
            hash: file.version.clone(),
            length: file.size,
        }),
        path,
    }
}

// Generic saves have no explicit plan. Retain the rest of each touched
// screen package, including every absent companion, as undo dependencies.
fn automatic_guards(project: &Project, changes: &[Change]) -> Vec<Guard> {
    let written: BTreeSet<_> = changes.iter().map(|c| ordinal_path_key(&c.path)).collect();
    let mut candidates = BTreeSet::from([MANIFEST.to_owned(), METADATA.to_owned()]);
    for screen in project.screens() {
        let source = format!("source/{}", screen.source_path);
        let stem = &source[..source.len() - SCREEN_SUFFIX.len()];
        let prefix = ordinal_path_key(&format!("{stem}.screen."));
        if written.contains(&ordinal_path_key(&screen.view_path))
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
        .map(|p| (ordinal_path_key(p), p))
        .collect();
    candidates
        .into_iter()
        .filter(|p| !written.contains(&ordinal_path_key(p)))
        .map(|path| {
            let path = names
                .get(&ordinal_path_key(&path))
                .copied()
                .cloned()
                .unwrap_or(path);
            guard(project, path)
        })
        .collect()
}

// Bound JSON escaping and metadata overhead as in EditorProjectHistory.
fn size_bound(step: &Step) -> usize {
    64 + step
        .changes
        .iter()
        .map(|item| {
            160 + 6 * item.path.encode_utf16().count()
                + item
                    .before
                    .as_ref()
                    .map_or(0, |bytes| 4 * bytes.len().div_ceil(3))
        })
        .sum::<usize>()
        + step
            .guards
            .iter()
            .map(|item| 160 + 6 * item.path.encode_utf16().count())
            .sum::<usize>()
}

pub(super) fn record(
    project: &Project,
    changes: &[Change],
    guard_paths: Option<&[String]>,
) -> Result<Update> {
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
            before: change.before.clone(),
            after: change.after.as_ref().map(|b| Stamp {
                hash: hash(b),
                length: b.len() as u64,
            }),
        });
    }
    let guards = match guard_paths {
        Some(paths) => paths
            .iter()
            .map(|path| guard(project, path.clone()))
            .collect(),
        None => automatic_guards(project, changes),
    };
    let step = Step {
        changes: inverse,
        guards,
    };
    ensure!(
        valid(&step),
        Problem("undo_history_invalid", "The undo batch is invalid.".into())
    );
    document.steps.push(step);
    let mut size = 64 + document.steps.iter().map(size_bound).sum::<usize>();
    while document.steps.len() > MAX_STEPS || size > MAX_HISTORY {
        ensure!(document.steps.len() > 1, limit());
        size -= size_bound(&document.steps.remove(0));
    }
    let after = crate::wire::bytes(&document)?;
    ensure!(after.len() <= MAX_HISTORY, limit());
    Ok(Update {
        change: Change {
            path: HISTORY.into(),
            before,
            after: Some(after),
        },
        guards: document
            .steps
            .pop()
            .context("Missing recorded undo step.")?
            .guards,
        order: vec![],
    })
}

fn limit() -> Problem {
    Problem(
        "undo_history_limit",
        "The edit is too large to retain in the project undo history. Split it into smaller batches.".into(),
    )
}

// Match the exact input revision the undo transaction will later recheck.
// In particular, do not read a newer asset version just for this comparison.
fn verify(project: &Project, path: &str, expected: Option<&Stamp>) -> Result<()> {
    let matches = match (project.files().get(path), expected) {
        (None, None) => !project.resolve(path)?.try_exists()?,
        (Some(current), Some(stamp)) => {
            current.version.eq_ignore_ascii_case(&stamp.hash) && current.size == stamp.length
        }
        _ => false,
    };
    ensure!(
        matches,
        Problem(
            "undo_conflict",
            format!("Cannot undo because this project file changed after the edit: {path}.")
        )
    );
    Ok(())
}

pub fn undo(root: &Path) -> Result<Vec<String>> {
    let root = absolute(root)?;
    let _lock = journal::lock(&root)?;
    // Let history report a missing guarded working copy as an undo conflict.
    // undo_locked refuses any remaining omission before committing.
    undo_locked(&Project::snapshot(&root, super::Capture::CheckSources)?)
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
    let (before, mut document) = load(project)?;
    let step = document.steps.pop().ok_or_else(|| {
        Problem(
            "nothing_to_undo",
            "There are no saved edits to undo.".into(),
        )
    })?;
    let mut order = Vec::with_capacity(step.changes.len());
    for change in &step.changes {
        verify(project, &change.path, change.after.as_ref())?;
        order.push(change.path.clone());
    }
    for guard in &step.guards {
        verify(project, &guard.path, guard.expected.as_ref())?;
    }
    for source in project.sources() {
        ensure!(
            project.files().contains_key(source),
            "Missing project file '{source}'."
        );
    }
    let pending = step
        .changes
        .into_iter()
        .map(|change| (change.path, change.before))
        .collect();
    let after = (!document.steps.is_empty())
        .then(|| crate::wire::bytes(&document))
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
            order: order.clone(),
        }),
    )?;
    Ok(order)
}
