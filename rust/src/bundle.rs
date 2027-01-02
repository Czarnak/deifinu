//! Offline bundles. Archive entries are never extracted to disk. All lookups
//! during rendering use this immutable snapshot, including nested graphics.
#[cfg(test)]
mod list_tests;
mod lists;
pub mod tags;
use anyhow::{Context, Result, ensure};
pub use lists::ResourceLists;
pub(crate) use lists::integer_value;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::LazyLock;

pub type Files = BTreeMap<String, Vec<u8>>;
const MIB: usize = 1024 * 1024;
const MAX_FILE: usize = 32 * MIB;
const MAX_TOTAL: usize = 128 * MIB;
const MAX_ENTRIES: usize = 8192;

// Bound central directory allocation before opening the archive. The ZIP
// reader collapses identical filenames, so verify the count again afterwards.
fn archive_count(file: &mut File) -> Result<usize> {
    use std::io::{Seek, SeekFrom};
    let size = file.metadata()?.len();
    ensure!(
        (22..=MAX_TOTAL as u64).contains(&size),
        "ZIP bundle must be at most 128 MiB"
    );
    let mut tail = vec![0; size.min(22 + 65535) as usize];
    file.seek(SeekFrom::End(-(tail.len() as i64)))?;
    file.read_exact(&mut tail)?;
    let end = tail
        .windows(22)
        .enumerate()
        .rev()
        .find_map(|(i, record)| {
            let comment = u16::from_le_bytes([record[20], record[21]]) as usize;
            (record[..4] == *b"PK\x05\x06" && i + 22 + comment == tail.len()).then_some(record)
        })
        .context("Incomplete ZIP directory")?;
    let count = u16::from_le_bytes([end[10], end[11]]) as usize;
    let length = u32::from_le_bytes(end[12..16].try_into()?) as usize;
    let offset = u32::from_le_bytes(end[16..20].try_into()?) as usize;
    ensure!(
        end[4..8] == [0; 4]
            && end[8..10] == end[10..12]
            && count <= MAX_ENTRIES
            && length <= 16 * MIB
            && offset.checked_add(length)
                == Some(size as usize - 22 - u16::from_le_bytes([end[20], end[21]]) as usize),
        "Unsupported or oversized ZIP directory"
    );
    Ok(count)
}

fn read_files(root: &Path) -> Result<Files> {
    let mut files = Files::new();
    let mut names = HashSet::new();
    let mut remaining = MAX_TOTAL;
    let mut add = |name: String, reader: &mut dyn Read, length: u64| -> Result<()> {
        crate::vci::validate_path(&name)?;
        ensure!(files.len() < MAX_ENTRIES, "Too many bundle entries");
        ensure!(
            names.insert(crate::ordinal_path_key(&name)),
            "Duplicate path {name}"
        );
        let limit = remaining.min(MAX_FILE);
        ensure!(length <= limit as u64, "Size limit exceeded at {name}");
        let mut data = Vec::new();
        reader.take(limit as u64 + 1).read_to_end(&mut data)?;
        ensure!(
            data.len() as u64 == length,
            "Incomplete or changed file {name}"
        );
        remaining -= data.len();
        files.insert(name, data);
        Ok(())
    };
    if root.is_dir() {
        let mut stack = vec![root.to_owned()];
        let mut directory_count = 0;
        while let Some(dir) = stack.pop() {
            for item in fs::read_dir(dir)? {
                let item = item?;
                let path = item.path();
                let kind = item.file_type()?;
                ensure!(
                    kind.is_file() || kind.is_dir(),
                    "Unsupported link or special file"
                );
                let relative = path.strip_prefix(root)?;
                if relative == Path::new(".editor") {
                    continue;
                }
                #[cfg(windows)]
                {
                    use std::os::windows::fs::MetadataExt;
                    ensure!(
                        item.metadata()?.file_attributes() & 0x400 == 0,
                        "Unsupported reparse point"
                    );
                }
                if kind.is_dir() {
                    directory_count += 1;
                    ensure!(
                        directory_count <= MAX_ENTRIES,
                        "Too many bundle directories"
                    );
                    stack.push(path);
                    continue;
                }
                let name = relative
                    .to_str()
                    .context("Expected UTF-8 path")?
                    .replace(std::path::MAIN_SEPARATOR, "/");
                add(name, &mut File::open(&path)?, item.metadata()?.len())?;
            }
        }
    } else {
        let mut file = File::open(root)?;
        let count = archive_count(&mut file)?;
        let mut archive = zip::ZipArchive::new(file)?;
        ensure!(
            archive.len() == count,
            "Duplicate or inconsistent ZIP directory entries"
        );
        for i in 0..archive.len() {
            let mut entry = archive.by_index(i)?;
            ensure!(
                !entry.is_symlink() && !entry.encrypted(),
                "Unsupported ZIP entry"
            );
            let name = std::str::from_utf8(entry.name_raw())?.to_owned();
            if entry.is_dir() {
                crate::vci::validate_path(name.trim_end_matches('/'))?;
                continue;
            }
            let size = entry.size();
            add(name, &mut entry, size)?;
        }
    }
    Ok(files)
}

