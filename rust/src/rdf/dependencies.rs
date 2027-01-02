//! Validate only resources reachable from this selection. The full VCI catalog
//! remains authoritative for names and excluded static window/script targets.
use crate::{
    bundle::{Document, array},
    values::text,
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

mod faceplates;
mod proof;
#[cfg(test)]
mod tests;

#[derive(Debug)]
pub struct Incomplete(pub Vec<Value>);

impl std::fmt::Display for Incomplete {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "The selected screens have unavailable compiled dependencies. "
        )?;
        let messages: Vec<_> = self.0.iter().take(3).map(|d| text(&d["message"])).collect();
        f.write_str(&messages.join(" "))
    }
}
impl std::error::Error for Incomplete {}

type Gaps = BTreeSet<(String, String, String)>;
const MAX_GAPS: usize = 256;
const GRAPHIC_PREFIX: &str = "GraphicCollection.";

fn scope(path: &str) -> String {
    let path = path.to_lowercase();
    let folder = path.rsplit_once('/').map_or("", |(folder, _)| folder);
    let mut sections = folder
        .split('/')
        .enumerate()
        .filter(|(_, s)| *s == "screens");
    if let Some((index, _)) = sections.next()
        && sections.next().is_none()
    {
        return format!(
            "device:{}",
            folder.split('/').take(index).collect::<Vec<_>>().join("/")
        );
    }
    format!("folder:{folder}")
}

pub(super) fn check(
    doc: &mut Document,
    catalog: &Value,
    system_id: u32,
    evidence: &[Value],
    snapshot: &str,
    complete_lists: Option<&Value>,
    plate_gaps: Vec<Value>,
) -> anyhow::Result<()> {
    let evidence = proof::Evidence {
        records: evidence,
        snapshot,
        complete_lists,
    };
    let mappings = validate(doc, catalog, system_id, evidence, plate_gaps)?;
    if !mappings.is_empty() {
        let mut manifest = doc.manifest.clone();
        manifest["schemaVersion"] = json!("0.6");
        for entry in manifest["contents"]["faceplates"]
            .as_array_mut()
            .into_iter()
            .flatten()
        {
            if let Some(changes) = mappings.get(text(&entry["containedType"])) {
                entry["listRemappings"] = Value::Array(changes.clone());
            }
        }
        doc.files
            .insert("bundle.json".into(), super::json_bytes(&manifest)?);
        doc.manifest = manifest;
    }
    Ok(())
}

fn graphics_index(doc: &Document) -> anyhow::Result<Value> {
    Ok(doc.manifest["contents"]["graphics"]
        .as_str()
        .and_then(|path| doc.files.get(path))
        .map(|bytes| serde_json::from_slice::<Value>(bytes))
        .transpose()?
        .unwrap_or_default())
}

fn definitions(doc: &Document) -> BTreeMap<&str, &Value> {
    array(&doc.manifest["contents"]["faceplates"])
        .iter()
        .map(|entry| (text(&entry["containedType"]), entry))
        .collect()
}

#[derive(Default)]
pub(super) struct CaptureEvidence {
    pub(super) records: Vec<Value>,
    pub(super) gaps: Vec<(String, String, String)>,
}

/// Requirements belong to a definition, but errors belong to each root
/// that reaches it. Start a fresh walk for every reviewed definition.
pub(super) fn capture_evidence(
    doc: &Document,
    system_id: u32,
    snapshot: &str,
) -> anyhow::Result<CaptureEvidence> {
    let graphics = graphics_index(doc)?;
    let entries = definitions(doc);
    let mut requirements = proof::Requirements::new();
    let mut gaps = BTreeMap::new();
    let paths = HashSet::new();
    for &token in entries.keys() {
        let mut walker = Walker {
            doc,
            system_id,
            path: token,
            paths: &paths,
            included: None,
            entries: &entries,
            requirements: &mut requirements,
            visited: HashSet::new(),
            gaps: gaps.entry(token).or_default(),
        };
        walker.faceplate(token, "");
    }
    Ok(proof::capture(
        doc,
        &graphics,
        &entries,
        &requirements,
        snapshot,
        gaps,
    ))
}

