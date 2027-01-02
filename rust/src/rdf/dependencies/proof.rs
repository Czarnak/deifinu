//! Evidence is bound to the entire set of references of a registry definition.
//! Fingerprints use the field order and escaping from FaceplateDependencyCatalog.
use super::{CaptureEvidence, Document, Gaps, MAX_GAPS, array, text};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(super) struct Reference {
    pub kind: u8,
    pub name: Option<String>,
    pub object_id: Option<i32>,
    pub element_id: Option<i32>,
}

// FaceplateDependencyCatalog orders the nested fingerprint using
// StringComparer.Ordinal, which compares UTF-16 code units.
impl Ord for Reference {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.kind
            .cmp(&other.kind)
            .then_with(|| match (&self.name, &other.name) {
                (Some(a), Some(b)) => a.encode_utf16().cmp(b.encode_utf16()),
                _ => self.name.cmp(&other.name),
            })
            .then_with(|| self.object_id.cmp(&other.object_id))
            .then_with(|| self.element_id.cmp(&other.element_id))
    }
}

impl PartialOrd for Reference {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

impl Reference {
    pub(super) fn graphic(name: &str) -> Self {
        Self {
            kind: 2,
            name: Some(name.into()),
            object_id: None,
            element_id: None,
        }
    }

    pub(super) fn child(name: &str) -> Self {
        Self {
            kind: 3,
            name: Some(name.into()),
            object_id: None,
            element_id: None,
        }
    }

    fn descriptor(&self) -> Value {
        json!({"Kind":self.kind,"Name":self.name,"ObjectId":self.object_id,"ElementId":self.element_id})
    }
}

// Keys provide canonical fingerprint order. The first encounter index preserves
// the dependency array order used by managed review tokens.
type References = BTreeMap<Reference, usize>;
pub(super) type Requirements = BTreeMap<String, References>;

#[derive(Default)]
pub(super) struct Evidence<'a> {
    pub records: &'a [Value],
    pub snapshot: &'a str,
    pub complete_lists: Option<&'a Value>,
}

pub(super) type Mappings = BTreeMap<String, Vec<Value>>;
type Rebindings = BTreeMap<Reference, Reference>;

pub(super) fn capture(
    doc: &Document,
    graphics: &Value,
    entries: &BTreeMap<&str, &Value>,
    requirements: &Requirements,
    snapshot: &str,
    mut gaps: BTreeMap<&str, Gaps>,
) -> CaptureEvidence {
    let mut catalog = Catalog::new(doc, graphics, entries, requirements);
    let mut capture = CaptureEvidence::default();
    for entry in array(&doc.manifest["contents"]["faceplates"]) {
        let token = text(&entry["containedType"]);
        let mut issues = gaps.remove(token).unwrap_or_default();
        let mut dependencies = Vec::new();
        let mut ordered: Vec<_> = requirements.get(token).into_iter().flatten().collect();
        ordered.sort_unstable_by_key(|(_, index)| **index);
        for (reference, _) in ordered {
            if let Some(hash) = catalog.resolve(reference, 0) {
                dependencies.push(json!({"reference":reference,"sha256":hash}));
            } else if issues.len() < MAX_GAPS {
                let kind = match reference.kind {
                    0 => "TextList",
                    1 => "GraphicList",
                    2 => "Graphic",
                    3 => "Faceplate",
                    _ => unreachable!("only captured references are checked"),
                };
                issues.insert((
                    token.into(),
                    "required-faceplate-dependency".into(),
                    format!("A {kind} dependency is unavailable or ambiguous."),
                ));
            }
        }
        if !issues.is_empty() {
            capture.gaps.extend(issues);
            continue;
        }
        capture.records.push(json!({
            "definitionHash":entry["contentHash"], "sourceSnapshot":snapshot, "dependencies":dependencies,
        }));
    }
    capture
}