// Keep all schema resolution offline, including relative $refs.
macro_rules! schema {
    ($name:literal) => {{
        static SCHEMA: LazyLock<jsonschema::Validator> = LazyLock::new(|| {
            let common: Value =
                serde_json::from_str(include_str!("../../schema/common.schema.json")).unwrap();
            let root: Value = serde_json::from_str(include_str!(concat!(
                "../../schema/",
                $name,
                ".schema.json"
            )))
            .unwrap();
            let common_id = common["$id"].as_str().unwrap().to_owned();
            let registry = jsonschema::Registry::new()
                .add(common_id, jsonschema::Resource::from_contents(common))
                .expect("Invalid embedded common schema")
                .prepare()
                .expect("Invalid embedded schema registry");
            jsonschema::options()
                .offline()
                .should_validate_formats(true)
                .with_registry(&registry)
                .build(&root)
                .expect("Invalid embedded schema")
        });
        &*SCHEMA
    }};
}

pub fn validate_faceplate(value: &Value) -> Result<()> {
    use jsonschema::error::{TypeKind, ValidationErrorKind};
    schema!("faceplate-definition")
        .validate(value)
        .map_err(|e| {
            // A schema error's Display includes the offending value, which
            // can be an entire retained script or a large nested definition.
            let mut field = String::new();
            for part in e.instance_path().as_str().split('/').skip(1) {
                if part.len() > 80 || field.len() > 160 || part.chars().any(char::is_control) {
                    field.push_str("...");
                    break;
                }
                if !part.is_empty() && part.bytes().all(|b| b.is_ascii_digit()) {
                    field.push_str(&format!("[{part}]"));
                } else {
                    if !field.is_empty() {
                        field.push('.');
                    }
                    field.push_str(&part.replace("~1", "/").replace("~0", "~"));
                }
            }
            match e.kind() {
                ValidationErrorKind::Type {
                    kind: TypeKind::Single(expected),
                } => {
                    anyhow::anyhow!("Faceplate definition {field} must have JSON type {expected}.")
                }
                _ if field.is_empty() => anyhow::anyhow!("Invalid faceplate definition."),
                _ => anyhow::anyhow!("Invalid faceplate definition at {field}."),
            }
        })
}

#[derive(Default)]
pub struct Document {
    pub manifest: Value,
    pub screens: Vec<Value>,
    pub scenarios: Vec<Value>,
    pub lists: ResourceLists,
    pub start: BTreeMap<String, Value>,
    pub graphics: BTreeMap<String, String>,
    pub definitions: BTreeMap<String, Value>,
    pub libraries: BTreeMap<String, Value>,
    pub warnings: Vec<String>,
    pub files: Files,
}