fn validate(
    doc: &Document,
    catalog: &Value,
    system_id: u32,
    evidence: proof::Evidence<'_>,
    plate_gaps: Vec<Value>,
) -> anyhow::Result<proof::Mappings> {
    let selected: HashSet<_> = doc
        .screens
        .iter()
        .map(|screen| text(&screen["sourcePath"]))
        .collect();
    let mut names = HashMap::<_, HashSet<_>>::new();
    let mut screens = HashMap::new();
    for entry in array(&catalog["screens"]) {
        let path = text(&entry["path"]);
        screens.insert(path, entry);
        names
            .entry((scope(path), text(&entry["name"])))
            .or_default()
            .insert(path);
    }
    let mut included: HashMap<_, HashSet<_>> = HashMap::new();
    for ((device, name), paths) in names {
        if paths.len() == 1 && paths.iter().all(|path| selected.contains(path)) {
            included.entry(device).or_default().insert(name);
        }
    }

    let graphics = graphics_index(doc)?;
    let paths = array(&graphics["graphics"])
        .iter()
        .map(|item| text(&item["file"]))
        .collect();
    let entries = definitions(doc);
    let mut gaps: Gaps = plate_gaps
        .into_iter()
        .map(|issue| {
            (
                text(&issue["path"]).into(),
                text(&issue["code"]).into(),
                text(&issue["message"]).into(),
            )
        })
        .collect();
    let mut requirements = proof::Requirements::new();
    for screen in &doc.screens {
        if gaps.len() >= MAX_GAPS {
            break;
        }
        let path = text(&screen["sourcePath"]);
        let Some(entry) = screens.get(path) else {
            gaps.insert((
                path.into(),
                "required-screen".into(),
                "The selected screen is unreadable.".into(),
            ));
            continue;
        };
        for issue in array(&entry["diagnostics"]) {
            gaps.insert((path.into(), "required-screen".into(), text(issue).into()));
        }
        for dependency in array(&entry["dependencies"]) {
            let target = text(&dependency["path"]);
            if !selected.contains(target) {
                let reason = text(&dependency["reason"]);
                gaps.insert((
                    path.into(),
                    "required-screen".into(),
                    format!("{reason} requires '{target}'."),
                ));
            }
        }
        let mut walker = Walker {
            doc,
            path,
            paths: &paths,
            entries: &entries,
            system_id,
            included: included.get(&scope(path)),
            requirements: &mut requirements,
            visited: HashSet::new(),
            gaps: &mut gaps,
        };
        let name = text(&screen["name"]);
        for warning in array(&screen["diagnostics"]) {
            if let Some((owner, group)) = text(warning).split_once(" contains a malformed ") {
                walker.gap("unverified-dependency", owner, format!("A {group}"));
            }
        }
        let root = &screen["root"];
        walker.visit(root, &root["properties"]["ValueConverters"], name);
    }
    let mappings = proof::verify(doc, &graphics, &entries, &requirements, evidence, &mut gaps);
    finish(gaps)?;
    Ok(mappings)
}

fn finish(gaps: Gaps) -> anyhow::Result<()> {
    if gaps.is_empty() {
        return Ok(());
    }
    Err(Incomplete(
        gaps.into_iter()
            .take(MAX_GAPS)
            .map(|(path, code, message)| json!({"path":path,"code":code,"message":message}))
            .collect(),
    )
    .into())
}

struct Walker<'a> {
    doc: &'a Document,
    path: &'a str,
    paths: &'a HashSet<&'a str>,
    included: Option<&'a HashSet<&'a str>>,
    entries: &'a BTreeMap<&'a str, &'a Value>,
    system_id: u32,
    visited: HashSet<String>,
    requirements: &'a mut proof::Requirements,
    gaps: &'a mut Gaps,
}

