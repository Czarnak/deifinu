//! Plan an offline VCI tag merge. The proposal stamps a partial table of
//! changed internal rows. Its baseline and target stamps cover entire files.
mod payload;
mod table;
#[cfg(test)]
mod tests;
pub(super) mod verify;

use super::Inputs;
use super::model::{Action, AssetPlan, AssetStamp, Diagnostic, FileVersion};
use super::planner::collision_key;
use crate::hash::sha256_hex;
use crate::ordinal_path_key;
use crate::vci::Workspace;
use anyhow::{Result, ensure};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use table::{GROUPS, Table, Tag};

const SUFFIX: &str = ".hmi.yml";
const LEGACY: &str = ".tagtable.hmi.yml";
const FOLDER: &str = "HMI tags/";

#[derive(Clone, Copy)]
struct Source<'a> {
    path: &'a str,
    bytes: &'a [u8],
    document: &'a Value,
}

impl Source<'_> {
    fn name(&self) -> &str {
        let file = self.path.rsplit('/').next().unwrap_or_default();
        file.strip_suffix(LEGACY)
            .or_else(|| file.strip_suffix(SUFFIX))
            .unwrap_or_default()
    }

    fn stamp(self) -> AssetStamp {
        stamp(self.name(), self.path, self.bytes)
    }
}

fn stamp(name: &str, path: &str, bytes: &[u8]) -> AssetStamp {
    AssetStamp {
        kind: "tags".into(),
        name: name.into(),
        source_path: path.into(),
        files: vec![FileVersion {
            path: path.into(),
            sha256: Some(sha256_hex(bytes)),
        }],
    }
}

fn under_device(path: &str, device: &str) -> bool {
    if device == "." {
        path.starts_with(FOLDER)
    } else {
        path.strip_prefix(device)
            .and_then(|rest| rest.strip_prefix('/'))
            .is_some_and(|rest| rest.starts_with(FOLDER))
    }
}

fn sources<'a>(workspace: &'a Workspace, device: &str, unassigned: bool) -> Vec<Source<'a>> {
    // Older unwrapped tables and unreadable targets must participate too.
    let mut files: Vec<_> = workspace
        .readiness_streams()
        .filter(|(path, _, doc)| {
            path.ends_with(SUFFIX)
                && (under_device(path, device) || (unassigned && path.starts_with(FOLDER)))
                && (doc.is_null()
                    || doc["TagTables"].is_object()
                    || GROUPS.iter().any(|key| doc.get(*key).is_some()))
        })
        .map(|(path, bytes, document)| Source {
            path,
            bytes,
            document,
        })
        .collect();
    files.sort_unstable_by(|a, b| a.path.encode_utf16().cmp(b.path.encode_utf16()));
    files
}

pub(super) fn plan(inputs: &Inputs<'_>) -> Result<Vec<AssetPlan>> {
    plan_tables(
        inputs.current,
        inputs.baseline,
        inputs.target,
        inputs.device,
        inputs.originals,
        inputs.project.sources(),
    )
}

fn plan_tables(
    current: &Workspace,
    baseline: Option<&Workspace>,
    target: &Workspace,
    device: &str,
    originals: &BTreeMap<String, String>,
    retained: &BTreeSet<String>,
) -> Result<Vec<AssetPlan>> {
    let selected = |file: &Source<'_>| {
        under_device(file.path, device)
            || (file.path.starts_with(FOLDER)
                && !originals.contains_key(&format!("source/{}", file.path)))
    };
    let local: Vec<_> = sources(current, device, true)
        .into_iter()
        .filter(|file| retained.contains(&format!("source/{}", file.path)))
        .filter(selected)
        .collect();
    let paths: BTreeSet<_> = local.iter().map(|file| file.path).collect();
    let mut previous = BTreeMap::new();
    if let Some(baseline) = baseline {
        for file in sources(baseline, device, true).into_iter().filter(selected) {
            ensure!(
                paths.contains(file.path),
                "Delete or rename the captured tag table '{}' in TIA.",
                file.path
            );
            previous.insert(file.path, file);
        }
    }
    let review = Review {
        device,
        local: Index::new(&local),
        fresh: Index::new(&sources(target, device, false)),
        issues: target
            .readiness_issues()
            .map(|(path, _, _)| ordinal_path_key(path))
            .collect(),
    };
    let mut seen = BTreeSet::new();
    let mut rows = vec![];
    for file in local {
        let original = previous.get(file.path).copied();
        if let Some(expected) = originals.get(&format!("source/{}", file.path)) {
            ensure!(
                original.is_some_and(|old| expected.eq_ignore_ascii_case(&sha256_hex(old.bytes))),
                "The captured baseline for '{}' is missing or changed.",
                file.path
            );
        }
        if original.is_some_and(|old| old.bytes == file.bytes) {
            continue;
        }
        if let Some(row) = review.row(file, original, &mut seen)? {
            rows.push(row);
        }
    }
    Ok(rows)
}

#[derive(Default)]
struct Index<'a> {
    tables: BTreeMap<String, Vec<Source<'a>>>,
    // None marks a name used by multiple files. Even an unchanged table
    // can block adding a row to a different table on the same device.
    owners: BTreeMap<String, Option<&'a str>>,
}