pub fn array(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}

// A JavaScript Number cannot represent every 64-bit HMI integer.
// Keep those values as decimal strings across initialization and snapshots.
fn portable_integer(n: i128) -> Value {
    if (-9_007_199_254_740_991..=9_007_199_254_740_991).contains(&n) {
        Value::from(n as i64)
    } else {
        Value::String(n.to_string())
    }
}

fn scenario_value(value: &Value) -> Value {
    if let Some(number) = value
        .as_i64()
        .map(i128::from)
        .or_else(|| value.as_u64().map(i128::from))
    {
        portable_integer(number)
    } else {
        value.clone()
    }
}

pub(crate) fn starting_value(tag: &Value) -> Value {
    let data_type = tag["DataType"]
        .as_str()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    let kind = data_type
        .strip_prefix("chromdatatype_")
        .unwrap_or(&data_type);
    let initial = tag
        .get("InitialValue")
        .filter(|v| !v.is_null())
        .unwrap_or(&tag["StartValue"]);
    let text = initial.as_str().unwrap_or("");
    if matches!(
        kind.split('[').next(),
        Some("string" | "wstring" | "char" | "wchar")
    ) {
        return if initial.is_boolean() || initial.is_number() {
            Value::String(initial.to_string())
        } else {
            Value::String(text.to_owned())
        };
    }
    if initial.is_null() {
        return if kind == "bool" {
            json!(false)
        } else {
            json!(0)
        };
    }
    if kind == "bool" {
        return match text.trim().to_ascii_lowercase().as_str() {
            "true" | "1" => json!(true),
            "false" | "0" => json!(false),
            _ if initial == 1 || initial == true => json!(true),
            _ if initial == 0 || initial == false => json!(false),
            _ => initial.clone(),
        };
    }
    if !matches!(kind, "real" | "lreal")
        && let Some(n) = integer_value(initial)
    {
        return portable_integer(n);
    }
    if initial.is_number() {
        return initial.clone();
    }
    if let Ok(n) = text.trim().parse::<f64>()
        && n.is_finite()
    {
        return json!(n);
    }
    // A malformed captured value remains visible for diagnostics. Replacing
    // it with a plausible zero would silently change subsequent simulation.
    initial.clone()
}

impl Document {
    pub fn open(path: &Path) -> Result<Self> {
        Ok(Self::open_with_project(path)?.0)
    }

    pub fn open_with_project(path: &Path) -> Result<(Self, Option<crate::editor::Project>)> {
        // A save can be interrupted between backing up project.json and
        // publishing its replacement. Let the locked editor recover first.
        if path.is_dir()
            && (path.join(".editor/project.json").try_exists()?
                || path.join(".editor/transaction/pending.json").try_exists()?)
        {
            let project = crate::editor::Project::open(path)?;
            return Ok((Self::from_project(&project)?, Some(project)));
        }
        Ok((Self::from_files(read_files(path)?)?, None))
    }

    /// Use exactly the file versions on which a subsequent save will be based.
    pub fn from_project(project: &crate::editor::Project) -> Result<Self> {
        let mut files = Files::new();
        let mut remaining = MAX_TOTAL;
        for (path, version) in project.files() {
            if path.starts_with(".editor/") {
                continue;
            }
            ensure!(
                files.len() < MAX_ENTRIES && version.size <= remaining.min(MAX_FILE) as u64,
                "Project exceeds bundle limits at {path}"
            );
            let data = project.read(path)?;
            remaining -= data.len();
            files.insert(path.clone(), data);
        }
        Self::from_files(files)
    }

