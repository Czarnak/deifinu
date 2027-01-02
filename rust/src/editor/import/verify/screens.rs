//! Compare a direct screen pair or the exact packages named by an approved plan.
//! Scripts are parsed by the semantic comparator and never executed.
use super::super::model::{FileVersion, ScreenPlan};
use super::{diagnostic, read_file};
use crate::editor::{SCREEN_SUFFIX, paths, readiness::package_paths};
use crate::{edits, hash::sha256_hex, ordinal_path_key, vci::Workspace};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::path::Path;
use unicode_normalization::UnicodeNormalization;

#[cfg(test)]
mod tests;

const ROLES: [&str; 5] = [
    "source",
    "textLibrary",
    "fontLibrary",
    "eventModule",
    "triggerModule",
];
const PAIR_LIMIT: usize = 64 * 1024 * 1024;
const INVALID_RESULT: &str = "The screen comparison returned an invalid result.";

fn decode(bytes: &[u8], remaining: &mut usize) -> Result<Value> {
    let bytes = bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes);
    *remaining = remaining
        .checked_sub(bytes.len())
        .context("The screen comparison exceeds the 64 MiB verification input limit.")?;
    Ok(Value::String(
        std::str::from_utf8(bytes)
            .map_err(|error| super::decoding_error(bytes, error))?
            .to_owned(),
    ))
}

fn stem(path: &str) -> &str {
    // All callers have already selected the screen suffix, case-insensitively.
    let name = path.rsplit('/').next().unwrap_or(path);
    name.get(..name.len().saturating_sub(SCREEN_SUFFIX.len()))
        .unwrap_or(name)
}

fn direct_package(path: &Path, required: bool, remaining: &mut usize) -> Result<Value> {
    let Some(bytes) = read_file(path, required)? else {
        return Ok(Value::Null);
    };
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .context("Missing screen name.")?;
    ensure!(
        name.to_ascii_lowercase().ends_with(SCREEN_SUFFIX),
        "Choose a .screen.hmi.yml file."
    );
    let mut files = json!({"sourceStem":stem(name)});
    files["source"] = decode(&bytes, remaining)?;
    drop(bytes);
    for (role, file) in ROLES.into_iter().zip(package_paths(name)).skip(1) {
        let companion = paths::absolute(&path.with_file_name(file))?;
        if let Some(data) = read_file(&companion, false)? {
            files[role] = decode(&data, remaining)?;
        }
    }
    Ok(files)
}

pub(super) fn direct(expected: &Path, actual: &Path) -> Result<(Value, Vec<Value>)> {
    let expected = paths::absolute(expected)?;
    let actual = paths::absolute(actual)?;
    let source = expected
        .file_name()
        .and_then(|s| s.to_str())
        .context("Missing screen name.")?;
    let mut remaining = PAIR_LIMIT;
    let before = direct_package(&expected, true, &mut remaining)?;
    let after = direct_package(&actual, false, &mut remaining)?;
    Ok(semantic(before, after, source, None))
}

fn semantic(
    before: Value,
    after: Value,
    path: &str,
    approved: Option<&str>,
) -> (Value, Vec<Value>) {
    // Move the documents into the request without cloning up to 64 MiB of text.
    let mut request = json!({});
    request["expected"] = before;
    request["actual"] = after;
    let result = edits::verify_screen(&request).and_then(|result| {
        let screen = result["screen"].as_str();
        let issues = result["differences"].as_array().context(INVALID_RESULT)?;
        ensure!(
            result["equal"] == issues.is_empty()
                && (!issues.is_empty() || screen.is_some_and(|s| !s.trim().is_empty()))
                && approved.zip(screen).is_none_or(|(a, b)| a == b),
            INVALID_RESULT
        );
        let name = approved.or(screen);
        let mut diagnostics = Vec::with_capacity(issues.len());
        for issue in issues {
            let code = issue["code"].as_str().context(INVALID_RESULT)?;
            let message = issue["message"].as_str().context(INVALID_RESULT)?;
            ensure!(
                !code.trim().is_empty() && !message.trim().is_empty(),
                INVALID_RESULT
            );
            let mut item = diagnostic(code, message, name, Some(path));
            for field in ["path", "item", "property", "language", "expected", "actual"] {
                item[field] = issue[field].clone();
            }
            diagnostics.push(item);
        }
        Ok((
            json!({"name":name,"sourcePath":path,"equal":issues.is_empty()}),
            diagnostics,
        ))
    });
    result.unwrap_or_else(|error| {
        let issue = diagnostic(
            "screen_compare_failed",
            error.to_string(),
            approved,
            Some(path),
        );
        (
            json!({"name":approved,"sourcePath":path,"equal":false}),
            vec![issue],
        )
    })
}

fn approved_package(root: &Path, versions: &[FileVersion], remaining: &mut usize) -> Result<Value> {
    let mut files = json!({});
    for (role, version) in ROLES.into_iter().zip(versions) {
        let path = paths::resolve(root, &version.path)?;
        let bytes = read_file(&path, false)?;
        let matches = match (bytes.as_deref(), version.sha256.as_deref()) {
            (None, None) => true,
            (Some(data), Some(expected)) => {
                files[role] = decode(data, remaining)?;
                sha256_hex(data).eq_ignore_ascii_case(expected)
            }
            _ => false,
        };
        ensure!(
            matches,
            "The approved package changed or is incomplete at '{}'.",
            version.path
        );
    }
    ensure!(
        files["source"].is_string(),
        "The approved package is missing its screen source."
    );
    files["sourceStem"] = json!(stem(&versions[0].path));
    Ok(files)
}

