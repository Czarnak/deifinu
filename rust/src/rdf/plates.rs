//! Saved definitions fill unresolved VCI tokens and verify nested links. Decode every
//! reachable child before publishing a root. Never fill in missing children by
//! name from a different source or change a registry decision.
use super::*;
use crate::bundle::{ResourceLists, array};
use anyhow::bail;
use catalog::{Reader, Record};
use serde_json::{Value, json};

mod capture;
mod dynamics;
mod interface;
mod names;
mod parts;
mod scripts;
#[cfg(test)]
mod tests;
mod visual;

type Files = BTreeMap<String, Vec<u8>>;
// Snapshotting rejects case-insensitive duplicates. Normalize lookups only,
// retaining the exact on-disk spellings in the inspected compile's stamp.
fn faceplate_files(files: &Files) -> HashMap<String, &[u8]> {
    files
        .iter()
        .filter(|(path, _)| path.starts_with("faceplates/"))
        .map(|(path, bytes)| (path.to_ascii_lowercase(), bytes.as_slice()))
        .collect()
}

struct Source<'a> {
    faceplates: HashMap<String, &'a [u8]>,
    identity: &'a identity::Identity,
    graphics: HashMap<u32, (&'a str, &'a [u8])>,
    lists: ResourceLists,
    texts: Option<lists::Texts>,
    start: Instant,
}

struct Capture<'a, 'b> {
    source: &'a Source<'b>,
    assets: Files,
    children: Vec<(u32, String)>,
    warnings: BTreeMap<&'static str, &'static str>,
    remaining: usize,
}

impl Capture<'_, '_> {
    // Limit expansion of ID references (text, graphics, handlers) before
    // inserting a copy. Source bytes alone would not bound the projected size.
    fn reserve(&mut self, cost: usize) -> Result<()> {
        self.remaining = self
            .remaining
            .checked_sub(cost)
            .context("Compiled faceplate expansion exceeds the limit.")?;
        Ok(())
    }

    fn decode(&mut self, id: u32, token: &str) -> Result<Value> {
        let (kind, version) = token
            .rsplit_once("_V_")
            .context("Missing compiled faceplate version.")?;
        let version = version.replace('_', ".");
        let bytes = self
            .source
            .faceplates
            .get(&format!("faceplates/faceplate_{id}.rdf"))
            .context("Missing compiled faceplate file.")?;
        ensure!(
            bytes.len() <= 16 * MIB,
            "Compiled faceplate file exceeds the limit."
        );
        let roots = catalog::roots(bytes, false, self.source.start)?;
        let screen = roots
            .iter()
            .find(|r| r.kind == 273)
            .context("Missing compiled faceplate root.")?;
        ensure!(
            roots.len() == 3
                && screen.instance == id
                && roots.iter().all(|r| r.kind == 273 || r.instance == 0),
            "Unsupported compiled faceplate identity."
        );
        let mut custom = catalog::unique(&roots, 322, 0x01000010)?.payload();
        ensure!(
            custom.word()? == 0,
            "Custom faceplate types are unsupported."
        );
        custom.end()?;
        let entries = screen.children()?;
        ensure!(
            entries
                .iter()
                .all(|r| r.instance == 0
                    && matches!(r.kind, 274 | 275 | 276 | 277 | 288 | 293 | 336)),
            "Unsupported compiled faceplate catalog."
        );
        let mut definition = json!({"type":kind,"version":version,"compiledName":token,"unresolved":[],"customTypes":[]});
        self.interface(
            catalog::unique(&roots, 321, 0x02000010)?.payload(),
            &entries,
            &mut definition,
        )?;
        self.visual(&entries, &mut definition)?;
        ensure!(
            definition["faceplate"]["properties"]["Name"] == token,
            "Compiled faceplate name does not match the capture."
        );
        crate::bundle::validate_faceplate(&definition)?;
        Ok(definition)
    }
}

fn graphic_paths<'a>(value: &'a Value, used: &mut HashSet<&'a str>) {
    match value {
        Value::Array(values) => {
            for value in values {
                graphic_paths(value, used);
            }
        }
        Value::Object(props) => {
            if let Some(name) = props.get("graphic").and_then(Value::as_str) {
                used.insert(name);
            }
            for item in props.values() {
                graphic_paths(item, used);
            }
        }
        _ => {}
    }
}

