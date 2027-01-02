//! Select exact, unchanged-on-disk screen packages for an offline proposal.
//! A requested unchanged screen stays visible to the planner for diagnostics.
use super::Inputs;
use super::model::{Candidate, FileHashes, ScreenStamp};
use crate::editor::{SCREEN_SUFFIX, Screen, readiness::package_paths};
use crate::{hash::sha256_hex, ordinal_path_key, vci::Workspace};
use anyhow::{Context, Result, ensure};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

#[cfg(test)]
mod tests;

type Companions = [Option<String>; 4];

fn device_of(path: &str) -> Option<&str> {
    if path.starts_with("Screens/") {
        Some(".")
    } else {
        path.split_once("/Screens/").map(|(device, _)| device)
    }
}

fn target_packages<'a>(
    target: &'a Workspace,
    device: &str,
) -> Result<Vec<(&'a str, &'a Companions)>> {
    ensure!(
        target.readiness_devices().iter().any(|d| d == device),
        "The export does not contain the exact requested target device path."
    );
    let prefix = if device == "." {
        "SCREENS/".to_owned()
    } else {
        format!("{}/SCREENS/", ordinal_path_key(device))
    };
    let mut packages = Vec::new();
    for (path, owner, companions) in target.import_packages() {
        let key = ordinal_path_key(path);
        if key.starts_with(&prefix) {
            ensure!(
                owner == Some(device)
                    && device_of(path) == Some(device)
                    && key.split('/').filter(|part| *part == "SCREENS").count() == 1,
                "The target export contains ambiguous screen paths under the selected device."
            );
            packages.push((path, companions));
        }
    }
    packages.sort_unstable_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
    check_diagnostics(target, &packages)?;
    Ok(packages)
}

fn check_diagnostics(workspace: &Workspace, packages: &[(&str, &Companions)]) -> Result<()> {
    // All five paths (and any other diagnostics for this package) share
    // the same .screen. prefix. An unrelated screen must not block a plan.
    let issues: BTreeSet<_> = workspace
        .readiness_issues()
        .map(|(path, _, _)| ordinal_path_key(path))
        .collect();
    if issues.is_empty() {
        return Ok(());
    }
    for (path, _) in packages {
        let key = ordinal_path_key(path);
        let prefix = key.strip_suffix("HMI.YML").unwrap_or(&key);
        ensure!(
            issues
                .range(prefix.to_owned()..)
                .next()
                .is_none_or(|p| !p.starts_with(prefix)),
            "Fix the SIMATIC SD diagnostics for '{path}' before planning an import."
        );
    }
    Ok(())
}

fn mappings<'a>(value: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    value[key]
        .as_object()
        .into_iter()
        .flat_map(|m| m.values())
        .filter(|v| v.is_object())
}

fn nested_groups(screen: &Value) -> bool {
    mappings(screen, "Layers")
        .flat_map(|layer| mappings(layer, "Items"))
        .filter(|item| item["ObjectType"] == "HmiGroup")
        .any(|group| mappings(group, "Items").any(|child| child["ObjectType"] == "HmiGroup"))
}

fn responsive(screen: &Value) -> bool {
    let mut todo = vec![screen];
    while let Some(node) = todo.pop() {
        match node {
            Value::Object(map) => {
                if node["ObjectType"] == "HmiGridContainer" {
                    return true;
                }
                todo.extend(map.values());
            }
            Value::Array(values) => todo.extend(values),
            _ => {}
        }
    }
    false
}

fn screen_stamp(workspace: &Workspace, path: &str, companions: &Companions) -> Result<ScreenStamp> {
    let invalid = || format!("Screen '{path}' is not a named SIMATIC SD screen package.");
    let (bytes, document) = workspace.import_file(path).with_context(invalid)?;
    let (name, root) = document["Screens"]
        .as_object()
        .filter(|entries| entries.len() == 1 && path.ends_with(SCREEN_SUFFIX))
        .and_then(|entries| entries.iter().next())
        .filter(|(name, root)| !name.is_empty() && root["ObjectType"] == "HmiScreen")
        .with_context(invalid)?;

    if let Some(modules) = root["ScriptModules"].as_object() {
        for (module, node) in modules {
            let companion = match module.as_str() {
                "VirtualEventModule" => companions[2].as_deref(),
                "VirtualTriggerModule" => companions[3].as_deref(),
                _ => None,
            };
            ensure!(
                companion.is_some_and(|p| node["ScriptFile"].as_str() == p.rsplit('/').next()),
                "Screen '{path}' declares a script file that does not match its packaged module."
            );
        }
    }

    let names = package_paths(path);
    let digest = |index: usize| -> Result<Option<String>> {
        let Some(file) = &companions[index] else {
            return Ok(None);
        };
        ensure!(
            file == &names[index + 1],
            "A companion for screen '{path}' has the wrong filename."
        );
        let (bytes, _) = workspace.import_file(file).with_context(invalid)?;
        Ok(Some(sha256_hex(bytes)))
    };
    Ok(ScreenStamp {
        name: name.clone(),
        source_path: path.into(),
        files: FileHashes {
            screen: sha256_hex(bytes),
            text_library: digest(0)?,
            font_library: digest(1)?,
            event_module: digest(2)?,
            trigger_module: digest(3)?,
        },
        has_known_unexported_content: responsive(root),
        has_nested_groups: nested_groups(root),
    })
}

