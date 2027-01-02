use super::{Budget, Entry, content_hash, directory, json_file};
use crate::{bundle::validate_faceplate, vci::validate_path};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::Path;
use uuid::Uuid;

pub(super) fn directories(path: &Path) -> Result<Vec<String>> {
    ensure!(directory(path)?, "Faceplate directory is missing.");
    let mut names = Vec::new();
    for child in fs::read_dir(path)? {
        let child = child?;
        if child.file_type()?.is_dir() && directory(&child.path())? {
            names.push(
                child
                    .file_name()
                    .into_string()
                    .map_err(|_| anyhow::anyhow!("Expected UTF-8 filenames."))?,
            );
        }
    }
    names.sort();
    Ok(names)
}

fn graphics(node: &Value, paths: &mut HashSet<String>) -> Result<()> {
    match node {
        Value::Array(items) => {
            for item in items {
                graphics(item, paths)?;
            }
        }
        Value::Object(map) => {
            for (key, value) in map {
                if key == "graphic"
                    && let Some(path) = value.as_str().filter(|s| !s.is_empty())
                {
                    let path = path.replace('\\', "/");
                    ensure!(path.starts_with("graphics/"), "Graphic outside graphics/.");
                    validate_path(&path)?;
                    paths.insert(path);
                } else {
                    graphics(value, paths)?;
                }
            }
        }
        _ => {}
    }
    Ok(())
}

impl Entry {
    pub(super) fn read(
        budget: &mut Budget,
        dir: &Path,
        capture: Option<(&str, &str)>,
        guid: Option<String>,
    ) -> Result<Self> {
        ensure!(directory(dir)?, "Faceplate directory is missing.");
        Self::from_files(|name| budget.read(dir, name), capture, guid)
    }

    fn from_files(
        mut read: impl FnMut(&str) -> Result<Option<Vec<u8>>>,
        capture: Option<(&str, &str)>,
        guid: Option<String>,
    ) -> Result<Self> {
        let (definition, xml) = match capture {
            Some((family, _)) => (format!("{family}.json"), format!("{family}.xml")),
            None => ("definition.json".into(), "decoded.xml".into()),
        };
        let raw = read(&definition)?.context("Required definition is missing.")?;
        let root = json_file(&raw)?;
        validate_faceplate(&root)?;
        let family = root["type"].as_str().unwrap();
        let version = root["version"].as_str().unwrap();
        let token = format!("{family}_V_{}", version.replace('.', "_"));
        ensure!(
            !family.trim().is_empty() && root["compiledName"] == token,
            "Expected a type, version and matching compiled token."
        );
        if let Some(expected) = capture {
            ensure!(
                expected == (family, version),
                "Definition identity does not match its capture directory."
            );
        }
        let mut files = BTreeMap::new();
        let decoded = read(&xml)?;
        let mut paths = HashSet::new();
        graphics(&root, &mut paths)?;
        let mut paths: Vec<_> = paths.into_iter().collect();
        paths.sort_unstable_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        let mut unique = HashSet::new();
        let mut missing = vec![];
        for path in paths {
            ensure!(
                unique.insert(path.to_lowercase()),
                "Faceplate graphic paths differ only by case."
            );
            if let Some(bytes) = read(&path)? {
                files.insert(path, bytes);
            } else {
                missing.push(path);
            }
        }
        let hash = content_hash(&raw, &files)?;
        files.insert("definition.json".into(), raw);
        if let Some(xml) = decoded {
            files.insert("decoded.xml".into(), xml);
        }
        let metadata = json!({"type":family,"version":version,"containedType":token,"contentHash":hash,"versionGuid":guid});
        Ok(Entry {
            metadata,
            files,
            missing,
        })
    }
}

fn version_guid(metadata: &Value, version: &str) -> Option<String> {
    let mut candidates = metadata["versions"]
        .as_array()?
        .iter()
        .filter(|v| v["versionNumber"] == version);
    let guid = Uuid::parse_str(candidates.next()?["Guid"].as_str()?).ok()?;
    candidates.next().is_none().then(|| guid.to_string())
}

fn diagnostic(path: &str, message: impl ToString) -> Value {
    json!({"path":path,"message":message.to_string(),"code":"capture-error","containedType":null,"severity":0})
}

pub(super) fn capture(root: &Path) -> Result<(Vec<Entry>, Vec<Value>)> {
    let mut entries = Vec::new();
    let mut diagnostics = Vec::new();
    let mut budget = Budget::new();
    for family in directories(root)? {
        let path = root.join(&family);
        let versions = directories(&path)?;
        if !versions.iter().any(|name| name.starts_with('v')) {
            continue;
        }
        let metadata = match budget
            .read(&path, "_type.json")
            .and_then(|bytes| bytes.map(|bytes| json_file(&bytes)).transpose())
        {
            Ok(Some(value)) if value["name"] == family => value,
            Ok(None) => Value::Null,
            _ => {
                diagnostics.push(diagnostic(
                    &format!("{family}/_type.json"),
                    "Invalid faceplate library metadata.",
                ));
                Value::Null
            }
        };
        for folder in versions {
            let Some(version) = folder.strip_prefix('v') else {
                continue;
            };
            let relative = format!("{family}/{folder}");
            let guid = version_guid(&metadata, version);
            match Entry::read(
                &mut budget,
                &path.join(&folder),
                Some((&family, version)),
                guid,
            ) {
                Ok(entry) => {
                    for missing in &entry.missing {
                        diagnostics.push(diagnostic(
                            &relative,
                            format!("Declared graphic is missing: {missing}"),
                        ));
                    }
                    entries.push(entry);
                }
                Err(error) => diagnostics.push(diagnostic(&relative, error)),
            }
        }
    }
    if entries.is_empty() && diagnostics.is_empty() {
        diagnostics.push(diagnostic(".", "No decoded faceplate versions were found."));
    }
    Ok((entries, diagnostics))
}

/// Reuse the decoded-directory validation without materializing retained
/// scripts or project files in a temporary directory.
pub(super) fn from_saved(
    saved: &crate::rdf::Saved,
    types: &[String],
    evidence: &mut Vec<Value>,
) -> Result<(Vec<Entry>, Vec<Value>)> {
    let captured = saved.capture_with_evidence(types)?;
    let mut files = captured.files;
    let mut entries = Vec::new();
    let definitions: Vec<_> = files
        .keys()
        .filter(|p| p.ends_with(".json"))
        .cloned()
        .collect();
    for path in definitions {
        let parts = path.split('/').collect::<Vec<_>>();
        let [family, folder, definition] = parts.as_slice() else {
            anyhow::bail!("Unexpected compiled definition layout.")
        };
        let version = folder
            .strip_prefix('v')
            .context("Expected a versioned capture.")?;
        ensure!(
            *definition == format!("{family}.json"),
            "Inconsistent compiled definition name."
        );
        let entry = Entry::from_files(
            |name| Ok(files.remove(&format!("{family}/{folder}/{name}"))),
            Some((family, version)),
            None,
        )?;
        ensure!(
            entry.missing.is_empty(),
            "Missing compiled graphic for {family}."
        );
        entries.push(entry);
    }
    ensure!(
        files.is_empty(),
        "Unreferenced file in captured definitions."
    );
    *evidence = captured.evidence;
    Ok((entries, captured.diagnostics))
}