pub(super) fn verify(
    doc: &Document,
    graphics: &Value,
    entries: &BTreeMap<&str, &Value>,
    requirements: &Requirements,
    evidence: Evidence<'_>,
    gaps: &mut Gaps,
) -> Mappings {
    // Check children before their parents. A parent's digest uses the original
    // reference, with the verified contents of the remapped target.
    fn order<'a>(
        token: &'a str,
        requirements: &'a Requirements,
        visited: &mut BTreeSet<&'a str>,
        out: &mut Vec<&'a str>,
    ) {
        if let Some(dependencies) = requirements.get(token)
            && visited.insert(token)
        {
            for child in dependencies.keys().filter(|r| r.kind == 3) {
                if let Some(name) = child.name.as_deref() {
                    order(name, requirements, visited, out);
                }
            }
            out.push(token);
        }
    }
    let mut visited = BTreeSet::new();
    let mut tokens = Vec::new();
    for token in requirements.keys() {
        order(token, requirements, &mut visited, &mut tokens);
    }
    let mut catalog = Catalog::new(doc, graphics, entries, requirements);
    let mut mappings = Mappings::new();
    for token in tokens {
        let hash = text(&entries[token]["contentHash"]);
        let mut candidates: Vec<_> = evidence
            .records
            .iter()
            .filter(|record| hash.eq_ignore_ascii_case(text(&record["definitionHash"])))
            .collect();
        candidates.sort_by_key(|record| record["sourceSnapshot"] != evidence.snapshot);
        let bindings = candidates
            .into_iter()
            .find_map(|record| catalog.verify_record(&requirements[token], record, &evidence));
        let Some(bindings) = bindings else {
            gaps.insert((token.into(), "faceplate-dependency-recapture".into(),
                "Capture this faceplate again from the intended Saved compile to verify its dependencies.".into()));
            continue;
        };
        if !bindings.is_empty() {
            let changes = bindings
                .iter()
                .map(|(source, target)| {
                    json!({
                        "kind":if source.kind == 0 { "text" } else { "graphic" },
                        "source":source.list_reference(), "target":target.list_reference(),
                    })
                })
                .collect();
            mappings.insert(token.into(), changes);
            catalog.bindings.insert(token.into(), bindings);
        }
    }
    mappings
}

impl Reference {
    fn list_reference(&self) -> Value {
        if let Some(name) = &self.name {
            json!({"name":name})
        } else if let Some(owner) = self.object_id {
            json!({"objectId":owner,"elementId":self.element_id})
        } else {
            json!({"elementId":self.element_id})
        }
    }
}

struct Catalog<'a> {
    doc: &'a Document,
    entries: &'a BTreeMap<&'a str, &'a Value>,
    requirements: &'a Requirements,
    images: BTreeMap<&'a str, &'a Value>,
    cache: BTreeMap<Reference, Option<String>>,
    bindings: BTreeMap<String, Rebindings>,
    equivalents: BTreeMap<u8, BTreeMap<String, Option<Reference>>>,
}

impl<'a> Catalog<'a> {
    fn new(
        doc: &'a Document,
        graphics: &'a Value,
        entries: &'a BTreeMap<&'a str, &'a Value>,
        requirements: &'a Requirements,
    ) -> Self {
        Self {
            doc,
            entries,
            requirements,
            images: array(&graphics["graphics"])
                .iter()
                .map(|v| (text(&v["file"]), v))
                .collect(),
            cache: BTreeMap::new(),
            bindings: BTreeMap::new(),
            equivalents: BTreeMap::new(),
        }
    }

    fn verify_record(
        &mut self,
        required: &References,
        record: &Value,
        evidence: &Evidence<'_>,
    ) -> Option<Rebindings> {
        let source = text(&record["sourceSnapshot"]);
        let dependencies = array(&record["dependencies"]);
        if source.is_empty() || dependencies.len() != required.len() {
            return None;
        }
        let mut seen = BTreeSet::new();
        let mut bindings = BTreeMap::new();
        for item in dependencies {
            let reference = serde_json::from_value::<Reference>(item["reference"].clone()).ok()?;
            if !required.contains_key(&reference) || !seen.insert(reference.clone()) {
                return None;
            }
            let digest = item["sha256"].as_str()?;
            if let Some(current) = self.resolve(&reference, 0) {
                // A changed definition at the original identity is a conflict,
                // even when an equivalent exists elsewhere in the catalog.
                if current != digest {
                    return None;
                }
            } else {
                if source == evidence.snapshot || reference.kind > 1 {
                    return None;
                }
                let target = self.equivalent(reference.kind, digest, evidence.complete_lists?)?;
                bindings.insert(reference, target);
            }
        }
        Some(bindings)
    }

    fn equivalent(&mut self, kind: u8, digest: &str, lists: &Value) -> Option<Reference> {
        if !self.equivalents.contains_key(&kind) {
            let index = self.build_index(kind, lists).unwrap_or_default();
            self.equivalents.insert(kind, index);
        }
        self.equivalents[&kind].get(digest)?.clone()
    }

