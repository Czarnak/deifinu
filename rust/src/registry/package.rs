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
    names.sort_unstable_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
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
                    ensure!(
                        path.starts_with("graphics/"),
                        "A decoded graphic reference is outside graphics/."
                    );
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
        Self::from_files(|name| budget.read(dir, name), capture, guid, true)
    }

    // The managed registry can list older definitions that predate the
    // current viewer schema. Keep identity, path and hash checks in effect.
    pub(super) fn read_stored(
        budget: &mut Budget,
        dir: &Path,
        guid: Option<String>,
    ) -> Result<Self> {
        ensure!(directory(dir)?, "Faceplate directory is missing.");
        Self::from_files(|name| budget.read(dir, name), None, guid, false)
    }

    fn from_files(
        mut read: impl FnMut(&str) -> Result<Option<Vec<u8>>>,
        capture: Option<(&str, &str)>,
        guid: Option<String>,
        require_viewer: bool,
    ) -> Result<Self> {
        let (definition, xml) = match capture {
            Some((family, _)) => (format!("{family}.json"), format!("{family}.xml")),
            None => ("definition.json".into(), "decoded.xml".into()),
        };
        let raw = read(&definition)?.context("Required faceplate file is missing.")?;
        let root = json_file(&raw)?;
        let family = root["type"].as_str().unwrap_or_default();
        let version = root["version"].as_str().unwrap_or_default();
        let token = format!("{family}_V_{}", version.replace('.', "_"));
        ensure!(
            !family.trim().is_empty()
                && (2..=4).contains(&version.split('.').count())
                && version
                    .split('.')
                    .all(|part| !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()))
                && root["compiledName"] == token,
            "Definition lacks an exact type, version and matching compiled token."
        );
        if require_viewer {
            validate_faceplate(&root)?;
        }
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
        ensure!(
            paths
                .iter()
                .all(|path| unique.insert(crate::ordinal_path_key(path))),
            "Faceplate references graphic paths that differ only by case."
        );
        let mut missing = vec![];
        for path in paths {
            ensure!(
                !path.chars().any(char::is_control) && validate_path(&path).is_ok(),
                "Faceplate file has an unsafe relative path."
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
            outcome => {
                diagnostics.push(diagnostic(
                    &format!("{family}/_type.json"),
                    match outcome {
                        Err(error) => error.to_string(),
                        Ok(_) => {
                            "Library metadata identity does not match its capture directory.".into()
                        }
                    },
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
    // The managed review binds capture order, which can differ from path order.
    let mut entries = Vec::with_capacity(captured.definitions.len());
    for path in captured.definitions {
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
            true,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invalid_definitions_report_schema_location_without_echoing_script_source() {
        let definition = json!({
            "type":"Valve","version":"1.0","compiledName":"Valve_V_1_0",
            "scriptModules":{"code":"do not echo this script"}
        });
        assert_eq!(
            validate_faceplate(&definition).unwrap_err().to_string(),
            "Faceplate definition scriptModules must have JSON type array."
        );
    }

    #[test]
    fn older_stored_definitions_can_be_listed_but_new_captures_require_viewer_schema() -> Result<()>
    {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("definition.json");
        fs::write(
            &path,
            br#"{"type":"Valve","version":"1.0","compiledName":"Valve_V_1_0","screenItems":{}}"#,
        )?;
        Entry::read_stored(&mut Budget::new(), dir.path(), None)?;
        assert!(Entry::read(&mut Budget::new(), dir.path(), None, None).is_err());
        fs::write(
            path,
            br#"{"type":"Valve","version":"1.0","compiledName":"Valve_V_2_0"}"#,
        )?;
        assert!(Entry::read_stored(&mut Budget::new(), dir.path(), None).is_err());
        Ok(())
    }

    #[test]
    fn unsafe_and_case_ambiguous_names_fail_before_reading_any_graphic() {
        for paths in [
            vec!["graphics/Σ.png", "graphics/ς.png"],
            vec!["graphics/a\u{7f}.png"],
            vec!["graphics/a\u{86}.png"],
        ] {
            let items: Vec<_> = paths.iter().map(|path| json!({"graphic":path})).collect();
            let definition = json!({"type":"Valve","version":"1.0","compiledName":"Valve_V_1_0","screenItems":items});
            let entry = Entry::from_files(
                |name| match name {
                    "definition.json" => Ok(Some(serde_json::to_vec(&definition)?)),
                    "decoded.xml" => Ok(None),
                    _ => panic!("read unsafe graphic {name}"),
                },
                None,
                None,
                true,
            );
            assert!(entry.is_err());
        }
        assert_ne!(crate::ordinal_path_key("ß"), crate::ordinal_path_key("SS"));
    }

    #[test]
    fn decoded_import_reports_invalid_versions_without_hiding_valid_entries() -> Result<()> {
        let root = tempfile::tempdir()?;
        let family = root.path().join("Valve");
        for folder in ["v1.0", "v2.0", "v3.0", "v4.0", "v5.0"] {
            fs::create_dir_all(family.join(folder))?;
        }
        fs::write(family.join("_type.json"), r#"{"name":"Other"}"#)?;
        for (version, items) in [
            ("1.0", json!([])),
            (
                "2.0",
                json!([{"graphic":"graphics/A.png"},{"graphic":"graphics/a.png"}]),
            ),
            ("3.0", json!([{"graphic":"outside.png"}])),
            ("4.0", json!([])),
        ] {
            let token = if version == "4.0" {
                "Valve_V_4".to_owned()
            } else {
                format!("Valve_V_{}", version.replace('.', "_"))
            };
            fs::write(
                family.join(format!("v{version}/Valve.json")),
                json!({"type":"Valve","version":version,"compiledName": token,"screenItems":items})
                    .to_string(),
            )?;
        }
        let (entries, issues) = capture(root.path())?;
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].metadata["containedType"], "Valve_V_1_0");
        assert_eq!(
            issues,
            [
                diagnostic(
                    "Valve/_type.json",
                    "Library metadata identity does not match its capture directory."
                ),
                diagnostic(
                    "Valve/v2.0",
                    "Faceplate references graphic paths that differ only by case."
                ),
                diagnostic(
                    "Valve/v3.0",
                    "A decoded graphic reference is outside graphics/."
                ),
                diagnostic(
                    "Valve/v4.0",
                    "Definition lacks an exact type, version and matching compiled token."
                ),
                diagnostic("Valve/v5.0", "Required faceplate file is missing."),
            ]
        );
        Ok(())
    }
}
