//! Version 1 faceplate registry shared with the Windows host. Definitions
//! and graphics are immutable. Writers publish the catalog only after all
//! referenced entry directories are in place.
mod canonical;
mod package;
mod review;
pub use review::CaptureReview;
mod storage;
#[cfg(test)]
mod tests;

use crate::vci::{self, Resolution};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use storage::{Budget, directory};

#[derive(Clone)]
pub struct Registry {
    root: PathBuf,
    index: Index,
    entries: BTreeMap<String, Arc<Entry>>,
}

#[derive(PartialEq)]
struct Entry {
    metadata: Value,
    files: BTreeMap<String, Vec<u8>>,
    missing: Vec<String>,
}

#[derive(Clone, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Index {
    format_version: u32,
    entries: Vec<String>,
    #[serde(deserialize_with = "parse_choices", serialize_with = "write_choices")]
    choices: BTreeMap<String, String>,
    evidence: Vec<Value>,
    #[serde(
        default,
        deserialize_with = "parse_warnings",
        skip_serializing_if = "BTreeMap::is_empty"
    )]
    warnings: BTreeMap<String, Vec<Value>>,
}

// A review binds the .NET catalog bytes, including .NET's ordinal (UTF-16)
// string order, record property order and explicit null reference fields.
fn write_choices<S: serde::Serializer>(
    choices: &BTreeMap<String, String>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    let mut ordered: Vec<_> = choices.iter().collect();
    ordered.sort_unstable_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
    serializer.collect_map(ordered)
}

