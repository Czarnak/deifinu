//! Offline review of retained global scripts. Stamps cover the exact exported
//! bytes, while the review preview compares normalized JavaScript text.
use super::Inputs;
use super::model::{Action, AssetPlan, AssetStamp, Diagnostic, FileVersion};
use super::planner::collision_key;
use crate::hash::sha256_hex;
use crate::vci::Workspace;
use anyhow::{Result, bail, ensure};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};

pub(super) mod verify;

const FOLDER: &str = "Scripts/";
const METADATA: &str = ".hmi.yml";
const MODULE: &str = ".hmi.js";
type ScriptPaths<'a> = (&'a str, Option<&'a str>);

#[derive(Debug)]
struct Script<'a> {
    stamp: AssetStamp,
    module: &'a [u8],
}

#[derive(Debug)]
struct Candidate<'a> {
    edited: Script<'a>,
    baseline: Option<Script<'a>>,
}

pub(super) fn plan(inputs: &Inputs<'_>) -> Result<Vec<AssetPlan>> {
    let scripts = verify_retained(
        inputs.project.manifest(),
        inputs.current,
        inputs.target,
        inputs.device,
    )?;
    let candidates = select(
        inputs.current,
        scripts,
        inputs.baseline,
        inputs.device,
        inputs.originals,
    )?;
    compare(candidates, inputs.target, inputs.device)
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

fn verify_retained<'a>(
    manifest: &Value,
    current: &'a Workspace,
    target: &Workspace,
    device: &str,
) -> Result<Vec<ScriptPaths<'a>>> {
    // EditorProject.ReadWorkspace accepts only script parts explicitly listed
    // as resources, even when the bundle also retains other raw sources.
    let contents = &manifest["contents"];
    let entries = |key: &str| {
        contents[key]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter_map(|path| path.strip_prefix("source/"))
    };
    let resources: HashSet<_> = entries("resources").collect();
    let mut scripts = Vec::new();
    let mut covered = HashSet::new();
    for (path, module) in current.import_scripts() {
        if !resources.contains(path) {
            continue;
        }
        scripts.push((path, module.filter(|file| resources.contains(file))));
        covered.insert(path.to_owned());
        // Include the expected companion even if absent. In that case the
        // workspace already supplies a more specific missing-file diagnostic.
        if let Some(stem) = path.get(..path.len().saturating_sub(METADATA.len())) {
            covered.insert(format!("{stem}{MODULE}"));
        }
    }
    let mut seen = HashSet::new();
    for path in entries("sources").chain(entries("resources")) {
        if (under_device(path, device) || path.starts_with(FOLDER))
            && seen.insert(crate::ordinal_path_key(path))
        {
            let lower = path.to_ascii_lowercase();
            if (lower.ends_with(METADATA) || lower.ends_with(MODULE)) && !covered.contains(path) {
                bail!("Fix the SIMATIC SD global script package for '{path}'.");
            }
        }
    }
    let issue = current
        .readiness_issues()
        .find(|(path, _, _)| covered.contains(*path))
        .or_else(|| {
            target
                .readiness_issues()
                .find(|(path, _, _)| under_device(path, device))
        });
    if let Some((path, _, message)) = issue {
        bail!("Fix the SIMATIC SD script diagnostic for '{path}': {message}");
    }
    Ok(scripts)
}

