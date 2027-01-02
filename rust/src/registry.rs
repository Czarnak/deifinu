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
    #[serde(deserialize_with = "parse_choices")]
    choices: BTreeMap<String, String>,
    evidence: Vec<Value>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    warnings: BTreeMap<String, Vec<Value>>,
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
                "Invalid or duplicate faceplate registry choice.",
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
        directory(&root)?;
        let entries_path = root.join("entries");
        let has_entries = directory(&entries_path)?;
        let mut budget = Budget::new();
        let index = if let Some(raw) = budget.read(&root, "catalog.json")? {
            serde_json::from_slice::<Index>(unbom(&raw))?
        } else {
            // Previous-format registries keep choices separately. A concurrent
            // migration publishes its baseline before touching entry folders.
            let mut entries = if has_entries {
                package::directories(&entries_path)?
            } else {
                vec![]
            };
            entries.retain(|name| valid_hash(name));
            let choices = budget
                .read(&root, "choices.json")?
                .map(|bytes| {
                    let raw: &serde_json::value::RawValue = serde_json::from_slice(unbom(&bytes))?;
                    parse_choices(raw)
                })
                .transpose()?
                .unwrap_or_default();
            if let Some(raw) = budget.read(&root, "catalog.json")? {
                serde_json::from_slice::<Index>(unbom(&raw))?
            } else {
                Index {
                    format_version: 1,
                    entries,
                    choices,
                    evidence: vec![],
                    warnings: BTreeMap::new(),
                }
            }
        };
        ensure!(
            index.format_version == 1,
            "Unsupported faceplate registry catalog version."
        );
        validate_hashes(&index.entries)?;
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
            let entry = Entry::read(&mut budget, &path, None, guid)?;
            ensure!(
                entry.metadata["contentHash"] == *hash,
                "Faceplate registry content hash does not match its definition and graphics."
            );
            entries.insert(hash.clone(), Arc::new(entry));
        }
        let registry = Self {
            root,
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
                .context("Warning does not match a registry entry.")?;
            for issue in warnings {
                ensure!(
                    issue["severity"] == 1
                        && issue["containedType"] == entry.metadata["containedType"]
                        && matches!(
                            issue["code"].as_str(),
                            Some(
                                "rdf-authorization-restricted"
                                    | "rdf-tag-quality"
                                    | "rdf-bidirectional-write"
                            )
                        )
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
                "Invalid or ambiguous faceplate dependency evidence."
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
                    "Invalid or ambiguous faceplate dependency evidence."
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
        ensure!(self.root.exists(), "The faceplate registry does not exist.");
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
        self.index.choices.insert(token.into(), hash);
        self.commit(&[], None)
    }

    pub fn add(&mut self, capture: &Path) -> Result<Value> {
        let (entries, diagnostics) = package::capture(capture)?;
        if entries.is_empty() {
            return self.import(entries, diagnostics, vec![]);
        }
        let _lock = storage::acquire(&self.root)?;
        let mut current = Self::open(&self.root)?;
        current.recover()?;
        let result = current.import(entries, diagnostics, vec![])?;
        *self = current;
        Ok(result)
    }

    // Only a private working copy changes until publication succeeds.
    fn import(
        &mut self,
        entries: Vec<Entry>,
        diagnostics: Vec<Value>,
        evidence: Vec<Value>,
    ) -> Result<Value> {
        let mut added = Vec::new();
        let total = entries.len();
        let baseline = serde_json::to_vec(&self.index)?;
        for entry in entries {
            let hash = entry.metadata["contentHash"].as_str().unwrap().to_owned();
            self.entries.entry(hash.clone()).or_insert_with(|| {
                added.push(hash);
                Arc::new(entry)
            });
        }
        if !added.is_empty() {
            self.index.entries = self.entries.keys().cloned().collect();
            fn key(v: &Value) -> (Option<&str>, Option<&str>) {
                (v["definitionHash"].as_str(), v["sourceSnapshot"].as_str())
            }
            for record in evidence {
                if let Some(old) = self
                    .index
                    .evidence
                    .iter()
                    .find(|old| key(old) == key(&record))
                {
                    let current = crate::bundle::array(&old["dependencies"]);
                    let new = crate::bundle::array(&record["dependencies"]);
                    ensure!(
                        current.len() == new.len()
                            && current.iter().collect::<HashSet<_>>()
                                == new.iter().collect::<HashSet<_>>(),
                        "The registry already has different evidence for this definition and snapshot."
                    );
                } else {
                    self.index.evidence.push(record);
                }
            }
            self.index.evidence.sort_by(|a, b| key(a).cmp(&key(b)));
            self.validate()?;
            self.commit(&added, Some(baseline))?;
        }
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