    fn build_index(
        &mut self,
        kind: u8,
        lists: &Value,
    ) -> Option<BTreeMap<String, Option<Reference>>> {
        let graphic = kind == 1;
        let (table, blocked) = if graphic {
            ("graphicLists", "blockedGraphicIds")
        } else {
            ("textLists", "blockedTextIds")
        };
        if !array(&lists[blocked]).is_empty() {
            return None;
        }
        let mut index = BTreeMap::new();
        for (name, list) in lists[table].as_object()? {
            let mut reference = Reference {
                kind,
                name: Some(name.clone()),
                object_id: None,
                element_id: None,
            };
            if self
                .doc
                .lists
                .definition(&json!(name), graphic)
                .is_none_or(|(key, _)| key != name)
            {
                // A literal name can collide with an alias. The fully qualified
                // identity is usable only if it resolves back to this same list.
                reference.name = None;
                reference.object_id = Some(super::list_id(&list["objectId"])?);
                reference.element_id = Some(super::list_id(&list["id"])?);
                if self
                    .doc
                    .lists
                    .definition(&reference.list_reference(), graphic)?
                    .0
                    != name
                {
                    return None;
                }
            }
            let hash = self.resolve(&reference, 0)?;
            index
                .entry(hash)
                .and_modify(|candidate| *candidate = None)
                .or_insert(Some(reference));
        }
        Some(index)
    }
    fn resolve(&mut self, reference: &Reference, depth: usize) -> Option<String> {
        if depth >= 64 {
            return None;
        }
        if let Some(result) = self.cache.get(reference) {
            return result.clone();
        }
        // A recursive lookup must not accept a cycle as proof.
        self.cache.insert(reference.clone(), None);
        let digest = match reference.kind {
            0 | 1 => self.list(reference),
            2 => self.graphic(reference.name.as_deref()?),
            3 => {
                let name = reference.name.as_deref()?;
                let hash = self.entries.get(name)?.get("contentHash")?.as_str()?;
                let mut scope = Vec::new();
                for (child, _) in self.requirements.get(name).into_iter().flatten() {
                    let target = self
                        .bindings
                        .get(name)
                        .and_then(|bindings| bindings.get(child))
                        .unwrap_or(child)
                        .clone();
                    let sha = self.resolve(&target, depth + 1)?;
                    scope.push(json!({"Reference":child.descriptor(),"Sha256":sha}));
                }
                Some(fingerprint(
                    json!({"FingerprintVersion":1,"ContentHash":hash,"scope":scope}),
                ))
            }
            _ => None,
        };
        self.cache.insert(reference.clone(), digest.clone());
        digest
    }

    fn graphic(&self, name: &str) -> Option<String> {
        let file = self.doc.graphics.get(name)?;
        let item = self.images.get(file.as_str())?;
        let format = item["format"].as_str()?;
        if !matches!(format, "svg" | "png") {
            return None;
        }
        let hash = item["sha256"].as_str()?.to_ascii_lowercase();
        Some(fingerprint(
            json!({"FingerprintVersion":1,"Format":format,"Sha256":hash}),
        ))
    }

    fn list(&self, reference: &Reference) -> Option<String> {
        let key = match (&reference.name, reference.object_id, reference.element_id) {
            (Some(name), None, None) => json!(name),
            (None, Some(owner), Some(id)) => json!({"objectId":owner,"elementId":id}),
            (None, None, Some(id)) => json!(id),
            _ => return None,
        };
        let graphic = reference.kind == 1;
        let (_, list) = self.doc.lists.definition(&key, graphic)?;
        let mode = list["mode"].as_str()?;
        if !matches!(mode, "value" | "bit" | "bit-number") {
            return None;
        }
        let describe = |row: &Value, fallback: bool| -> Option<Value> {
            let mut result =
                json!({"Value":null,"From":null,"To":null,"Text":null,"GraphicDigest":null});
            if !fallback {
                if let Some(value) = row["value"].as_f64() {
                    if !row["from"].is_null()
                        || !row["to"].is_null()
                        || mode == "bit" && !matches!(value, 0.0 | 1.0)
                        || mode == "bit-number"
                            && (!(0.0..=31.0).contains(&value) || value.fract() != 0.0)
                    {
                        return None;
                    }
                    result["Value"] = row["value"].clone();
                } else {
                    if mode != "value" || row["from"].as_f64()? > row["to"].as_f64()? {
                        return None;
                    }
                    result["From"] = row["from"].clone();
                    result["To"] = row["to"].clone();
                }
            }
            if graphic {
                if !row["text"].is_null() {
                    return None;
                }
                result["GraphicDigest"] = json!(self.graphic(row["graphic"].as_str()?)?);
            } else {
                if !row["graphic"].is_null() {
                    return None;
                }
                result["Text"] = Value::Array(
                    row["text"]
                        .as_object()?
                        .iter()
                        .map(|(key, value)| json!({"Key":key,"Value":value}))
                        .collect(),
                );
            }
            Some(result)
        };
        let rows = array(&list["entries"])
            .iter()
            .map(|row| describe(row, false))
            .collect::<Option<Vec<_>>>()?;
        let fallback = if list["default"].is_null() {
            Value::Null
        } else {
            describe(&list["default"], true)?
        };
        Some(fingerprint(
            json!({"FingerprintVersion":1,"Kind":reference.kind,"Mode":mode,"rows":rows,"fallback":fallback}),
        ))
    }
}

fn fingerprint(value: Value) -> String {
    let bytes = crate::wire::bytes(&value).expect("serializable JSON dependency");
    crate::hash::sha256_hex(&bytes)
}
