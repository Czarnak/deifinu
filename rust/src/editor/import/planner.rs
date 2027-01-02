//! Initial, read-only comparison against the complete device export.
//! Existing screens always require a separate replacement decision.
use super::model::*;
use crate::editor::{SCREEN_SUFFIX, paths::is_hash};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use unicode_normalization::UnicodeNormalization;

#[cfg(test)]
mod tests;

const VERSION: u32 = 1;

pub(super) fn safe_path(path: &str) -> bool {
    path.split('/').all(|segment| {
        if segment.is_empty()
            || segment.ends_with('.')
            || segment.ends_with(char::is_whitespace)
            || segment
                .chars()
                .any(|c| c.is_control() || "\\:*?\"<>|".contains(c))
        {
            return false;
        }
        let stem = segment
            .split('.')
            .next()
            .unwrap()
            .trim_end()
            .to_ascii_uppercase();
        if matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL") {
            return false;
        }
        let port = stem
            .strip_prefix("COM")
            .or_else(|| stem.strip_prefix("LPT"));
        !port.is_some_and(|suffix| suffix.chars().count() == 1 && "123456789¹²³".contains(suffix))
    })
}

pub(super) fn valid_stamp(screen: &ScreenStamp, device: &str) -> bool {
    let path = &screen.source_path;
    let relative = if device == "." {
        Some(path.as_str())
    } else {
        path.strip_prefix(device)
            .and_then(|rest| rest.strip_prefix('/'))
    };
    let hashes = &screen.files;
    !screen.name.trim().is_empty()
        && !screen.name.ends_with(' ')
        && !screen
            .name
            .chars()
            .any(|c| c.is_control() || "|/\\.,;:\"'<>~#$*?".contains(c))
        && safe_path(path)
        && relative.is_some_and(|s| s.starts_with("Screens/"))
        && path
            .rsplit('/')
            .next()
            .and_then(|file| file.strip_suffix(SCREEN_SUFFIX))
            == Some(screen.name.as_str())
        && is_hash(&hashes.screen)
        && [
            &hashes.text_library,
            &hashes.font_library,
            &hashes.event_module,
            &hashes.trigger_module,
        ]
        .into_iter()
        .flatten()
        .all(|hash| is_hash(hash))
}

pub(super) fn collision_key(value: &str) -> String {
    crate::ordinal_path_key(&value.nfc().collect::<String>())
}

fn duplicates<'a>(values: impl Iterator<Item = &'a str>) -> HashSet<String> {
    let mut seen = HashSet::new();
    values
        .map(collision_key)
        .filter(|key| !seen.insert(key.clone()))
        .collect()
}

fn normalize(stamp: &mut ScreenStamp) {
    let files = &mut stamp.files;
    files.screen.make_ascii_lowercase();
    for hash in [
        &mut files.text_library,
        &mut files.font_library,
        &mut files.event_module,
        &mut files.trigger_module,
    ]
    .into_iter()
    .flatten()
    {
        hash.make_ascii_lowercase();
    }
}

// VciImportPlanner hashes the default System.Text.Json declaration order,
// not the camelCase report. Absent companions and baselines remain null.
fn stamp_material(screen: &ScreenStamp) -> Value {
    let files = &screen.files;
    json!({
        "Name":screen.name, "SourcePath":screen.source_path,
        "Files":{
            "Screen":files.screen, "TextLibrary":files.text_library,
            "FontLibrary":files.font_library, "EventModule":files.event_module,
            "TriggerModule":files.trigger_module
        },
        "HasKnownUnexportedContent":screen.has_known_unexported_content,
        "HasNestedGroups":screen.has_nested_groups
    })
}

fn identity(
    project: &str,
    target: &str,
    device: &str,
    candidates: &[Candidate],
    targets: &[ScreenStamp],
) -> Result<String> {
    let mut material = json!({
        "Version":VERSION, "ProjectIdentity":project, "TargetIdentity":target,
        "DevicePath":device, "TargetScreens":[], "Candidates":[], "ReplacePaths":[]
    });
    material["TargetScreens"] = Value::Array(targets.iter().map(stamp_material).collect());
    material["Candidates"] = Value::Array(
        candidates
            .iter()
            .map(|candidate| {
                json!({
                    "Edited":stamp_material(&candidate.edited),
                    "Baseline":candidate.baseline.as_ref().map(stamp_material)
                })
            })
            .collect(),
    );
    Ok(crate::hash::sha256_hex(&crate::wire::bytes(&material)?))
}