struct Package {
    ports: parts::Ports,
    metadata: Value,
    files: Files,
    depth: usize,
    warnings: BTreeMap<&'static str, &'static str>,
}
struct Graph<'a> {
    source: Source<'a>,
    // A materialized registry definition keeps its original path and bytes.
    // Unmaterialized choices still constrain every transitive child.
    pinned: Option<&'a BTreeMap<String, Option<String>>>,
    existing: HashMap<&'a str, &'a Value>,
    output: Option<&'a Files>,
    ids: HashMap<&'a str, u32>,
    // None marks a failed or active entry. Repeated edges cannot cause
    // exponential work and cycles cannot resolve to a partially read capture.
    packages: BTreeMap<String, Option<Package>>,
    remaining: usize,
}

impl<'a> Graph<'a> {
    fn new(source: Source<'a>) -> Self {
        let mut ids = HashMap::new();
        let mut duplicates = HashSet::new();
        for (&id, name) in &source.identity.faceplates {
            if ids.insert(name.as_str(), id).is_some() {
                duplicates.insert(name.as_str());
            }
        }
        ids.retain(|name, _| !duplicates.contains(name));
        Self {
            source,
            pinned: None,
            existing: HashMap::new(),
            output: None,
            ids,
            packages: BTreeMap::new(),
            remaining: 64 * MIB,
        }
    }

    fn load(&mut self, token: &str, depth: usize) -> Result<()> {
        check(self.source.start)?;
        ensure!(depth < 8, "Compiled faceplate nesting exceeds the limit.");
        if let Some(entry) = self.packages.get(token) {
            let existing = entry
                .as_ref()
                .context("Cyclic or incomplete compiled faceplate dependency.")?;
            ensure!(
                depth + existing.depth < 8,
                "Compiled faceplate nesting exceeds the limit."
            );
            return Ok(());
        }
        let id = *self.ids.get(token).context(
            "Unidentified or ambiguous compiled faceplate, or existing registry choice.",
        )?;
        ensure!(
            token.len() <= 1024 && self.packages.len() < 1024,
            "Compiled faceplate count or name exceeds the limit."
        );
        self.packages.insert(token.to_owned(), None);
        let mut capture = Capture {
            source: &self.source,
            assets: Files::new(),
            children: Vec::new(),
            warnings: BTreeMap::new(),
            remaining: 32 * MIB,
        };
        let definition = capture.decode(id, token)?;
        let Capture {
            mut assets,
            children,
            warnings,
            ..
        } = capture;
        // A converter table can exist without any binding. Only include
        // graphics actually referenced by the materialized definition.
        if !assets.is_empty() {
            let mut used = HashSet::new();
            graphic_paths(&definition, &mut used);
            assets.retain(|name, _| used.contains(name.as_str()));
        }
        let bytes = json_bytes(&definition).context("Compiled definition exceeds the limit.")?;
        let link_budget = children
            .iter()
            .map(|(_, token)| 2048 + token.len() * 4)
            .sum::<usize>();
        self.remaining = self
            .remaining
            .checked_sub(link_budget + bytes.len() + assets.values().map(Vec::len).sum::<usize>())
            .context("Combined faceplate size exceeds the limit.")?;
        let hash = crate::registry::content_hash(&bytes, &assets)?;
        if let Some(choice) = self.pinned.and_then(|pins| pins.get(token)) {
            ensure!(
                choice.as_ref() == Some(&hash),
                "A registry conflict or different selected variant prevents this Saved link."
            );
        }
        let (mut metadata, files) = if let Some(&prior) = self.existing.get(token) {
            let path = prior["path"]
                .as_str()
                .context("Missing registry package path.")?;
            let dir = path
                .strip_suffix("definition.json")
                .context("Invalid registry package path.")?;
            let output = self.output.context("Missing registry package files.")?;
            let expected = array(&prior["files"])
                .iter()
                .filter_map(Value::as_str)
                .collect::<HashSet<_>>();
            // Match source bytes in addition to the semantic hash. Preserve
            // existing choices, including package-local graphics, unchanged.
            ensure!(
                prior["contentHash"] == hash
                    && prior["type"] == definition["type"]
                    && prior["version"] == definition["version"]
                    && output.get(path) == Some(&bytes)
                    && expected.len() == assets.len()
                    && assets.iter().all(|(name, data)| {
                        let path = format!("{dir}{name}");
                        expected.contains(path.as_str()) && output.get(&path) == Some(data)
                    }),
                "The registry definition or graphics differ from this Saved capture."
            );
            (prior.clone(), Files::new())
        } else {
            let folder = format!("faceplates/rdf-{id}/{hash}");
            let path = format!("{folder}/definition.json");
            let mut files = assets
                .into_iter()
                .map(|(name, data)| (format!("{folder}/{name}"), data))
                .collect::<Files>();
            let metadata = json!({
                "type":definition["type"],"version":definition["version"],
                "containedType":token,"contentHash":hash,"path":path,
                "files":files.keys().collect::<Vec<_>>(),"versionGuid":null
            });
            files.insert(path, bytes);
            (metadata, files)
        };
        let interfaces = parts::Interfaces::read(&definition)?;
        drop(definition);
        let mut links = Vec::new();
        let mut height = 0;
        for (item, child) in children {
            self.load(&child, depth + 1)?;
            let child = self.packages[&child]
                .as_ref()
                .context("Invalid compiled child faceplate.")?;
            interfaces.check(item, &child.ports)?;
            height = height.max(child.depth + 1);
            let data = &child.metadata;
            links.push(json!({
                "itemId":item.to_string(),"type":data["type"],"version":data["version"],
                "containedType":data["containedType"],"path":data["path"],"contentHash":data["contentHash"]
            }));
        }
        ensure!(
            metadata.get("children").is_none() || array(&metadata["children"]) == links,
            "Existing child links disagree with the Saved capture."
        );
        if !links.is_empty() {
            metadata["children"] = Value::Array(links);
        }
        self.packages.insert(
            token.to_owned(),
            Some(Package {
                ports: interfaces.ports,
                metadata,
                files,
                depth: height,
                warnings,
            }),
        );
        Ok(())
    }

