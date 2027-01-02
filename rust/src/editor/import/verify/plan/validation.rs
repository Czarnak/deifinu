//! Validate the supplied handoff before following any of its file paths.
//! The embedded identities are opaque. An approval flag is not evidence that
//! the rows contain consistent screen and asset decisions.
use crate::editor::import::{model::*, planner};
use crate::editor::paths::is_hash;
use anyhow::{Result, ensure};
use std::collections::HashSet;

#[cfg(test)]
mod tests;

pub(super) const INVALID_PLAN: &str = "The handoff does not contain a valid approved import plan.";
pub(super) const INVALID_SCREEN: &str =
    "The approved plan contains an invalid or duplicate screen package.";
pub(super) const INVALID_ASSET: &str = "The approved plan contains an invalid or duplicate asset.";
const SCREEN_DECISION: &str = "The plan is missing a valid approval decision for a screen.";
const ASSET_DECISION: &str = "The plan is missing a valid approval decision for an asset.";

pub(super) fn validate(plan: &Plan) -> Result<()> {
    let device = plan.device_path.as_str();
    ensure!(
        plan.version == 1
            && plan.diagnostics.is_empty()
            && is_hash(&plan.plan_id)
            && !plan.project_identity.trim().is_empty()
            && !plan.target_identity.trim().is_empty()
            && !device.trim().is_empty()
            && (device == "." || planner::safe_path(device)),
        INVALID_PLAN
    );

    let mut paths = HashSet::new();
    let mut screens = HashSet::new();
    for row in &plan.screens {
        let edited = &row.edited;
        ensure!(
            !edited.has_nested_groups
                && row.diagnostics.is_empty()
                && row.changed_target_files.is_empty()
                && valid_screen(edited, device)
                && paths.insert(planner::collision_key(&edited.source_path))
                && screens.insert(planner::collision_key(&edited.name)),
            INVALID_SCREEN
        );
        ensure!(screen_decision(row, device), SCREEN_DECISION);
    }

    let mut assets = HashSet::new();
    for row in plan.assets.iter().flatten() {
        let edited = &row.edited;
        ensure!(
            row.diagnostics.is_empty()
                && row.changes.iter().all(|change| !change.trim().is_empty())
                && valid_asset(edited, device)
                && paths.insert(planner::collision_key(&edited.source_path))
                && assets.insert((edited.kind.as_str(), planner::collision_key(&edited.name))),
            INVALID_ASSET
        );
        ensure!(asset_decision(row, device), ASSET_DECISION);
    }
    ensure!(
        plan.can_approve(),
        "The handoff must contain at least one approved screen or asset."
    );
    Ok(())
}

fn relative<'a>(path: &'a str, device: &str) -> Option<&'a str> {
    if device == "." {
        Some(path)
    } else {
        path.strip_prefix(device)?.strip_prefix('/')
    }
}

fn valid_screen(stamp: &ScreenStamp, device: &str) -> bool {
    !stamp.has_known_unexported_content
        && planner::valid_stamp(stamp, device)
        && relative(&stamp.source_path, device)
            .and_then(|path| path.strip_prefix("Screens/"))
            .is_some_and(|path| {
                !path
                    .split('/')
                    .any(|part| part.eq_ignore_ascii_case("Screens"))
            })
}

fn screen_decision(row: &ScreenPlan, device: &str) -> bool {
    match (
        row.action,
        row.replace_requested,
        &row.baseline,
        &row.target,
    ) {
        (Action::Create, false, None, None) => true,
        (Action::Replace, true, Some(baseline), Some(target)) => {
            [baseline, target].into_iter().all(|stamp| {
                stamp.name == row.edited.name
                    && stamp.source_path == row.edited.source_path
                    && valid_screen(stamp, device)
            }) && target.files == baseline.files
                && row.edited.files != baseline.files
        }
        _ => false,
    }
}

fn tag_stem(path: &str) -> Option<&str> {
    path.strip_suffix(".tagtable.hmi.yml")
        .or_else(|| path.strip_suffix(".hmi.yml"))
}

fn valid_asset(stamp: &AssetStamp, device: &str) -> bool {
    let path = stamp.source_path.as_str();
    let Some(local) = relative(path, device) else {
        return false;
    };
    if stamp.name.trim().is_empty()
        || !planner::safe_path(path)
        || !stamp
            .files
            .iter()
            .all(|file| file.sha256.as_deref().is_some_and(is_hash))
    {
        return false;
    }
    let name = Some(stamp.name.as_str());
    match (stamp.kind.as_str(), stamp.files.as_slice()) {
        ("tags", [table]) => {
            local.starts_with("HMI tags/")
                && tag_stem(path).and_then(|stem| stem.rsplit('/').next()) == name
                && table.path == path
        }
        ("script", [meta, module]) => {
            local.starts_with("Scripts/")
                && path
                    .rsplit('/')
                    .next()
                    .and_then(|file| file.strip_suffix(".hmi.yml"))
                    == name
                && meta.path == path
                && path.strip_suffix(".hmi.yml") == module.path.strip_suffix(".hmi.js")
        }
        _ => false,
    }
}

fn asset_decision(row: &AssetPlan, device: &str) -> bool {
    match (
        row.action,
        row.replace_requested,
        &row.baseline,
        &row.target,
    ) {
        (Action::Create, false, None, None) => true,
        (Action::Replace, true, Some(baseline), Some(target)) => {
            let edited = &row.edited;
            if edited.source_path != target.source_path
                || ![baseline, target].into_iter().all(|stamp| {
                    stamp.kind == edited.kind
                        && stamp.name == edited.name
                        && valid_asset(stamp, device)
                })
            {
                return false;
            }
            if edited.kind == "tags" {
                // A tag merge approves a partial table against a full backup.
                // Only the captured baseline may differ in its legacy suffix.
                tag_stem(&edited.source_path) == tag_stem(&baseline.source_path)
            } else {
                edited.source_path == baseline.source_path
                    && edited.files != baseline.files
                    && target.files == baseline.files
            }
        }
        _ => false,
    }
}