fn field<'a>(value: &'a Value, key: &str) -> &'a Value {
    value
        .get(key)
        .or_else(|| {
            value.as_object()?.iter().find_map(|(name, v)| {
                name.strip_prefix(key)
                    .is_some_and(|suffix| suffix.starts_with(" AS "))
                    .then_some(v)
            })
        })
        .unwrap_or(&Value::Null)
}

fn graphic(property: &str) -> bool {
    matches!(property, "Graphic" | "AlternateGraphic")
}

fn target(kind: &str, property: &str) -> bool {
    graphic(property)
        || matches!(
            (kind, property),
            ("HmiScreenWindow", "Screen") | ("HmiFaceplateContainer", "ContainedType")
        )
}

fn list_id(value: &Value) -> Option<i32> {
    if let Some(s) = value.as_str() {
        return s
            .bytes()
            .all(|c| c.is_ascii_digit())
            .then(|| s.parse().ok())
            .flatten();
    }
    i32::try_from(value.as_u64()?).ok()
}

impl Walker<'_> {
    fn gap(&mut self, code: &'static str, location: &str, message: String) {
        if self.gaps.len() < MAX_GAPS {
            self.gaps.insert((
                self.path.to_owned(),
                code.into(),
                format!("{location}: {message}"),
            ));
        }
    }

    fn unknown(&mut self, location: &str, property: &str) {
        self.gap(
            "unverified-dependency",
            location,
            format!("Cannot bound the resource targets of '{property}'."),
        );
    }

    fn visit(&mut self, node: &Value, converters: &Value, location: &str) {
        if self.gaps.len() >= MAX_GAPS {
            return;
        }
        self.visit_properties(
            &node["properties"],
            text(&node["objectType"]),
            converters,
            location,
        );
        for child in array(&node["children"]) {
            self.visit(
                child,
                converters,
                &format!("{location}/{}", text(&child["name"])),
            );
        }
    }

    fn visit_properties(&mut self, props: &Value, kind: &str, converters: &Value, location: &str) {
        if self.gaps.len() >= MAX_GAPS {
            return;
        }
        for property in ["Graphic", "AlternateGraphic"] {
            self.candidate(property, field(props, property), location, None);
        }
        if kind == "HmiSymbolicIOField" {
            let reference = field(props, "ResourceList");
            if !reference.is_null() && reference != "" {
                self.list(reference, "Text", location);
            }
        }
        if kind == "HmiFaceplateContainer" {
            self.faceplate(text(field(props, "ContainedType")), location);
        }
        if let Some(bindings) = props["Dynamics"].as_object() {
            for (key, binding) in bindings {
                if !binding.is_object() {
                    continue;
                }
                let property = field(binding, "Property")
                    .as_str()
                    .map_or(key.as_str(), |s| s.trim_start_matches('.'));
                let mode = text(field(binding, "ObjectType"));
                if mode == "HmiResourceListDynamic" {
                    self.list(field(binding, "ResourceList"), property, location);
                } else if target(kind, property) {
                    self.dynamic(binding, mode, property, converters, location);
                }
            }
        }
        // Projection moves one group into children. A retained Items or Layers
        // mapping can still carry dependencies even when it is not rendered.
        for group in ["Layers", "Items"] {
            if let Some(children) = props[group].as_object() {
                for (name, child) in children {
                    if child.is_object() {
                        self.visit_properties(
                            child,
                            text(field(child, "ObjectType")),
                            converters,
                            &format!("{location}/{name}"),
                        );
                    } else {
                        self.gap(
                            "unverified-dependency",
                            location,
                            format!("A {group} entry is unreadable."),
                        );
                    }
                }
            }
        }
    }

    fn dynamic(
        &mut self,
        binding: &Value,
        mode: &str,
        property: &str,
        converters: &Value,
        location: &str,
    ) {
        if mode == "HmiFlashingDynamic" {
            for key in ["Value", "AlternateValue"] {
                self.candidate(property, field(binding, key), location, None);
            }
            return;
        }
        let source = field(binding, "ValueConverter");
        let converter = source.as_str().map_or(source, |name| &converters[name]);
        if matches!(mode, "HmiTagDynamic" | "HmiExpressionDynamic")
            && converter.get("Expression").is_none()
            && let Some(entries) = converter["Entries"].as_object()
        {
            for row in entries.values() {
                for key in ["Value", "AlternateValue"] {
                    self.candidate(property, field(row, key), location, None);
                }
            }
            self.candidate(property, field(converter, "Default"), location, None);
        } else {
            self.unknown(location, property);
        }
    }

    fn candidate(&mut self, property: &str, value: &Value, location: &str, owner: Option<&Value>) {
        if value.is_null() || value == "" {
            return;
        }
        let name = if graphic(property) && value.is_object() {
            value["graphic"].as_str()
        } else {
            value.as_str()
        };
        let Some(name) = name else {
            return self.unknown(location, property);
        };
        if name.is_empty() {
            return;
        }
        match property {
            "Screen" => {
                if !self.included.is_some_and(|names| names.contains(name)) {
                    self.gap(
                        "required-screen",
                        location,
                        format!("Screen target '{name}' is not uniquely included."),
                    );
                }
            }
            "ContainedType" => self.unknown(location, property),
            _ => {
                let available = if let Some(key) = name.strip_prefix(GRAPHIC_PREFIX) {
                    if let Some(package) = owner {
                        self.require(package, proof::Reference::graphic(key));
                        return;
                    }
                    self.doc.graphics.contains_key(key)
                } else if let Some(package) = owner {
                    let directory = text(&package["path"]).trim_end_matches("definition.json");
                    let path = format!("{directory}{name}");
                    array(&package["files"]).iter().any(|file| file == &path)
                } else {
                    self.paths.contains(name)
                };
                if !available {
                    self.gap(
                        "required-graphic",
                        location,
                        format!("Graphic '{name}' is unavailable or ambiguous."),
                    );
                }
            }
        }
    }

    fn list(&mut self, reference: &Value, property: &str, location: &str) {
        let graphic = property.to_ascii_lowercase().ends_with("graphic");
        let (kind, code) = if graphic {
            ("graphic", "required-graphic-list")
        } else {
            ("text", "required-text-list")
        };
        let (name, key) = if let Some(name) = reference.as_str().filter(|s| !s.is_empty()) {
            (name.to_owned(), json!(name))
        } else if let (Some(owner), Some(id)) = (
            list_id(&reference["objectId"]),
            list_id(&reference["elementId"]),
        ) {
            (
                format!("list-{owner}-{id}"),
                json!({"objectId":owner,"elementId":id}),
            )
        } else {
            return self.unknown(location, property);
        };
        let Some((name, list)) = self.doc.lists.definition(&key, graphic) else {
            self.gap(
                code,
                location,
                format!("The {kind} list '{name}' is unavailable or ambiguous."),
            );
            return;
        };
        for row in array(&list["entries"])
            .iter()
            .chain(list.get("default"))
            .filter(|v| !v.is_null())
        {
            if graphic && let Some(key) = row["graphic"].as_str().filter(|s| !s.is_empty()) {
                if !self.doc.graphics.contains_key(key) {
                    self.gap(
                        "required-graphic",
                        location,
                        format!("Graphic list '{name}' needs '{key}'."),
                    );
                }
            } else if graphic
                || row["text"]
                    .as_object()
                    .is_none_or(|values| values.is_empty())
            {
                self.gap(
                    code,
                    location,
                    format!("A row or default of list '{name}' is unavailable."),
                );
            }
        }
    }
}