fn read_script<'a>(ws: &'a Workspace, path: &str, module: Option<&str>) -> Result<Script<'a>> {
    let invalid = || anyhow::anyhow!("'{path}' is not an exact SIMATIC SD global script package.");
    let (metadata, document) = ws.import_file(path).ok_or_else(invalid)?;
    let (name, definition) = document["ScriptModules"]
        .as_object()
        .filter(|modules| modules.len() == 1)
        .and_then(|modules| modules.iter().next())
        .ok_or_else(invalid)?;
    let stem = path.strip_suffix(METADATA).ok_or_else(invalid)?;
    let companion = module.ok_or_else(invalid)?;
    ensure!(
        !name.is_empty()
            && stem.rsplit('/').next() == Some(name.as_str())
            && definition["ObjectType"] == "HmiScriptModule"
            && definition["ScriptFile"] == format!("{name}{MODULE}")
            && companion == format!("{stem}{MODULE}"),
        invalid()
    );
    let (source, _) = ws.import_file(companion).ok_or_else(invalid)?;
    let files = [(path, metadata), (companion, source)]
        .into_iter()
        .map(|(path, bytes)| FileVersion {
            path: path.into(),
            sha256: Some(sha256_hex(bytes)),
        })
        .collect();
    Ok(Script {
        stamp: AssetStamp {
            kind: "script".into(),
            name: name.clone(),
            source_path: path.into(),
            files,
        },
        module: source,
    })
}

fn select<'a>(
    current: &'a Workspace,
    mut scripts: Vec<ScriptPaths<'_>>,
    baseline: Option<&'a Workspace>,
    device: &str,
    originals: &BTreeMap<String, String>,
) -> Result<Vec<Candidate<'a>>> {
    let paths: HashSet<_> = scripts.iter().map(|(path, _)| *path).collect();
    let mut before = HashMap::new();
    if let Some(ws) = baseline {
        for (path, module) in ws.import_scripts() {
            if under_device(path, device) && !paths.contains(path) {
                bail!("Delete or rename the captured script '{path}' in TIA.");
            }
            before.insert(path, (ws, module));
        }
    }
    scripts.sort_unstable_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
    let mut selected = HashSet::new();
    let mut candidates = Vec::new();
    for (path, module) in scripts {
        let new = !originals.contains_key(&format!("source/{path}"));
        if !(under_device(path, device) || (new && path.starts_with(FOLDER))) {
            continue;
        }
        let mut edited = read_script(current, path, module)?;
        let captured = before
            .get(path)
            .copied()
            .map(|(ws, companion)| read_script(ws, path, companion))
            .transpose()?;
        if !new {
            ensure!(
                captured
                    .as_ref()
                    .is_some_and(|script| script.stamp.files.iter().all(|file| {
                        originals
                            .get(&format!("source/{}", file.path))
                            .zip(file.sha256.as_deref())
                            .is_some_and(|(original, hash)| original.eq_ignore_ascii_case(hash))
                    })),
                "The captured baseline for '{path}' is missing or changed."
            );
        }
        if captured
            .as_ref()
            .is_some_and(|script| script.stamp.files == edited.stamp.files)
        {
            continue;
        }
        if device != "." && path.starts_with(FOLDER) {
            edited.stamp.source_path = format!("{device}/{path}");
            for file in &mut edited.stamp.files {
                file.path = format!("{device}/{}", file.path);
            }
        }
        ensure!(
            selected.insert(edited.stamp.source_path.clone()),
            "The plan contains two packages for '{}'.",
            edited.stamp.source_path
        );
        candidates.push(Candidate {
            edited,
            baseline: captured,
        });
    }
    Ok(candidates)
}