    pub fn from_files(mut files: Files) -> Result<Self> {
        let mut roots: Vec<_> = files
            .keys()
            .filter(|p| *p == "bundle.json" || p.ends_with("/bundle.json"))
            .collect();
        roots.sort_by_key(|s| s.matches('/').count());
        let first = *roots.first().context("No bundle.json in selection")?;
        ensure!(
            roots
                .get(1)
                .is_none_or(|s| s.matches('/').count() > first.matches('/').count()),
            "Multiple bundles in selection"
        );
        let prefix = first.strip_suffix("bundle.json").unwrap().to_owned();
        if !prefix.is_empty() {
            files = files
                .into_iter()
                .filter_map(|(k, v)| Some((k.strip_prefix(&prefix)?.to_owned(), v)))
                .collect();
        }
        let get = |path: &str| -> Result<&[u8]> {
            crate::vci::validate_path(path)?;
            Ok(files.get(path).with_context(|| format!("Missing {path}"))?)
        };
        let mut budget = 64 * MIB;
        let mut read = |path: &str, validator: &jsonschema::Validator| -> Result<Value> {
            let bytes = get(path)?;
            ensure!(
                bytes.len() <= budget.min(16 * MIB),
                "JSON size limit exceeded at {path}"
            );
            if path != "bundle.json" {
                budget -= bytes.len();
            }
            let value =
                serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes))
                    .with_context(|| path.to_owned())?;
            validator
                .validate(&value)
                .map_err(|e| anyhow::anyhow!("Invalid {path} at {}: {e}", e.instance_path()))?;
            Ok(value)
        };
        let manifest = read("bundle.json", schema!("bundle"))?;
        let contents = &manifest["contents"];
        let mut doc = Self::default();
        for path in array(&contents["screens"]) {
            let path = path.as_str().context("Expected screen path")?;
            if manifest["schemaVersion"] == "0.1" {
                get(path)?;
                continue;
            }
            let screen = read(path, schema!("screen-view"))?;
            for issue in array(&screen["diagnostics"]) {
                doc.warnings.push(format!(
                    "{} • {}",
                    screen["name"],
                    issue.as_str().unwrap_or_default()
                ));
            }
            doc.screens.push(screen);
        }
        for path in array(&contents["scenarios"]) {
            doc.scenarios
                .push(read(path.as_str().unwrap(), schema!("scenario"))?);
        }
        if let Some(path) = contents["inventory"].as_str() {
            let inventory = read(path, schema!("inventory-report"))?;
            for issue in array(&inventory["diagnostics"]) {
                doc.warnings.push(
                    issue["message"]
                        .as_str()
                        .unwrap_or("Inventory issue")
                        .into(),
                );
            }
        }
        if let Some(path) = contents["lists"].as_str() {
            doc.lists = read(path, schema!("lists"))?.into();
        }
        if let Some(path) = contents["graphics"].as_str() {
            let graphics = read(path, schema!("graphics"))?;
            // A generated alias belongs only to an unnamed image. Resolve
            // collisions before exposing any paths to the renderer or editor.
            let mut candidates = BTreeMap::new();
            for item in array(&graphics["graphics"]) {
                let key = item["file"].as_str().unwrap();
                let asset = get(key)?;
                ensure!(
                    item["bytes"] == asset.len()
                        && item["sha256"].as_str().is_some_and(
                            |hash| hash.eq_ignore_ascii_case(&crate::hash::sha256_hex(asset))
                        ),
                    "Graphic integrity check failed for {key}"
                );
                let name = item["name"]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("graphic-{}", item["id"]));
                candidates
                    .entry(name)
                    .and_modify(|slot| *slot = None)
                    .or_insert(Some(item));
            }
            for issue in array(&graphics["diagnostics"]) {
                doc.warnings
                    .push(issue["message"].as_str().unwrap_or("Graphic issue").into());
                let Some(name) = issue["name"].as_str() else {
                    continue;
                };
                let Some(Some(item)) = candidates.get(name) else {
                    continue;
                };
                let id = &issue["id"];
                let blocked = match issue["code"].as_str() {
                    Some("graphic-name-conflict") => {
                        item["name"].is_null() || id.is_null() || id == &item["id"]
                    }
                    Some(
                        "invalid-graphic"
                        | "unsupported-graphic"
                        | "unsupported-image-locale"
                        | "graphic-reference-unreadable",
                    ) => !id.is_null(),
                    _ => false,
                };
                if blocked {
                    candidates.remove(name);
                }
            }
            for (name, entry) in candidates {
                if let Some(item) = entry {
                    doc.graphics
                        .insert(name, item["file"].as_str().unwrap().into());
                } else {
                    doc.warnings.push(format!(
                        "GraphicCollection.{name} identifies more than one graphic in this bundle."
                    ));
                }
            }
        }
        for fp in array(&contents["faceplates"]) {
            let path = fp["path"].as_str().unwrap();
            ensure!(
                !doc.definitions.contains_key(path),
                "Repeated faceplate definition {path}"
            );
            let definition = read(path, schema!("faceplate-definition"))?;
            for file in array(&fp["files"]) {
                get(file.as_str().unwrap())?;
            }
            doc.definitions.insert(path.into(), definition);
        }
        let refs: BTreeMap<_, _> = array(&contents["faceplates"])
            .iter()
            .map(|fp| (fp["path"].as_str().unwrap(), fp))
            .collect();
        for screen in &doc.screens {
            let mut pending = vec![&screen["root"]];
            while let Some(node) = pending.pop() {
                pending.extend(array(&node["children"]));
                let resolved = &node["faceplate"];
                if resolved["status"] == "resolved" {
                    let path = resolved["path"]
                        .as_str()
                        .context("Missing faceplate path")?;
                    let fp = refs
                        .get(path)
                        .with_context(|| format!("Missing embedded definition {path}"))?;
                    if let (Some(a), Some(b)) =
                        (resolved["contentHash"].as_str(), fp["contentHash"].as_str())
                    {
                        ensure!(
                            a.eq_ignore_ascii_case(b),
                            "Faceplate hash mismatch for {path}"
                        );
                    }
                }
            }
        }
        if manifest["schemaVersion"] == "0.6" {
            crate::editor::validate_links(array(&contents["faceplates"]), |path| {
                doc.definitions
                    .get(path)
                    .cloned()
                    .context("Unknown faceplate link")
            })?;
        }
        let mut events = 2_000_000;
        for path in array(&contents["sources"])
            .iter()
            .chain(array(&contents["resources"]))
            .filter_map(Value::as_str)
        {
            let bytes = get(path)?;
            let lower = path.to_lowercase();
            if !lower.ends_with(".hmi.yml") || lower.ends_with(".screen.hmi.yml") {
                continue;
            }
            let Ok(yaml) = std::str::from_utf8(bytes)
                .map_err(anyhow::Error::from)
                .and_then(|source| {
                    if lower.split('/').any(|part| part == "hmi tags") {
                        // An unquoted True or null is still text when the row
                        // declares WString. Interpret it only once DataType is known.
                        crate::projection::parse_with(source, &mut events, |_, text, _| {
                            Value::String(text)
                        })
                    } else {
                        crate::projection::parse(source, &mut events)
                    }
                })
            else {
                doc.warnings.push(format!("Cannot read {path}"));
                continue;
            };
            for table in yaml["TagTables"]
                .as_object()
                .into_iter()
                .flat_map(|m| m.values())
            {
                for (name, tag) in table["SimpleTags"].as_object().into_iter().flatten() {
                    doc.start.insert(name.to_owned(), starting_value(tag));
                }
            }
            doc.libraries.insert(path.into(), yaml);
        }
        doc.manifest = manifest;
        doc.files = files;
        Ok(doc)
    }

    pub fn screen(&self, selector: &str) -> Result<usize> {
        let mut matches = self.screens.iter().enumerate().filter(|(_, s)| {
            s["name"] == selector || s["sourcePath"] == selector.trim_start_matches("source/")
        });
        let (index, _) = matches.next().context("Screen not found")?;
        ensure!(
            matches.next().is_none(),
            "Multiple matches, use a screen source path"
        );
        Ok(index)
    }

    pub fn scenario(&self, index: Option<usize>) -> BTreeMap<String, Value> {
        let mut tags = self.start.clone();
        if let Some(values) = index
            .and_then(|i| self.scenarios.get(i))
            .and_then(|s| s["values"].as_object())
        {
            tags.extend(
                values
                    .iter()
                    .map(|(name, value)| (name.clone(), scenario_value(value))),
            );
        }
        tags
    }

    pub fn save_scenario(
        &self,
        path: &Path,
        name: &str,
        tags: &BTreeMap<String, Value>,
    ) -> Result<()> {
        self.save_simulation(path, name, tags, None, &[])
    }

    /// Save a standalone snapshot with the oldest compatible schema. An
    /// absent user leaves login unchanged. An explicit empty user logs out.
    pub fn save_simulation(
        &self,
        path: &Path,
        name: &str,
        tags: &BTreeMap<String, Value>,
        user: Option<&Value>,
        instances: &[Value],
    ) -> Result<()> {
        let version = if user.is_some() {
            "0.6"
        } else if !instances.is_empty() {
            "0.5"
        } else {
            self.manifest["schemaVersion"]
                .as_str()
                .unwrap_or("0.4")
                .min("0.4")
        };
        let values = tags
            .iter()
            .filter(|(key, _)| user.is_none() || !key.eq_ignore_ascii_case("@UserName"))
            .map(|(key, value)| (key.clone(), scenario_value(value)))
            .collect();
        let mut value = json!({"schemaVersion":version,"name":name});
        value["values"] = Value::Object(values);
        if let Some(user) = user {
            value["user"] = user.clone();
        }
        if !instances.is_empty() {
            value["instances"] = Value::Array(instances.to_vec());
        }
        schema!("scenario")
            .validate(&value)
            .map_err(|e| anyhow::anyhow!("{e}"))?;
        write_new(path, &serde_json::to_vec_pretty(&value)?)
    }
}

