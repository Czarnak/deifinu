use super::{
    BTreeMap, BTreeSet, CaptureReview, Context, Entry, Registry, Result, Value, ensure, json,
};

#[derive(Default)]
pub(super) struct Details {
    definitions: Vec<Value>,
    differences: Vec<Value>,
}

impl CaptureReview {
    pub fn can_register(&self) -> bool {
        !self.candidates.is_empty()
            && self
                .diagnostics
                .iter()
                .all(crate::registry::is_simulation_warning)
    }

    pub fn inspection(&self) -> Value {
        // The CLI uses named enums, but the catalog and review digest require
        // the original numeric values. Never rewrite the staged records.
        let mut diagnostics = self.diagnostics.clone();
        for issue in &mut diagnostics {
            issue["severity"] = if issue["severity"] == 1 {
                json!("warning")
            } else {
                json!("error")
            };
        }
        let mut dependencies = self.evidence.clone();
        for evidence in &mut dependencies {
            if let Some(items) = evidence["dependencies"].as_array_mut() {
                for item in items {
                    let kind = &mut item["reference"]["kind"];
                    *kind = match kind.as_u64() {
                        Some(0) => json!("textList"),
                        Some(1) => json!("graphicList"),
                        Some(2) => json!("graphic"),
                        Some(3) => json!("faceplate"),
                        _ => continue,
                    };
                }
            }
        }
        json!({
            "selectedType": self.saved_types.as_ref().and_then(|types| types.first()),
            "review": {
                "token": self.token(),
                "definitions": self.details.definitions,
                "diagnostics": diagnostics,
            },
            "dependencies": dependencies,
            "differences": self.details.differences,
        })
    }

    pub(super) fn validate_choices(&self, choices: &BTreeMap<String, String>) -> Result<()> {
        for (token, hash) in choices {
            ensure!(
                self.details.definitions.iter().any(|entry| {
                    entry["containedType"] == token.as_str()
                        && entry["candidateHashes"]
                            .as_array()
                            .is_some_and(|candidates| candidates.iter().any(|h| h == hash.as_str()))
                }),
                "Faceplate selection does not name a reviewed entry."
            );
        }
        for entry in &self.details.definitions {
            ensure!(
                entry["requiresSelection"] != true
                    || choices.contains_key(entry["containedType"].as_str().unwrap()),
                "Choose a definition for each reviewed faceplate conflict."
            );
        }
        Ok(())
    }
}

pub(super) fn details(registry: &Registry, entries: &[Entry]) -> Result<Details> {
    // Match GroupBy's first-occurrence order for both tokens and definitions.
    let mut groups = BTreeMap::<&str, Vec<&Entry>>::new();
    let mut order = Vec::new();
    for entry in entries {
        let token = entry.metadata["containedType"]
            .as_str()
            .context("Missing compiled name")?;
        let group = groups.entry(token).or_default();
        if group.is_empty() {
            order.push(token);
        }
        group.push(entry);
    }
    let mut stored = BTreeMap::<&str, Vec<&str>>::new();
    for hash in &registry.index.entries {
        let entry = &registry.entries[hash];
        let token = entry.metadata["containedType"]
            .as_str()
            .context("Missing stored compiled name")?;
        stored.entry(token).or_default().push(hash);
    }
    let mut result = Details::default();
    for token in order {
        let existing = stored.get(token).map_or(&[][..], Vec::as_slice);
        let mut candidates: BTreeSet<_> = existing.iter().copied().collect();
        let mut seen = BTreeSet::new();
        let mut definitions = Vec::new();
        for entry in &groups[token] {
            let hash = entry.metadata["contentHash"]
                .as_str()
                .context("Missing content hash")?;
            if seen.insert(hash) {
                candidates.insert(hash);
                definitions.push((hash, *entry));
            }
        }
        let selected = registry.preference(token);
        let requires_selection = candidates.len() > 1 && candidates.len() > existing.len();
        for (hash, entry) in definitions {
            result.definitions.push(json!({
                "type": entry.metadata["type"],
                "version": entry.metadata["version"],
                "containedType": token,
                "contentHash": hash,
                "candidateHashes": candidates,
                "selectedHash": selected,
                "requiresSelection": requires_selection,
            }));
            let baseline = registry
                .entries
                .get(hash)
                .or_else(|| selected.and_then(|id| registry.entries.get(id)))
                .or_else(|| existing.first().and_then(|id| registry.entries.get(*id)));
            result
                .differences
                .push(difference(baseline.map(AsRef::as_ref), entry)?);
        }
    }
    Ok(result)
}

fn difference(baseline: Option<&Entry>, entry: &Entry) -> Result<Value> {
    let hash = &entry.metadata["contentHash"];
    let mut sections = Vec::new();
    let mut graphics = 0;
    if let Some(old) = baseline.filter(|old| &old.metadata["contentHash"] != hash) {
        sections = super::sections::changed(
            &old.files["definition.json"],
            &entry.files["definition.json"],
        )?;
        let paths: BTreeSet<_> = old.files.keys().chain(entry.files.keys()).collect();
        graphics = paths
            .into_iter()
            .filter(|path| {
                !matches!(path.as_str(), "definition.json" | "decoded.xml")
                    && old.files.get(*path) != entry.files.get(*path)
            })
            .count();
    }
    Ok(json!({
        "contentHash": hash,
        "baselineHash": baseline.map(|item| &item.metadata["contentHash"]),
        "changedSections": sections,
        "changedGraphics": graphics,
    }))
}