fn choose<'a>(inputs: &Inputs<'a>, selectors: &[String]) -> Result<Vec<&'a Screen>> {
    let chosen: Vec<_> = if selectors.is_empty() {
        inputs.project.screens().iter().collect()
    } else {
        selectors
            .iter()
            .map(|s| inputs.project.screen(s))
            .collect::<Result<_>>()?
    };
    let matching: Vec<_> = chosen
        .into_iter()
        .filter(|screen| {
            let owner = device_of(&screen.source_path);
            owner == Some(inputs.device) || (screen.draft && owner == Some("."))
        })
        .collect();
    ensure!(
        selectors.is_empty() || matching.len() == selectors.len(),
        "A requested screen belongs to a different device from the target."
    );
    Ok(matching)
}

fn check_manifest(inputs: &Inputs<'_>, edited: &ScreenStamp) -> Result<()> {
    for version in edited.package_files() {
        let path = format!("source/{}", version.path);
        ensure!(
            inputs.project.sources().contains(&path) == version.sha256.is_some()
                && (version.sha256.is_some() || !inputs.project.resolve(&path)?.try_exists()?),
            "The retained VCI package for '{}' does not match the project manifest.",
            edited.name
        );
    }
    Ok(())
}

fn check_baseline(inputs: &Inputs<'_>, before: &ScreenStamp) -> Result<()> {
    for version in before.package_files() {
        let recorded = inputs.originals.get(&format!("source/{}", version.path));
        let unchanged = match (recorded, version.sha256) {
            (Some(expected), Some(actual)) => expected.eq_ignore_ascii_case(&actual),
            (None, None) => true,
            _ => false,
        };
        ensure!(
            unchanged,
            "The captured baseline for '{}' was modified.",
            version.path
        );
    }
    Ok(())
}

pub(super) fn candidates(
    inputs: &Inputs<'_>,
    selectors: &[String],
) -> Result<(Vec<Candidate>, Vec<ScreenStamp>)> {
    let targets = target_packages(inputs.target, inputs.device)?;
    let chosen = choose(inputs, selectors)?;
    let paths: BTreeSet<_> = chosen
        .iter()
        .map(|screen| screen.source_path.as_str())
        .collect();
    let mut current: Vec<_> = inputs
        .current
        .import_packages()
        .filter(|(path, _, _)| paths.contains(*path))
        .map(|(path, _, companions)| (path, companions))
        .collect();
    current.sort_unstable_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
    check_diagnostics(inputs.current, &current)?;
    let current: BTreeMap<_, _> = current.into_iter().collect();
    let previous: BTreeMap<_, _> = inputs
        .baseline
        .into_iter()
        .flat_map(|workspace| {
            workspace
                .import_packages()
                .map(move |(path, _, companions)| (path, (workspace, companions)))
        })
        .collect();

    let mut seen = BTreeSet::new();
    let mut rows = Vec::new();
    for screen in chosen {
        let path = screen.source_path.as_str();
        let package = current.get(path).with_context(|| {
            format!("The retained package for '{}' cannot be read.", screen.name)
        })?;
        let mut edited = screen_stamp(inputs.current, path, package)?;
        ensure!(
            edited.name == screen.name,
            "The retained screen '{path}' does not match its saved viewer name."
        );
        check_manifest(inputs, &edited)?;
        let baseline = if screen.draft {
            if inputs.device != "." && device_of(path) == Some(".") {
                edited.source_path = format!("{}/{path}", inputs.device);
            }
            None
        } else {
            let (workspace, companions) = previous.get(path).with_context(|| {
                format!("The captured baseline for '{}' is missing.", edited.name)
            })?;
            let before = screen_stamp(workspace, path, companions)?;
            check_baseline(inputs, &before)?;
            if selectors.is_empty() && before.files == edited.files {
                continue;
            }
            Some(before)
        };
        ensure!(
            seen.insert(edited.source_path.clone()),
            "The plan has two packages for '{}'.",
            edited.source_path
        );
        rows.push(Candidate { edited, baseline });
    }

    let stamps = targets
        .into_iter()
        .map(|(path, companions)| screen_stamp(inputs.target, path, companions))
        .collect::<Result<_>>()?;
    Ok((rows, stamps))
}