    // Drain only the closure of a successfully resolved root. Failed graphs
    // can leave decoded children in the cache, but never in the published files.
    fn take(&mut self, token: &str, entries: &mut Vec<Package>) -> Result<()> {
        if let Some(package) = self.packages.get_mut(token).and_then(Option::take) {
            for child in array(&package.metadata["children"]) {
                self.take(
                    child["containedType"]
                        .as_str()
                        .context("Invalid child link.")?,
                    entries,
                )?;
            }
            entries.push(package);
        }
        Ok(())
    }
}

fn visit(node: &mut Value, action: &mut impl FnMut(&mut Value)) {
    if node["faceplateType"].is_string() {
        action(node)
    }
    if let Some(children) = node["children"].as_array_mut() {
        for child in children {
            visit(child, action);
        }
    }
}

pub(super) fn project(
    files: &Files,
    identity: &identity::Identity,
    graphics: &Value,
    lists: Option<&Value>,
    bundle: &mut crate::vci::Bundle,
    start: Instant,
) -> Result<()> {
    let output = &mut bundle.files;
    let read = |path: &str| -> Result<Value> {
        Ok(serde_json::from_slice(
            output.get(path).context("Missing VCI projection.")?,
        )?)
    };
    let mut manifest = read("bundle.json")?;
    let inventory_path = manifest["contents"]["inventory"]
        .as_str()
        .context("Missing VCI inventory path.")?
        .to_owned();
    let mut inventory = read(&inventory_path)?;
    let screens = manifest["contents"]["screens"]
        .as_array()
        .context("Missing screens.")?
        .clone();
    let mut blocked = HashSet::new();
    let refs = manifest["contents"]["faceplates"]
        .as_array_mut()
        .context("Missing faceplate index.")?;
    let mut existing = HashMap::new();
    let mut positions = HashMap::new();
    for (index, entry) in refs.iter().enumerate() {
        if let Some(token) = entry["containedType"].as_str() {
            if existing.insert(token, entry).is_some() {
                blocked.insert(token.to_owned());
            }
            positions.insert(token.to_owned(), index);
        }
    }
    let mut requests = BTreeMap::new();
    for screen in &screens {
        let path = screen.as_str().context("Missing screen path.")?;
        let mut projection = read(path)?;
        visit(&mut projection["root"], &mut |node| {
            let token = node["faceplateType"].as_str().unwrap();
            let status = &node["faceplate"]["status"];
            if status == "resolved"
                && existing.get(token).is_some_and(|entry| {
                    entry["path"] == node["faceplate"]["path"]
                        && entry["contentHash"] == node["faceplate"]["contentHash"]
                })
                || status == "missing" && !existing.contains_key(token)
            {
                requests.entry(token.to_owned()).or_insert(path);
            } else {
                blocked.insert(token.to_owned());
            }
        });
    }
    if requests.is_empty() {
        return Ok(());
    }
    let mut images = HashMap::new();
    for image in array(&graphics["graphics"]) {
        let Some(id) = image["id"].as_u64().and_then(|v| u32::try_from(v).ok()) else {
            continue;
        };
        let path = image["file"]
            .as_str()
            .context("Missing compiled graphic path.")?;
        let format = image["format"]
            .as_str()
            .context("Missing compiled graphic type.")?;
        ensure!(
            matches!(format, "png" | "svg")
                && images
                    .insert(
                        id,
                        (
                            format,
                            output
                                .get(path)
                                .context("Missing compiled graphic.")?
                                .as_slice()
                        )
                    )
                    .is_none(),
            "Invalid compiled graphic."
        );
    }
    // A malformed text library prevents text-dependent definitions only.
    let source = Source {
        faceplates: faceplate_files(files),
        identity,
        graphics: images,
        lists: ResourceLists::from(lists.cloned().unwrap_or_default()),
        texts: lists::texts(files, start).ok(),
        start,
    };
    let mut graph = Graph::new(source);
    graph.ids.retain(|name, _| !blocked.contains(*name));
    graph.existing = existing;
    graph.pinned = Some(&bundle.registry_pins);
    graph.output = Some(output);
    let mut links = BTreeMap::new();
    let diagnostics = inventory["diagnostics"]
        .as_array_mut()
        .context("Missing inventory diagnostics.")?;
    for (token, path) in requests {
        check(start)?;
        match graph.load(&token, 0) {
            Ok(()) => {
                let entry = &graph.packages[&token]
                    .as_ref()
                    .context("Missing decoded root.")?
                    .metadata;
                let link = json!({"status":"resolved","path":entry["path"],"contentHash":entry["contentHash"]});
                links.insert(token, link);
            }
            Err(error) => {
                let name = token.chars().take(128).collect::<String>();
                let message = format!("Could not attach Saved faceplate '{name}': {error}");
                diagnostics
                    .push(json!({"code":"rdf-faceplate-invalid","path":path,"message":message}));
            }
        }
    }
    let mut entries = Vec::new();
    for token in links.keys() {
        graph.take(token, &mut entries)?;
    }
    drop(graph);
    for package in entries {
        for (code, message) in package.warnings {
            diagnostics
                .push(json!({"code":code,"path":package.metadata["path"],"message":message}));
        }
        for (path, bytes) in package.files {
            ensure!(
                output.insert(path, bytes).is_none(),
                "Compiled definition path collision."
            );
        }
        let token = package.metadata["containedType"]
            .as_str()
            .context("Missing compiled name.")?;
        if let Some(index) = positions.get(token) {
            refs[*index] = package.metadata;
        } else {
            refs.push(package.metadata);
        }
    }
    diagnostics.retain(|d| {
        d["code"] != "faceplate-missing"
            || !d["message"]
                .as_str()
                .and_then(|m| m.strip_prefix("Could not resolve faceplate '"))
                .and_then(|m| m.split_once("'. "))
                .is_some_and(|(token, _)| links.contains_key(token))
    });
    let mut count = 0u64;
    if !links.is_empty() {
        for screen in screens {
            check(start)?;
            let path = screen.as_str().context("Invalid screen path.")?;
            let mut projection: Value = serde_json::from_slice(&output[path])?;
            let before = count;
            visit(&mut projection["root"], &mut |node| {
                if node["faceplate"]["status"] == "missing"
                    && let Some(link) = links.get(node["faceplateType"].as_str().unwrap())
                {
                    node["faceplate"] = link.clone();
                    count += 1;
                }
            });
            if before != count {
                output.insert(path.to_owned(), json_bytes(&projection)?);
            }
        }
    }
    let stats = &mut inventory["faceplates"];
    stats["types"] = json!(refs.len());
    stats["resolved"] = json!(stats["resolved"].as_u64().unwrap_or(0) + count);
    stats["missing"] = json!(
        stats["missing"]
            .as_u64()
            .unwrap_or(0)
            .checked_sub(count)
            .context("Unexpected faceplate inventory count.")?
    );
    manifest["schemaVersion"] = json!("0.6");
    output.insert(inventory_path, json_bytes(&inventory)?);
    output.insert("bundle.json".into(), json_bytes(&manifest)?);
    check(start)
}