pub(super) fn plan(
    project: &str,
    target: &str,
    device: &str,
    mut candidates: Vec<Candidate>,
    mut targets: Vec<ScreenStamp>,
) -> Result<Plan> {
    ensure!(
        !project.trim().is_empty() && !target.trim().is_empty(),
        "Missing project or target identity."
    );
    ensure!(
        device == "." || safe_path(device),
        "The selected target device has an invalid VCI path."
    );
    for candidate in &mut candidates {
        normalize(&mut candidate.edited);
        if let Some(baseline) = &mut candidate.baseline {
            normalize(baseline);
        }
    }
    targets.iter_mut().for_each(normalize);
    candidates.sort_by(|a, b| {
        a.edited
            .source_path
            .encode_utf16()
            .cmp(b.edited.source_path.encode_utf16())
    });
    targets.sort_by(|a, b| {
        a.source_path
            .encode_utf16()
            .cmp(b.source_path.encode_utf16())
    });
    let plan_id = identity(project, target, device, &candidates, &targets)?;
    let mut diagnostics = Vec::new();
    if candidates.is_empty() {
        diagnostics.push(Diagnostic::new(
            "no_screens_to_import",
            "Select at least one changed screen from the editable project.",
            None,
        ));
    }
    let paths = duplicates(targets.iter().map(|s| s.source_path.as_str()));
    let mut by_name: HashMap<String, Vec<&ScreenStamp>> = HashMap::new();
    for screen in &targets {
        by_name
            .entry(collision_key(&screen.name))
            .or_default()
            .push(screen);
        if !valid_stamp(screen, device) || paths.contains(&collision_key(&screen.source_path)) {
            diagnostics.push(Diagnostic::new("invalid_target_snapshot",
                "The fresh export contains an invalid or duplicate screen package for the selected device.",
                Some(&screen.source_path)));
        }
    }
    let names = duplicates(candidates.iter().map(|c| c.edited.name.as_str()));
    let screens = candidates
        .into_iter()
        .map(|candidate| {
            let name = collision_key(&candidate.edited.name);
            let matches = by_name.get(&name).map(Vec::as_slice).unwrap_or_default();
            compare(candidate, device, matches, names.contains(&name))
        })
        .collect();
    Ok(Plan {
        version: VERSION,
        plan_id,
        project_identity: project.into(),
        target_identity: target.into(),
        device_path: device.into(),
        screens,
        diagnostics,
        assets: None,
    })
}

fn block(mut row: ScreenPlan, code: &str, message: &str) -> ScreenPlan {
    row.diagnostics.push(Diagnostic::new(
        code,
        message,
        Some(&row.edited.source_path),
    ));
    row
}

fn compare(
    candidate: Candidate,
    device: &str,
    matches: &[&ScreenStamp],
    duplicate: bool,
) -> ScreenPlan {
    let mut row = ScreenPlan {
        edited: candidate.edited,
        baseline: candidate.baseline,
        target: match matches {
            [only] => Some((*only).clone()),
            _ => None,
        },
        replace_requested: false,
        action: Action::Blocked,
        diagnostics: Vec::new(),
        changed_target_files: Vec::new(),
    };
    let edited = &row.edited;
    if !valid_stamp(edited, device) {
        return block(
            row,
            "invalid_candidate_package",
            "The edited screen name and package path must match exactly on the selected device.",
        );
    }
    if duplicate {
        return block(
            row,
            "candidate_name_ambiguous",
            "The plan contains more than one candidate with this screen name.",
        );
    }
    if row.baseline.as_ref().is_some_and(|old| {
        !valid_stamp(old, device)
            || old.name != edited.name
            || old.source_path != edited.source_path
    }) {
        return block(
            row,
            "screen_identity_changed",
            "The captured screen name and path must be preserved.",
        );
    }
    if matches.len() > 1 {
        return block(
            row,
            "target_name_ambiguous",
            "The target device has this screen name in more than one path.",
        );
    }
    if row.target.as_ref().is_some_and(|current| {
        current.source_path != edited.source_path || current.name != edited.name
    }) {
        return block(
            row,
            "target_screen_collision",
            "The target device already uses this screen name at another path or spelling.",
        );
    }
    if edited.has_nested_groups {
        return block(
            row,
            "screen_nested_groups",
            "TIA drops nested groups and their contained objects during import.",
        );
    }
    if edited.has_known_unexported_content
        || row
            .baseline
            .as_ref()
            .is_some_and(|s| s.has_known_unexported_content)
        || row
            .target
            .as_ref()
            .is_some_and(|s| s.has_known_unexported_content)
    {
        return block(
            row,
            "screen_content_not_exported",
            "TIA's VCI export omits content known to be present in this screen.",
        );
    }
    let Some(current) = &row.target else {
        if row.baseline.is_some() {
            return block(
                row,
                "target_screen_missing",
                "The expected screen is missing from the fresh target export.",
            );
        }
        row.action = Action::Create;
        return row;
    };
    let Some(baseline) = &row.baseline else {
        return block(
            row,
            "target_missing_baseline",
            "The new screen collides with an existing screen. Capture that screen before editing it.",
        );
    };
    if !valid_stamp(current, device) {
        return block(
            row,
            "invalid_target_snapshot",
            "The target screen package is incomplete or invalid.",
        );
    }
    if baseline.files != current.files {
        row.changed_target_files = baseline
            .package_files()
            .into_iter()
            .zip(current.package_files())
            .filter(|(old, now)| old.sha256 != now.sha256)
            .map(|(_, now)| now.path)
            .collect();
        return block(
            row,
            "target_screen_changed",
            "The screen or one of its companion files changed since the baseline was captured.",
        );
    }
    if edited.files == baseline.files {
        return block(
            row,
            "screen_unchanged",
            "This screen has no changes to import.",
        );
    }
    block(
        row,
        "screen_replace_required",
        "Choose Replace for this existing screen to proceed.",
    )
}