impl<'a> Index<'a> {
    fn new(files: &[Source<'a>]) -> Self {
        let mut index = Self::default();
        for file in files {
            index
                .tables
                .entry(collision_key(file.name()))
                .or_default()
                .push(*file);
            let mut visit = |table: &Value| {
                for group in GROUPS {
                    if let Some(rows) = table[group].as_object() {
                        for name in rows.keys() {
                            let owner = index
                                .owners
                                .entry(collision_key(name))
                                .or_insert(Some(file.path));
                            if *owner != Some(file.path) {
                                *owner = None;
                            }
                        }
                    }
                }
            };
            if let Some(tables) = file.document["TagTables"].as_object() {
                tables.values().for_each(visit);
            } else {
                visit(file.document);
            }
        }
        index
    }

    fn conflicts(&self, changed: &[&Tag], path: &str) -> bool {
        changed.iter().any(|row| {
            self.owners
                .get(&row.key)
                .is_some_and(|owner| *owner != Some(path))
        })
    }
}

struct Review<'a> {
    device: &'a str,
    local: Index<'a>,
    fresh: Index<'a>,
    issues: BTreeSet<String>,
}

impl Review<'_> {
    fn row(
        &self,
        file: Source<'_>,
        original: Option<Source<'_>>,
        seen: &mut BTreeSet<String>,
    ) -> Result<Option<AssetPlan>> {
        let local = Table::read(file)?;
        let captured = original.map(Table::read).transpose()?;
        let previous = |row: &Tag| captured.as_ref().and_then(|before| before.get(&row.key));
        let changed: Vec<_> = local
            .rows
            .iter()
            .filter(|row| !Tag::same(Some(row), previous(row)))
            .collect();
        let removed = captured
            .as_ref()
            .is_some_and(|before| before.rows.iter().any(|row| local.get(&row.key).is_none()));
        if changed.is_empty() && !removed {
            return Ok(None);
        }

        let name = file.name();
        let key = collision_key(name);
        let candidates = self.fresh.tables.get(&key).map_or(&[][..], Vec::as_slice);
        let fresh = match candidates {
            [source] => Some(*source),
            _ => None,
        };
        let mut path = if self.device != "." && file.path.starts_with(FOLDER) {
            format!("{}/{}", self.device, file.path)
        } else {
            file.path.to_owned()
        };
        if !fresh.is_some_and(|source| source.path == path)
            && let Some(base) = path.strip_suffix(LEGACY)
        {
            path = format!("{base}{SUFFIX}");
        }
        let internal: Vec<_> = changed
            .iter()
            .filter(|row| row.internal())
            .map(|row| row.name.as_str())
            .collect();
        let payload = payload::payload(file.bytes, name, &internal)?;
        ensure!(
            seen.insert(path.clone()),
            "The plan contains two tag tables for '{path}'."
        );
        let target = fresh.filter(|source| !source.document.is_null());
        let target_table = target.map(Table::read).transpose()?;
        let changes = changed
            .iter()
            .map(|row| {
                let operation = if previous(row).is_some() {
                    "Update"
                } else {
                    "Create"
                };
                format!("{operation} {}", row.name)
            })
            .collect();

        // Preserve the review's first blocking diagnostic for each asset.
        // Existing tables require a separate confirmation in the desktop app.
        let stop = if self.local.tables[&key].len() > 1 {
            Some((
                "candidate_tag_table_name_collision",
                "More than one local tag table uses this name on the selected device.",
            ))
        } else if removed || changed.iter().any(|row| !row.valid_change(previous(row))) {
            Some((
                "unsupported_tag_change",
                "A VCI merge can only create or update internal tags. Tag renames, deletions and clearing existing values must be done in TIA.",
            ))
        } else if candidates.len() > 1
            || self.issues.contains(&ordinal_path_key(&path))
            || candidates
                .iter()
                .any(|candidate| self.issues.contains(&ordinal_path_key(candidate.path)))
        {
            Some((
                "target_tag_table_ambiguous",
                "The fresh export contains ambiguous or invalid tag table paths.",
            ))
        } else if target.is_some_and(|source| source.path != path || source.name() != name) {
            Some((
                "target_tag_table_collision",
                "TIA has this tag table at a different path or spelling.",
            ))
        } else if captured.is_none() && target.is_some() {
            Some((
                "target_tag_table_missing_baseline",
                "TIA already has this table. Capture it before editing.",
            ))
        } else if captured.is_some() && target.is_none() {
            Some((
                "target_tag_table_missing",
                "The captured table is missing from the fresh TIA export.",
            ))
        } else if target_table.as_ref().is_some_and(|fresh| {
            changed
                .iter()
                .any(|row| !Tag::same(fresh.get(&row.key), previous(row)))
        }) {
            Some((
                "target_tag_changed",
                "At least one edited row changed in TIA since the baseline was captured.",
            ))
        } else if self.local.conflicts(&changed, file.path) {
            Some((
                "candidate_tag_name_collision",
                "Another local table already uses at least one of these tag names.",
            ))
        } else if self.fresh.conflicts(&changed, &path) {
            Some((
                "target_tag_name_collision",
                "Another TIA table already uses at least one of these tag names.",
            ))
        } else if target.is_some() {
            Some((
                "asset_replace_required",
                "Confirm merging these rows into the existing tag table.",
            ))
        } else {
            None
        };
        Ok(Some(AssetPlan {
            edited: stamp(name, &path, &payload),
            baseline: original.map(Source::stamp),
            target: target.map(Source::stamp),
            replace_requested: false,
            action: if stop.is_some() {
                Action::Blocked
            } else {
                Action::Create
            },
            diagnostics: stop
                .into_iter()
                .map(|(code, message)| Diagnostic::new(code, message, Some(&path)))
                .collect(),
            changes,
        }))
    }
}