fn compare(
    candidates: Vec<Candidate<'_>>,
    target: &Workspace,
    device: &str,
) -> Result<Vec<AssetPlan>> {
    let mut counts = HashMap::new();
    for candidate in &candidates {
        *counts
            .entry(collision_key(&candidate.edited.stamp.name))
            .or_insert(0) += 1;
    }
    let mut targets = HashMap::<_, Vec<_>>::new();
    for (path, module) in target
        .import_scripts()
        .filter(|(path, _)| under_device(path, device))
    {
        let stamp = read_script(target, path, module)?.stamp;
        targets
            .entry(collision_key(&stamp.name))
            .or_default()
            .push(stamp);
    }
    let mut rows = Vec::new();
    for Candidate { edited, baseline } in candidates {
        let key = collision_key(&edited.stamp.name);
        let matches = targets.get(&key).map(Vec::as_slice).unwrap_or_default();
        let existing = match matches {
            [stamp] => Some(stamp),
            _ => None,
        };
        let changes = preview(
            baseline.as_ref().map(|script| script.module),
            edited.module,
            baseline
                .as_ref()
                .is_some_and(|script| script.stamp.files[0].sha256 != edited.stamp.files[0].sha256),
        )?;
        let captured = baseline.map(|script| script.stamp);
        let ambiguous = counts[&key] > 1 || matches.len() > 1;
        let issue = diagnostic(&edited.stamp, captured.as_ref(), existing, ambiguous);
        rows.push(AssetPlan {
            edited: edited.stamp,
            baseline: captured,
            target: existing.cloned(),
            replace_requested: false,
            action: if issue.is_some() {
                Action::Blocked
            } else {
                Action::Create
            },
            diagnostics: issue.into_iter().collect(),
            changes,
        });
    }
    Ok(rows)
}

fn diagnostic(
    edited: &AssetStamp,
    baseline: Option<&AssetStamp>,
    target: Option<&AssetStamp>,
    ambiguous: bool,
) -> Option<Diagnostic> {
    let (code, message) = match (baseline, target) {
        _ if ambiguous => (
            "script_name_ambiguous",
            "More than one script uses this name on the selected device.",
        ),
        (_, Some(current))
            if current.name != edited.name || current.source_path != edited.source_path =>
        {
            (
                "target_script_collision",
                "The target already has this script name at a different path or spelling.",
            )
        }
        (None, None) => return None,
        (Some(_), None) => (
            "target_script_missing",
            "The captured script is missing from the fresh target export.",
        ),
        (None, Some(_)) => (
            "target_script_missing_baseline",
            "The new script collides with an existing script. Capture it before editing.",
        ),
        (Some(saved), Some(current)) if saved.files != current.files => (
            "target_script_changed",
            "The script changed in TIA since the baseline was captured.",
        ),
        (Some(_), Some(_)) => (
            "asset_replace_required",
            "Choose Replace for this existing script to proceed.",
        ),
    };
    Some(Diagnostic::new(code, message, Some(&edited.source_path)))
}

fn script_text(bytes: &[u8]) -> Result<String> {
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    Ok(std::str::from_utf8(bytes)?
        .trim_end_matches(['\r', '\n'])
        .replace("\r\n", "\n")
        .replace('\r', "\n"))
}

fn preview(before: Option<&[u8]>, after: &[u8], metadata_changed: bool) -> Result<Vec<String>> {
    let mut changes = Vec::new();
    if metadata_changed {
        changes.push("Script metadata changed.".into());
    }
    let original = before.map(script_text).transpose()?;
    let edited = script_text(after)?;
    // Keep only the differing middle, without allocating a row per source line.
    let mut old = original
        .as_deref()
        .into_iter()
        .flat_map(|text| text.split('\n'));
    let mut new = edited.split('\n');
    while matches!((old.clone().next(), new.clone().next()), (Some(a), Some(b)) if a == b) {
        old.next();
        new.next();
    }
    while matches!((old.clone().next_back(), new.clone().next_back()), (Some(a), Some(b)) if a == b)
    {
        old.next_back();
        new.next_back();
    }
    add_lines(&mut changes, "- ", old);
    add_lines(&mut changes, "+ ", new);
    Ok(changes)
}

fn add_lines<'a>(changes: &mut Vec<String>, prefix: &str, lines: impl Iterator<Item = &'a str>) {
    for (index, line) in lines.take(9).enumerate() {
        if index == 8 {
            changes.push(format!("{prefix}…"));
            break;
        }
        let mut units = line.encode_utf16();
        let start: Vec<_> = units.by_ref().take(200).collect();
        let suffix = if units.next().is_some() { "…" } else { "" };
        changes.push(format!(
            "{prefix}{}{suffix}",
            String::from_utf16_lossy(&start)
        ));
    }
}

#[cfg(test)]
mod tests;