pub fn write_new(path: &Path, data: &[u8]) -> Result<()> {
    let mut stage = tempfile::NamedTempFile::new_in(
        std::path::absolute(path)?
            .parent()
            .context("Expected a file name")?,
    )?;
    stage.write_all(data)?;
    stage.persist_noclobber(path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn opens_legacy_and_current_examples() {
        for name in ["minimal", "render-demo", "script-demo"] {
            let model = Document::open(Path::new(&format!("../examples/{name}.deifinu"))).unwrap();
            assert!(model.manifest["name"].is_string());
            if name == "render-demo" {
                assert_eq!(model.screens.len(), 5);
                assert_eq!(model.scenarios.len(), 2);
                assert_eq!(model.start["DemoSpeed"], 36.5);
            }
        }
    }

    #[test]
    fn tag_tables_prefer_initial_value_and_accept_legacy_start_value() {
        let mut files = read_files(Path::new("../examples/script-demo.deifinu")).unwrap();
        files.insert("source/Simulator/HMI tags/Demo.hmi.yml".into(),b"#Version: 2.0\nTagTables:\n  Demo:\n    SimpleTags:\n      Count: {DataType: Int, InitialValue: 7, StartValue: 3}\n      Active: {DataType: Bool, InitialValue: True}\n      Legacy: {DataType: String, StartValue: ready}\n".to_vec());
        let doc = Document::from_files(files).unwrap();
        assert_eq!(doc.start["Count"], 7);
        assert_eq!(doc.start["Active"], true);
        assert_eq!(doc.start["Legacy"], "ready");
    }

    #[test]
    fn newly_authored_tag_values_keep_their_declared_types_and_exact_width() {
        let path = "source/Simulator/HMI tags/Demo.hmi.yml";
        let result=crate::edits::edit_content(&json!({
            "files":{},"baseline":[],"tagBaseline":{},
            "operations":[
                {"op":"createTagTable","path":path},
                {"op":"upsertInternalTags","path":path,"rows":[
                    {"name":"Positive","dataType":"ULInt","initialValue":"18446744073709551615"},
                    {"name":"Negative","dataType":"LInt","initialValue":"-9223372036854775808"},
                    {"name":"Mask","dataType":"LWord","initialValue":"LWORD#16#FFFF_FFFF_FFFF_FFFF"},
                    {"name":"Count","dataType":"LInt","initialValue":"9007199254740991"},
                    {"name":"Enabled","dataType":"Bool","initialValue":"1"},
                    {"name":"Truth","dataType":"WString","initialValue":"True"},
                    {"name":"Blank","dataType":"String","initialValue":"null"},
                    {"name":"Code","dataType":"String","initialValue":"007"}
                ]}
            ]
        })).unwrap();
        assert_eq!(result["diagnostics"], json!([]));
        let mut files = read_files(Path::new("../examples/script-demo.deifinu")).unwrap();
        files.insert(
            path.into(),
            result["changes"][path]
                .as_str()
                .unwrap()
                .as_bytes()
                .to_vec(),
        );
        let doc = Document::from_files(files).unwrap();
        let tags = doc.scenario(None);
        assert_eq!(tags["Positive"], "18446744073709551615");
        assert_eq!(tags["Negative"], "-9223372036854775808");
        assert_eq!(tags["Mask"], "18446744073709551615");
        assert_eq!(tags["Count"], 9_007_199_254_740_991i64);
        assert_eq!(tags["Enabled"], true);
        assert_eq!(tags["Truth"], "True");
        assert_eq!(tags["Blank"], "null");
        assert_eq!(tags["Code"], "007");
    }

    fn snapshot(path: &Path) -> Value {
        serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
    }

    #[test]
    fn tag_only_saves_keep_the_compatible_schema_and_legacy_user_tag() {
        let dir = tempfile::tempdir().unwrap();
        let mut doc = Document::default();
        let tags = BTreeMap::from([
            ("@UserName".to_owned(), json!("Operator")),
            ("Bit".to_owned(), json!(false)),
        ]);
        for version in ["0.1", "0.2", "0.3", "0.4", "0.5", "0.6"] {
            let path = dir.path().join(format!("{version}.json"));
            doc.manifest = json!({"schemaVersion":version});
            doc.save_scenario(&path, "Panel", &tags).unwrap();
            assert_eq!(
                snapshot(&path),
                json!({"schemaVersion":version.min("0.4"),"name":"Panel","values":tags})
            );
        }
    }

    #[test]
    fn snapshots_preserve_instance_routes_and_explicit_login_or_logout() {
        let root = "DemoStation/DemoPanel/Screens/Overview.screen.hmi.yml";
        let target = "faceplates/MixerStatus/1.0/definition.json";
        let instances = [
            json!({"rootScreen":root,"route":[{"itemId":"box","targetPath":target}],
            "contentHashes":{(root):"a".repeat(64),(target):"b".repeat(64)},"values":{"Counter":0,"Enabled":true}}),
        ];
        let tags = BTreeMap::from([
            ("@USERNAME".into(), json!("Legacy")),
            ("Count".into(), json!(u64::MAX)),
        ]);
        let dir = tempfile::tempdir().unwrap();
        let doc = Document::open(Path::new("../examples/render-demo.deifinu")).unwrap();
        let instance_only = dir.path().join("instances.json");
        doc.save_simulation(&instance_only, "Instances", &tags, None, &instances)
            .unwrap();
        let saved = snapshot(&instance_only);
        assert_eq!(saved["schemaVersion"], "0.5");
        assert_eq!(saved["values"]["@USERNAME"], "Legacy");
        assert_eq!(saved["instances"], json!(instances));
        assert!(saved.get("user").is_none());
        for (index, user) in [
            json!({"name":"Operator","roles":["Can operate"]}),
            json!({"name":"","roles":[]}),
        ]
        .iter()
        .enumerate()
        {
            let path = dir.path().join(format!("user-{index}.json"));
            doc.save_simulation(&path, "Snapshot", &tags, Some(user), &instances)
                .unwrap();
            let saved = snapshot(&path);
            assert_eq!(saved["schemaVersion"], "0.6");
            assert_eq!(saved["user"], *user);
            assert_eq!(saved["instances"], json!(instances));
            assert_eq!(saved["values"], json!({"Count":"18446744073709551615"}));
            let mut files = doc.files.clone();
            let scenario = doc.manifest["contents"]["scenarios"][0].as_str().unwrap();
            files.insert(scenario.into(), fs::read(&path).unwrap());
            let reopened = Document::from_files(files).unwrap();
            assert_eq!(reopened.scenarios[0], saved);
            assert_eq!(reopened.scenario(Some(0))["Count"], "18446744073709551615");
        }
    }

    #[test]
    fn scenario_validation_and_no_overwrite_precede_publication() {
        let dir = tempfile::tempdir().unwrap();
        let doc = Document::default();
        let path = dir.path().join("snapshot.json");
        let tags = BTreeMap::new();
        let bad_user = json!({"name":"","roles":["Operator"]});
        assert!(
            doc.save_simulation(&path, "Snapshot", &tags, Some(&bad_user), &[])
                .is_err()
        );
        assert!(
            doc.save_simulation(&path, "Snapshot", &tags, None, &[json!({"values":{}})])
                .is_err()
        );
        assert!(!path.exists());
        let user = json!({"name":"Operator","roles":[]});
        doc.save_simulation(&path, "Snapshot", &tags, Some(&user), &[])
            .unwrap();
        assert!(doc.save_scenario(&path, "Replacement", &tags).is_err());
        assert_eq!(
            snapshot(&path),
            json!({"schemaVersion":"0.6","name":"Snapshot","values":{},"user":user})
        );
    }

    #[test]
    fn rejects_dangling_faceplate_and_unknown_format() {
        let mut files = read_files(Path::new("../examples/render-demo.deifinu")).unwrap();
        let data = files.get_mut("screens/Overview.json").unwrap();
        *data = String::from_utf8_lossy(data)
            .replace(
                "MixerStatus/1.0/definition.json",
                "Missing/1.0/definition.json",
            )
            .into_bytes();
        assert!(Document::from_files(files).is_err());
        let mut files = read_files(Path::new("../examples/minimal.deifinu")).unwrap();
        let data = files.get_mut("bundle.json").unwrap();
        *data = String::from_utf8_lossy(data)
            .replace("0.1", "1.0")
            .into_bytes();
        assert!(Document::from_files(files).is_err());
    }

    #[test]
    fn rejects_missing_or_tampered_content() {
        let mut files = read_files(Path::new("../examples/render-demo.deifinu")).unwrap();
        files.get_mut("graphics/pump-badge.png").unwrap()[0] ^= 1;
        assert!(Document::from_files(files).is_err());
        let mut files = read_files(Path::new("../examples/minimal.deifinu")).unwrap();
        files.remove("scenarios/all-on.json");
        assert!(Document::from_files(files).is_err());
    }

    #[test]
    fn rejects_unsafe_and_ambiguous_zip_names() {
        use zip::{ZipWriter, write::SimpleFileOptions};
        for name in ["../other", "SCENARIOS/all.json", "/absolute", "C:/file"] {
            let file = tempfile::NamedTempFile::new().unwrap();
            let mut writer = ZipWriter::new(file.as_file());
            for entry in ["scenarios/all.json", name] {
                writer
                    .start_file(entry, SimpleFileOptions::default())
                    .unwrap();
                writer.write_all(b"{}").unwrap();
            }
            writer.finish().unwrap();
            assert!(read_files(file.path()).is_err());
        }
    }
}