fn order_evidence(evidence: &mut [Value]) {
    evidence.sort_by(|a, b| {
        for field in ["definitionHash", "sourceSnapshot"] {
            let left = a[field].as_str().unwrap_or_default();
            let right = b[field].as_str().unwrap_or_default();
            let order = left.encode_utf16().cmp(right.encode_utf16());
            if !order.is_eq() {
                return order;
            }
        }
        std::cmp::Ordering::Equal
    });
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Evidence {
    definition_hash: String,
    source_snapshot: String,
    dependencies: Vec<Fingerprint>,
}

#[derive(Deserialize, Serialize)]
struct Fingerprint {
    reference: DependencyReference,
    sha256: String,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct DependencyReference {
    kind: u8,
    name: Option<String>,
    object_id: Option<i32>,
    element_id: Option<i32>,
}

fn normalized_evidence(value: &Value) -> Result<Value> {
    let record = Evidence::deserialize(value)
        .context("Invalid or ambiguous faceplate registry dependency evidence.")?;
    Ok(serde_json::to_value(record)?)
}

pub fn is_simulation_warning(issue: &Value) -> bool {
    issue["severity"] == 1
        && matches!(
            issue["code"].as_str(),
            Some("rdf-authorization-restricted" | "rdf-tag-quality" | "rdf-bidirectional-write")
        )
}

fn normalized_warning(issue: &Value) -> Value {
    json!({
        "path": issue["path"], "message": issue["message"], "code": issue["code"],
        "containedType": issue["containedType"], "severity": issue["severity"]
    })
}

fn parse_warnings<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> Result<BTreeMap<String, Vec<Value>>, D::Error> {
    let warnings = Option::<BTreeMap<String, Vec<Value>>>::deserialize(input)?;
    Ok(warnings.unwrap_or_default())
}

// Both catalog formats must reject duplicate keys, including duplicates
// expressed with JSON escapes. A map's normal last-value-wins policy could
// silently choose a different definition for an existing screen.
fn parse_choices<'de, D: serde::Deserializer<'de>>(
    input: D,
) -> Result<BTreeMap<String, String>, D::Error> {
    use serde::de::Error;
    let mut choices = BTreeMap::new();
    for (token, raw) in input.deserialize_map(canonical::Fields)? {
        let hash: String = serde_json::from_str(raw.get()).map_err(D::Error::custom)?;
        if !valid_hash(&hash) || choices.insert(token, hash).is_some() {
            return Err(D::Error::custom(
                "Faceplate registry choices contain an invalid selection.",
            ));
        }
    }
    Ok(choices)
}

fn unbom(bytes: &[u8]) -> &[u8] {
    bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes)
}

fn json_file(bytes: &[u8]) -> Result<Value> {
    Ok(serde_json::from_slice(unbom(bytes))?)
}

/// Shared semantic hash for registry entries and verified project packages.
/// The caller has already checked that all supplied paths are declared graphics.
pub(crate) fn content_hash(
    definition: &[u8],
    graphics: &BTreeMap<String, Vec<u8>>,
) -> Result<String> {
    use sha2::Digest;
    let mut digest = canonical::definition(unbom(definition))?;
    let mut files: Vec<_> = graphics.iter().collect();
    files.sort_unstable_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
    for (path, bytes) in files {
        canonical::block(&mut digest, path.as_bytes());
        canonical::block(&mut digest, bytes);
    }
    Ok(crate::hash::hex_lower(&digest.finalize()))
}

/// Verify an embedded definition and its referenced graphics before editing a binding.
pub(crate) fn definition_matches(directory: &Path, reference: &Value) -> Result<bool> {
    let entry = Entry::read(&mut Budget::new(), directory, None, None)?;
    Ok(["type", "version", "containedType", "contentHash"]
        .iter()
        .all(|&key| entry.metadata[key] == reference[key]))
}

fn valid_hash(hash: &str) -> bool {
    hash.len() == 64
        && hash
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

fn validate_hashes(hashes: &[String]) -> Result<()> {
    let mut seen = HashSet::new();
    ensure!(
        hashes.iter().all(|s| valid_hash(s) && seen.insert(s)),
        "Invalid or duplicate faceplate content hashes."
    );
    Ok(())
}

impl Registry {
    pub(crate) fn missing_graphics(&self, hash: &str) -> &[String] {
        self.entries.get(hash).map_or(&[], |entry| &entry.missing)
    }

    pub(crate) fn evidence(&self) -> &[Value] {
        &self.index.evidence
    }

    fn index_bytes(&self) -> Result<Vec<u8>> {
        let mut index = self.index.clone();
        index.entries.sort_unstable();
        order_evidence(&mut index.evidence);
        index.warnings.retain(|_, warnings| !warnings.is_empty());
        Ok(crate::wire::bytes(&index)?)
    }

    pub fn open(root: &Path) -> Result<Self> {
        ensure!(
            !root.as_os_str().is_empty(),
            "Choose a named folder for the faceplate registry."
        );
        let root = std::path::absolute(root)?;
        ensure!(
            root.file_name().and_then(|s| s.to_str()).is_some(),
            "Choose a named folder for the faceplate registry."
        );
        review::folder(&root)?;
        let has_entries = directory(&root.join("entries"))?;
        let mut budget = Budget::new();
        if let Some(raw) = budget.read(&root, "catalog.json")? {
            return Self::from_index(&root, budget, serde_json::from_slice(unbom(&raw))?);
        }
        Self::read_legacy_or_migrated(&root, has_entries)
    }

    fn read_legacy_or_migrated(root: &Path, has_entries: bool) -> Result<Self> {
        let legacy = (|| {
            let mut budget = Budget::new();
            let mut entries = if has_entries {
                package::directories(&root.join("entries"))?
            } else {
                vec![]
            };
            entries.retain(|name| valid_hash(name));
            let choices = budget
                .read(root, "choices.json")?
                .map(|bytes| {
                    let raw: &serde_json::value::RawValue = serde_json::from_slice(unbom(&bytes))?;
                    parse_choices(raw)
                })
                .transpose()?
                .unwrap_or_default();
            Self::from_index(
                root,
                budget,
                Index {
                    format_version: 1,
                    entries,
                    choices,
                    evidence: vec![],
                    warnings: BTreeMap::new(),
                },
            )
        })();
        // The baseline may appear even as a legacy read fails. Charge the
        // authoritative catalog only for bytes belonging to its own snapshot.
        let mut fresh = Budget::new();
        let Some(raw) = fresh.read(root, "catalog.json")? else {
            return legacy;
        };
        drop(legacy);
        Self::from_index(root, fresh, serde_json::from_slice(unbom(&raw))?)
    }

    fn from_index(root: &Path, mut budget: Budget, mut index: Index) -> Result<Self> {
        let entries_path = root.join("entries");
        ensure!(
            index.format_version == 1,
            "Unsupported faceplate registry catalog version."
        );
        validate_hashes(&index.entries)?;
        index.entries.sort_unstable();
        for record in &mut index.evidence {
            *record = normalized_evidence(record)?;
        }
        order_evidence(&mut index.evidence);
        for issue in index.warnings.values_mut().flatten() {
            *issue = normalized_warning(issue);
        }
        let mut entries = BTreeMap::new();
        for hash in &index.entries {
            let path = entries_path.join(hash);
            ensure!(directory(&path)?, "Faceplate entry directory is missing.");
            let metadata = json_file(
                &budget
                    .read(&path, "entry.json")?
                    .context("Missing registry entry metadata.")?,
            )?;
            ensure!(
                metadata["formatVersion"] == 1,
                "Unsupported registry entry version."
            );
            let guid = if metadata["versionGuid"].is_null() {
                None
            } else {
                Some(
                    uuid::Uuid::parse_str(
                        metadata["versionGuid"]
                            .as_str()
                            .context("Invalid version GUID.")?,
                    )?
                    .to_string(),
                )
            };
            let entry = Entry::read_stored(&mut budget, &path, guid)?;
            ensure!(
                entry.metadata["contentHash"] == *hash,
                "Faceplate registry content hash does not match its definition and graphics."
            );
            entries.insert(hash.clone(), Arc::new(entry));
        }
        let registry = Self {
            root: root.to_path_buf(),
            index,
            entries,
        };
        registry.validate()?;
        Ok(registry)
    }

    fn validate(&self) -> Result<()> {
        for (token, hash) in &self.index.choices {
            ensure!(
                self.matches(token, hash),
                "Faceplate registry choice does not match an entry."
            );
        }
        for (hash, warnings) in &self.index.warnings {
            let entry = self
                .entries
                .get(hash)
                .context("Faceplate registry warning does not match an entry.")?;
            for issue in warnings {
                ensure!(
                    is_simulation_warning(issue)
                        && issue["containedType"] == entry.metadata["containedType"]
                        && ["path", "message"]
                            .iter()
                            .all(|k| issue[k].as_str().is_some_and(|s| !s.trim().is_empty())),
                    "Invalid faceplate registry warning."
                );
            }
        }
        let mut seen = HashSet::new();
        for record in &self.index.evidence {
            let hash = record["definitionHash"]
                .as_str()
                .context("Missing definition hash.")?;
            let snapshot = record["sourceSnapshot"]
                .as_str()
                .context("Missing source snapshot.")?;
            ensure!(
                self.entries.contains_key(hash)
                    && !snapshot.trim().is_empty()
                    && seen.insert((hash, snapshot)),
                "Invalid or ambiguous faceplate registry dependency evidence."
            );
            let mut references = HashSet::new();
            for dependency in record["dependencies"]
                .as_array()
                .context("Missing dependencies.")?
            {
                let reference = &dependency["reference"];
                ensure!(
                    matches!(reference["kind"].as_u64(), Some(0..=3))
                        && references.insert(reference)
                        && dependency["sha256"].as_str().is_some_and(
                            |s| s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit())
                        ),
                    "Invalid or ambiguous faceplate registry dependency evidence."
                );
            }
        }
        Ok(())
    }

    fn matches(&self, token: &str, hash: &str) -> bool {
        self.entries
            .get(hash)
            .is_some_and(|entry| entry.metadata["containedType"] == token)
    }

    pub fn name(&self) -> &str {
        self.root.file_name().unwrap().to_str().unwrap()
    }

    pub fn list(&self) -> Value {
        let entries: Vec<_> = self
            .entries
            .iter()
            .map(|(hash, entry)| {
                let mut value = entry.metadata.clone();
                value["missingGraphics"] = json!(entry.missing);
                value["warnings"] =
                    json!(self.index.warnings.get(hash).map_or(&[][..], Vec::as_slice));
                value
            })
            .collect();
        json!({"name":self.name(),"entries":entries})
    }

    pub fn select(&mut self, token: &str, hash: &str) -> Result<()> {
        ensure!(
            directory(&self.root)?,
            "Faceplate selection does not name an entry in the registry."
        );
        let _lock = storage::acquire(&self.root)?;
        let mut current = Self::open(&self.root)?;
        current.recover()?;
        current.choose(token, hash)?;
        *self = current;
        Ok(())
    }

    fn choose(&mut self, token: &str, hash: &str) -> Result<()> {
        let hash = hash.to_ascii_lowercase();
        ensure!(
            self.matches(token, &hash),
            "Faceplate selection does not name an entry in the registry."
        );
        let mut next = self.clone();
        next.index.choices.insert(token.into(), hash);
        self.publish(next, &[])
    }

    pub fn add(&mut self, capture: &Path) -> Result<Value> {
        ensure!(
            directory(capture)?,
            "Could not find a part of the path '{}'.",
            std::path::absolute(capture)?.display()
        );
        let (entries, diagnostics) = package::capture(capture)?;
        if entries.is_empty() {
            return self.import(entries, diagnostics, vec![], &BTreeMap::new());
        }
        let _lock = storage::acquire(&self.root)?;
        let mut current = Self::open(&self.root)?;
        current.recover()?;
        let result = current.import(entries, diagnostics, vec![], &BTreeMap::new())?;
        *self = current;
        Ok(result)
    }

    fn publish(&mut self, next: Self, added: &[String]) -> Result<()> {
        next.validate()?;
        let baseline = self.index_bytes()?;
        let index = next.index_bytes()?;
        if baseline != index {
            next.commit(self, added, &baseline, &index)?;
        }
        *self = next;
        Ok(())
    }

    fn import(
        &mut self,
        entries: Vec<Entry>,
        diagnostics: Vec<Value>,
        evidence: Vec<Value>,
        choices: &BTreeMap<String, String>,
    ) -> Result<Value> {
        let mut next = self.clone();
        let mut added = Vec::new();
        let total = entries.len();
        for entry in entries {
            let hash = entry.metadata["contentHash"].as_str().unwrap().to_owned();
            let warnings: Vec<_> = diagnostics
                .iter()
                .filter(|issue| {
                    is_simulation_warning(issue)
                        && issue["containedType"] == entry.metadata["containedType"]
                })
                .map(normalized_warning)
                .collect();
            if !warnings.is_empty() {
                next.index.warnings.insert(hash.clone(), warnings);
            }
            next.entries.entry(hash.clone()).or_insert_with(|| {
                added.push(hash);
                Arc::new(entry)
            });
        }
        next.index.entries = next.entries.keys().cloned().collect();
        next.index.choices.extend(choices.clone());
        next.merge_evidence(evidence)?;
        self.publish(next, &added)?;
        let mut counts = BTreeMap::new();
        for entry in self.entries.values() {
            *counts
                .entry(entry.metadata["containedType"].as_str().unwrap())
                .or_insert(0) += 1;
        }
        let conflicts = counts.values().filter(|n| **n > 1).count();
        Ok(
            json!({"added":added.len(),"existing":total-added.len(),"conflicts":conflicts,"diagnostics":diagnostics}),
        )
    }

    fn merge_evidence(&mut self, evidence: Vec<Value>) -> Result<()> {
        if evidence.is_empty() {
            return Ok(());
        }
        let incoming = evidence
            .iter()
            .map(normalized_evidence)
            .collect::<Result<Vec<_>>>()?;
        let mut records = BTreeMap::new();
        for record in self.index.evidence.drain(..).chain(incoming) {
            let key = (
                record["definitionHash"].as_str().unwrap().to_owned(),
                record["sourceSnapshot"].as_str().unwrap().to_owned(),
            );
            match records.entry(key) {
                std::collections::btree_map::Entry::Vacant(slot) => {
                    slot.insert(record);
                }
                std::collections::btree_map::Entry::Occupied(slot) => {
                    let current = crate::bundle::array(&slot.get()["dependencies"]);
                    let new = crate::bundle::array(&record["dependencies"]);
                    ensure!(
                        current.len() == new.len()
                            && current.iter().collect::<HashSet<_>>()
                                == new.iter().collect::<HashSet<_>>(),
                        "The registry already has different evidence for this definition and snapshot."
                    );
                }
            }
        }
        self.index.evidence = records.into_values().collect();
        order_evidence(&mut self.index.evidence);
        Ok(())
    }
}

impl vci::Registry for Registry {
    fn snapshot(&self) -> Option<Registry> {
        Some(self.clone())
    }

    fn name(&self) -> &str {
        self.name()
    }

    fn resolve(&self, token: &str) -> Result<Resolution> {
        let selected = self.index.choices.get(token);
        let mut matches = self.entries.iter().filter(|(hash, entry)| {
            entry.metadata["containedType"] == token
                && selected.is_none_or(|choice| choice == *hash)
        });
        let Some((_, entry)) = matches.next() else {
            return Ok(Resolution::Missing);
        };
        if matches.next().is_some() {
            return Ok(Resolution::Conflict);
        }
        let files = entry
            .files
            .iter()
            .filter(|(name, _)| *name != "decoded.xml")
            .map(|(name, data)| (name.clone(), data.clone()))
            .collect();
        Ok(Resolution::Resolved {
            metadata: entry.metadata.clone(),
            files,
            missing_graphics: entry.missing.len(),
        })
    }

    fn pins(&self) -> BTreeMap<String, Option<String>> {
        let mut pins = BTreeMap::new();
        for (hash, entry) in &self.entries {
            let token = entry.metadata["containedType"].as_str().unwrap();
            pins.entry(token.to_owned())
                .and_modify(|slot| *slot = None)
                .or_insert_with(|| Some(hash.clone()));
        }
        for (token, hash) in &self.index.choices {
            pins.insert(token.clone(), Some(hash.clone()));
        }
        pins
    }

    fn versions(&self, type_name: &str) -> Vec<String> {
        self.entries
            .values()
            .filter(|entry| entry.metadata["type"] == type_name)
            .map(|entry| entry.metadata["version"].as_str().unwrap().to_owned())
            .collect()
    }
}
