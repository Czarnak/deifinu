//! Offline import proposals shared with the desktop review dialog.
//! A review file records its inputs and their identity. It grants no approval.
mod model;
mod planner;
mod screens;
mod scripts;
mod tags;
pub mod verify;
mod yaml;

use super::{Project, ProjectEdit, paths};
use crate::{vci::Workspace, wire};
use anyhow::{Context, Result, ensure};
use model::{AssetPlan, Plan};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

struct Inputs<'a> {
    project: &'a Project,
    current: &'a Workspace,
    baseline: Option<&'a Workspace>,
    target: &'a Workspace,
    device: &'a str,
    originals: &'a BTreeMap<String, String>,
}

fn inside(root: &Path, path: &Path) -> bool {
    #[cfg(windows)]
    {
        let root = crate::ordinal_path_key(&root.to_string_lossy());
        path.ancestors()
            .any(|p| crate::ordinal_path_key(&p.to_string_lossy()) == root)
    }
    #[cfg(not(windows))]
    path.starts_with(root)
}

fn separate(project: &Path, export: &Path) -> Result<()> {
    ensure!(
        !inside(project, export) && !inside(export, project),
        "Use a separate, complete, fresh VCI export for the target device."
    );
    Ok(())
}

fn destination(project: &Path, export: &Path, output: &Path) -> Result<PathBuf> {
    let path = paths::absolute(output)?;
    let parent = path.parent().context("Expected a file name.")?;
    paths::validate(
        path.file_name()
            .and_then(|s| s.to_str())
            .context("Invalid import plan filename.")?,
    )?;
    // Check both the user's spelling and the resolved folder (including
    // short names on Windows). The plan must never become part of its inputs.
    let resolved = parent.canonicalize()?;
    ensure!(
        !inside(project, &path)
            && !inside(export, &path)
            && !inside(&project.canonicalize()?, &resolved)
            && !inside(&export.canonicalize()?, &resolved),
        "Choose a location outside the editable project and target export."
    );
    for dir in parent.ancestors() {
        ensure!(
            !dir.join(".vci").is_dir(),
            "Choose a location outside an existing TIA VCI workspace."
        );
    }
    ensure!(
        !path.try_exists()?,
        "The file '{}' already exists.",
        path.display()
    );
    Ok(path)
}

fn with_assets(plan: &mut Plan, rows: Vec<AssetPlan>) -> Result<()> {
    if !rows.is_empty() {
        // WithAssets uses web defaults (numeric actions) and the original
        // screen plan id, including the no-screens case.
        let material = json!({"planId": plan.plan_id, "rows": rows});
        plan.plan_id = crate::hash::sha256_hex(&wire::bytes(&material)?);
        plan.diagnostics
            .retain(|d| d.code != "no_screens_to_import");
        plan.assets = Some(rows);
    }
    Ok(())
}

fn prepare(project: &Project, export: &Path, device: &str, selectors: &[String]) -> Result<Plan> {
    ensure!(
        paths::resolve(project.root(), "source")?.is_dir(),
        "The editable project has no retained VCI source files."
    );
    let current = Workspace::project_inventory(
        project
            .sources()
            .iter()
            .filter_map(|path| path.strip_prefix("source/")),
        |path| project.read(&format!("source/{path}")),
    )?;
    let target = Workspace::read(export)?;
    let baseline_root = paths::resolve(project.root(), ".editor/baseline/source")?;
    let baseline = baseline_root
        .is_dir()
        .then(|| Workspace::read(&baseline_root))
        .transpose()?;
    let originals = project
        .saved
        .state
        .baseline
        .iter()
        .map(|entry| (entry.path.clone(), entry.hash.clone()))
        .collect();
    let inputs = Inputs {
        project,
        current: &current,
        target: &target,
        baseline: baseline.as_ref(),
        device,
        originals: &originals,
    };
    let (candidates, targets) = screens::candidates(&inputs, selectors)?;
    let mut plan = planner::plan(
        project.root().to_str().context("Invalid project path.")?,
        export.to_str().context("Invalid export path.")?,
        device,
        candidates,
        targets,
    )?;
    if selectors.is_empty() {
        let scripts = scripts::plan(&inputs)?;
        let mut rows = tags::plan(&inputs)?;
        rows.extend(scripts);
        with_assets(&mut plan, rows)?;
    }
    Ok(plan)
}

/// Create only a new review document. The desktop reopens the two input
/// locations and verifies the plan identity before a human can review it.
pub fn write_plan(
    project: &Path,
    export: &Path,
    device: &str,
    selectors: &[String],
    output: &Path,
) -> Result<Value> {
    let root = paths::absolute(project)?;
    let export = paths::absolute(export)?;
    separate(&root, &export)?;
    if root.is_dir() && export.is_dir() {
        separate(&root.canonicalize()?, &export.canonicalize()?)?;
    }
    let device = device.replace('\\', "/");
    if device != "." {
        paths::resolve(&export, &device)?;
    }
    let plan = {
        let edit = ProjectEdit::open(&root)?;
        prepare(edit.project(), &export, &device, selectors)?
    };
    let file = destination(&root, &export, output)?;
    let source = json!({"project":root, "export":export, "device":device, "screens":selectors});
    let mut review = serde_json::to_value(&plan)?;
    review["canApprove"] = Value::Bool(plan.can_approve());
    let document = json!({"version":1, "source":source, "review":review});
    let bytes = wire::bytes(&document)?;
    ensure!(
        bytes.len() <= 16 * 1024 * 1024 && selectors.len() <= 8192,
        "The import plan exceeds the desktop review limits."
    );
    // ProtocolJson emits string actions, unlike the versioned file above.
    for key in ["screens", "assets"] {
        if let Some(rows) = review.get_mut(key).and_then(Value::as_array_mut) {
            for row in rows {
                row["action"] = Value::from(match row["action"].as_u64() {
                    Some(1) => "create",
                    _ => "blocked",
                });
            }
        }
    }
    let mut ok = true;
    let diagnostics: Vec<_> = plan
        .all_diagnostics()
        .map(|d| {
            let warning = matches!(
                d.code.as_str(),
                "screen_replace_required" | "asset_replace_required"
            );
            ok &= warning;
            json!({"severity":if warning {"warning"} else {"error"}, "code":d.code,
            "message":d.message, "sourcePath":d.source_path})
        })
        .collect();
    let report = json!({
        "contract":"1.0", "command":"tia plan", "ok":ok, "changed":[file], "hash":plan.plan_id,
        "diagnostics":diagnostics, "data":{"planFile":file, "plan":review}
    });
    crate::bundle::write_new(&file, &bytes)?;
    Ok(report)
}