fn name_key(name: &str) -> String {
    ordinal_path_key(&name.nfc().collect::<String>())
}

fn screen_name<'a>(workspace: &'a Workspace, path: &'a str) -> &'a str {
    workspace
        .import_file(path)
        .and_then(|(_, doc)| doc["Screens"].as_object())
        .filter(|entries| entries.len() == 1)
        .and_then(|entries| entries.iter().next())
        .filter(|(name, root)| !name.is_empty() && root.is_object())
        .map_or_else(|| stem(path), |(name, _)| name.as_str())
}

struct Issue<'a> {
    order: usize,
    path: &'a str,
    code: &'a str,
    message: &'a str,
}

/// Capture the lookup tables once for the complete approved plan. The
/// workspace has already grouped companions under unique primary paths.
pub(super) struct Index<'a> {
    workspace: &'a Workspace,
    by_path: BTreeMap<&'a str, &'a [Option<String>; 4]>,
    by_name: BTreeMap<String, Vec<&'a str>>,
    issues: BTreeMap<String, Vec<Issue<'a>>>,
}

impl<'a> Index<'a> {
    pub(super) fn new(workspace: &'a Workspace, device: &str) -> Self {
        let mut index = Self {
            workspace,
            by_path: BTreeMap::new(),
            by_name: BTreeMap::new(),
            issues: BTreeMap::new(),
        };
        for (path, owner, companions) in workspace.import_packages() {
            if owner == Some(device) {
                index.by_path.insert(path, companions);
                let name = screen_name(workspace, path);
                index.by_name.entry(name_key(name)).or_default().push(path);
            }
        }
        for (order, (path, code, message)) in workspace.readiness_issues().enumerate() {
            index
                .issues
                .entry(ordinal_path_key(path))
                .or_default()
                .push(Issue {
                    order,
                    path,
                    code,
                    message,
                });
        }
        index
    }

    fn diagnostics(&self, versions: &[FileVersion], name: &str) -> Vec<Value> {
        let mut issues: Vec<_> = versions
            .iter()
            .filter_map(|file| self.issues.get(&ordinal_path_key(&file.path)))
            .flatten()
            .collect();
        issues.sort_unstable_by_key(|issue| issue.order);
        issues
            .into_iter()
            .map(|issue| {
                let code = format!("fresh_{}", issue.code.replace('-', "_"));
                diagnostic(&code, issue.message, Some(name), Some(issue.path))
            })
            .collect()
    }

    fn package(
        &self,
        versions: &[FileVersion],
        companions: &[Option<String>; 4],
        name: &str,
        diagnostics: &mut Vec<Value>,
        remaining: &mut usize,
    ) -> Result<Value> {
        let primary = versions[0].path.as_str();
        let mut files = json!({"sourceStem":stem(primary)});
        let paths = std::iter::once(Some(primary)).chain(companions.iter().map(Option::as_deref));
        for ((role, version), file) in ROLES.into_iter().zip(versions).zip(paths) {
            let Some(path) = file else { continue };
            if path != version.path {
                diagnostics.push(diagnostic(
                    "fresh_companion_path_changed",
                    format!("The fresh companion path is '{path}'."),
                    Some(name),
                    Some(&version.path),
                ));
            }
            let (bytes, _) = self
                .workspace
                .import_file(path)
                .context("The fresh export is missing a captured file.")?;
            files[role] = decode(bytes, remaining)?;
        }
        Ok(files)
    }
}

pub(super) fn compare(approved: &Path, row: &ScreenPlan, fresh: &Index<'_>) -> Result<Vec<Value>> {
    let stamp = &row.edited;
    let versions = stamp.package_files();
    let mut remaining = PAIR_LIMIT;
    let expected = approved_package(approved, &versions, &mut remaining)?;
    let mut diagnostics = fresh.diagnostics(&versions, &stamp.name);
    let path = stamp.source_path.as_str();
    let name = stamp.name.as_str();
    let exact = fresh.by_path.get(path);
    let named = fresh
        .by_name
        .get(&name_key(name))
        .map_or(&[][..], Vec::as_slice);
    if named.len() > 1 {
        diagnostics.push(diagnostic(
            "fresh_screen_ambiguous",
            "The fresh target device contains more than one screen with this identity.",
            Some(name),
            Some(path),
        ));
        return Ok(diagnostics);
    }
    if exact.is_none()
        && let [other] = named
    {
        diagnostics.push(diagnostic(
            "fresh_screen_path_changed",
            format!("The fresh export has this screen at '{other}'."),
            Some(name),
            Some(path),
        ));
        return Ok(diagnostics);
    }
    let actual = match exact {
        Some(companions) => fresh.package(
            &versions,
            companions,
            name,
            &mut diagnostics,
            &mut remaining,
        )?,
        None => Value::Null,
    };
    diagnostics.extend(semantic(expected, actual, path, Some(name)).1);
    Ok(diagnostics)
}
