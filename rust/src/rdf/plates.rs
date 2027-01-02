//! Decode Saved captures for review. Published bundles only use selections
//! from the same immutable registry snapshot for roots and nested entries.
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
    assets: BTreeMap<String, &'b [u8]>,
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

    fn decode(&mut self, id: u32, token: &str, bytes: &[u8]) -> Result<Value> {
        let (kind, version) = token
            .rsplit_once("_V_")
            .context("Missing compiled faceplate version.")?;
        let version = version.replace('_', ".");
        ensure!(
            bytes.len() <= 32 * MIB,
            "RDF input exceeds the 32 MiB file limit."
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
        // The review token binds the serialized file, not just its semantic
        // content hash. Reserve the mapper's field order before decoding the
        // interface needed by the visual and script projections.
        let mut definition = json!({
            "type":kind, "version":version, "compiledName":token,
            "faceplate":null, "screenItems":[], "unresolved":[],
            "localTags":[], "interface":[], "customTypes":[]
        });
        self.interface(
            catalog::unique(&roots, 321, 0x02000010)?.payload(),
            &entries,
            &mut definition,
        )?;
        self.visual(&entries, &mut definition)?;
        ensure!(
            definition["faceplate"]["properties"]["Name"] == token,
            "The compiled screen name does not match the requested faceplate type and version."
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

const CAPTURE_LIMIT: &str = "The capture exceeds its file or catalog byte limit.";

fn capture_balance(remaining: usize, lengths: impl IntoIterator<Item = usize>) -> Result<usize> {
    lengths.into_iter().try_fold(remaining, |balance, length| {
        ensure!(length <= 16 * MIB, CAPTURE_LIMIT);
        balance.checked_sub(length).context(CAPTURE_LIMIT)
    })
}

struct Package {
    interfaces: parts::Interfaces,
    metadata: Value,
    files: Files,
    linked: bool,
    warnings: BTreeMap<&'static str, &'static str>,
}
struct Graph<'a> {
    source: Source<'a>,
    ids: HashMap<&'a str, u32>,
    packages: BTreeMap<String, Package>,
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
            ids,
            packages: BTreeMap::new(),
            remaining: 128 * MIB,
        }
    }

    fn load(&mut self, token: &str, bytes: &[u8]) -> Result<()> {
        check(self.source.start)?;
        let id = *self
            .ids
            .get(token)
            .context("Unidentified or ambiguous compiled faceplate.")?;
        ensure!(
            token.len() <= 1024 && self.packages.len() < 1024,
            "Compiled faceplate count or name exceeds the limit."
        );
        let mut capture = Capture {
            source: &self.source,
            assets: BTreeMap::new(),
            children: Vec::new(),
            warnings: BTreeMap::new(),
            remaining: 32 * MIB,
        };
        let definition = capture.decode(id, token, bytes)?;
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
        let bytes = json_bytes(&definition).context(CAPTURE_LIMIT)?;
        let remaining = capture_balance(
            self.remaining,
            std::iter::once(bytes.len()).chain(assets.values().map(|bytes| bytes.len())),
        )?;
        let assets: Files = assets
            .into_iter()
            .map(|(name, data)| (name, data.to_vec()))
            .collect();
        let hash = crate::registry::content_hash(&bytes, &assets)?;
        let (mut metadata, files) = {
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
        if !children.is_empty() {
            metadata["children"] = Value::Array(
                children
                    .into_iter()
                    .map(|(item, token)| json!({"itemId":item.to_string(),"containedType":token}))
                    .collect(),
            );
        }
        self.packages.insert(
            token.to_owned(),
            Package {
                interfaces,
                metadata,
                files,
                linked: false,
                warnings,
            },
        );
        self.remaining = remaining;
        Ok(())
    }

    // A decoded parent is still reviewable when a child is unavailable, but
    // only a complete, acyclic, type-checked graph can supply reuse evidence.
    fn validate_links<'links>(
        &'links self,
        token: &'links str,
        visiting: &mut Vec<&'links str>,
        verified: &mut HashMap<String, usize>,
    ) -> Result<usize> {
        check(self.source.start)?;
        ensure!(
            visiting.len() < 8 && !visiting.contains(&token),
            "A nested faceplate chain is cyclic or exceeds the supported depth."
        );
        if let Some(&height) = verified.get(token) {
            ensure!(
                visiting.len() + height <= 8,
                "A nested faceplate chain exceeds the supported depth."
            );
            return Ok(height);
        }
        let package = self
            .packages
            .get(token)
            .with_context(|| format!("Nested faceplate '{token}' is missing or ambiguous."))?;
        visiting.push(token);
        let mut height = 1;
        for child in array(&package.metadata["children"]) {
            let name = child["containedType"]
                .as_str()
                .context("Invalid child link.")?;
            let item = child["itemId"].as_str().context("Missing child item ID.")?;
            height = height.max(1 + self.validate_links(name, visiting, verified)?);
            package
                .interfaces
                .check(item, &self.packages[name].interfaces.ports)?;
        }
        visiting.pop();
        verified.insert(token.to_owned(), height);
        Ok(height)
    }
}

// Plan only from the selected registry snapshot. Saved bytes supply resources
// and capture evidence, never a substitute for an unselected definition.
struct RegistryPlan<'a> {
    bundle: &'a crate::vci::Bundle,
    entries: &'a mut Vec<Value>,
    positions: HashMap<String, usize>,
    complete: HashMap<String, (parts::Ports, usize)>,
    visiting: HashSet<String>,
    staged: Files,
    remaining: usize,
    start: Instant,
}

#[derive(Debug)]
struct InvalidPart;

impl std::fmt::Display for InvalidPart {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        out.write_str("A named faceplate part uses behavior that the viewer cannot replay.")
    }
}

impl RegistryPlan<'_> {
    fn index(&mut self, token: &str) -> Result<usize> {
        use crate::vci::{Registry as _, Resolution};
        let pin = self
            .bundle
            .registry_pins
            .get(token)
            .and_then(Option::as_ref)
            .with_context(|| format!("Nested faceplate '{token}' is missing or ambiguous."))?;
        let registry = self
            .bundle
            .registry
            .as_ref()
            .context("Missing faceplate registry.")?;
        let Resolution::Resolved {
            mut metadata,
            files,
            ..
        } = registry.resolve(token)?
        else {
            bail!("Nested faceplate '{token}' is missing or ambiguous.");
        };
        ensure!(
            metadata["contentHash"] == *pin && metadata["containedType"] == token,
            "The nested faceplate selection is inconsistent."
        );
        if let Some(&index) = self.positions.get(token) {
            ensure!(
                self.entries[index]["contentHash"] == *pin,
                "Mismatched registry selection."
            );
            return Ok(index);
        }
        let index = self.entries.len();
        let folder = format!("faceplates/{:04}/{pin}", index + 1);
        let mut assets = Vec::new();
        for (relative, bytes) in files {
            self.remaining = self
                .remaining
                .checked_sub(bytes.len())
                .context("Combined faceplate size exceeds the limit.")?;
            let path = format!("{folder}/{relative}");
            if relative.starts_with("graphics/") {
                assets.push(path.clone());
            } else {
                ensure!(relative == "definition.json", "Unexpected registry file.");
            }
            ensure!(
                self.staged.insert(path, bytes).is_none(),
                "Faceplate registry path collision."
            );
        }
        metadata["path"] = json!(format!("{folder}/definition.json"));
        metadata["files"] = json!(assets);
        self.entries.push(metadata);
        self.positions.insert(token.to_owned(), index);
        Ok(index)
    }

    fn visit(&mut self, token: &str, depth: usize) -> Result<()> {
        check(self.start)?;
        if let Some((_, height)) = self.complete.get(token) {
            ensure!(
                depth + height <= 8,
                "A nested faceplate chain exceeds the supported depth."
            );
            return Ok(());
        }
        ensure!(
            depth < 8 && self.visiting.insert(token.to_owned()),
            "A nested faceplate chain is cyclic or exceeds the supported depth."
        );
        let index = self.index(token)?;
        let path = self.entries[index]["path"]
            .as_str()
            .context("Missing faceplate path.")?;
        let bytes = self
            .staged
            .get(path)
            .context("The faceplate definition is missing.")?;
        let definition: Value = serde_json::from_slice(bytes)?;
        crate::bundle::validate_faceplate(&definition)?;
        let interfaces = parts::Interfaces::read(&definition).context(InvalidPart)?;
        let items = array(&definition["screenItems"]);
        let mut ids = HashSet::new();
        let mut duplicates = HashSet::new();
        for item in items {
            if let Some(id) = item_id(item)
                && !ids.insert(id.clone())
            {
                duplicates.insert(id);
            }
        }
        let mut links = Vec::new();
        let mut height = 1;
        for item in items
            .iter()
            .filter(|item| item["type"] == "HmiFaceplateContainer")
        {
            let id = item_id(item)
                .filter(|id| !id.is_empty() && !duplicates.contains(id))
                .context("A nested container requires a unique element ID.")?;
            let child = item["properties"]["ContainedType"]
                .as_str()
                .filter(|name| !name.trim().is_empty())
                .context("A nested container requires an exact compiled type and version.")?;
            self.visit(child, depth + 1)?;
            let (ports, child_height) = &self.complete[child];
            interfaces.check(&id, ports).context(InvalidPart)?;
            height = height.max(child_height + 1);
            let entry = &self.entries[self.positions[child]];
            self.remaining = self
                .remaining
                .checked_sub(2048 + child.len() * 4)
                .context("Nested faceplate links exceed the size limit.")?;
            links.push(json!({
                "itemId":id,"type":entry["type"],"version":entry["version"],
                "containedType":child,"contentHash":entry["contentHash"],"path":entry["path"]
            }));
        }
        if !links.is_empty() {
            self.entries[index]["children"] = Value::Array(links);
        }
        self.visiting.remove(token);
        self.complete
            .insert(token.to_owned(), (interfaces.ports, height));
        Ok(())
    }

    // Links are shared across the bundle, but the first placement of a
    // definition on each screen owns its missing-asset diagnostics.
    fn check_graphics(
        &self,
        token: &str,
        path: &str,
        location: &str,
        visited: &mut HashSet<String>,
        gaps: &mut std::collections::BTreeSet<(String, &'static str, String)>,
    ) -> Result<()> {
        let entry = &self.entries[self.positions[token]];
        let hash = entry["contentHash"]
            .as_str()
            .context("Missing registry hash.")?;
        if !visited.insert(hash.to_owned()) {
            return Ok(());
        }
        let registry = self
            .bundle
            .registry
            .as_ref()
            .context("Missing faceplate registry.")?;
        for asset in registry.missing_graphics(hash) {
            gaps.insert((
                path.to_owned(),
                "required-graphic",
                format!("{location}: Faceplate asset '{asset}' is unavailable."),
            ));
        }
        for child in array(&entry["children"]) {
            let id = child["itemId"]
                .as_str()
                .context("Missing nested item ID.")?;
            let token = child["containedType"]
                .as_str()
                .context("Missing nested faceplate type.")?;
            self.check_graphics(
                token,
                path,
                &format!("{location}/{id}/{token}"),
                visited,
                gaps,
            )?;
        }
        Ok(())
    }
}

fn item_id(item: &Value) -> Option<String> {
    match &item["elementId"] {
        Value::String(id) => Some(id.clone()),
        Value::Number(id) => id
            .as_i64()
            .filter(|id| id.unsigned_abs() <= 9_007_199_254_740_991)
            .map(|id| id.to_string()),
        _ => None,
    }
}

fn relink(node: &mut Value, paths: &HashMap<&str, &str>) -> bool {
    let mut changed = false;
    if let Some(path) = node["faceplate"]["path"]
        .as_str()
        .and_then(|path| paths.get(path))
    {
        node["faceplate"]["path"] = json!(path);
        changed = true;
    }
    if let Some(children) = node["children"].as_array_mut() {
        for child in children {
            changed |= relink(child, paths);
        }
    }
    changed
}

pub(super) fn project(
    _files: &Files,
    _identity: &identity::Identity,
    _graphics: &Value,
    _lists: Option<&Value>,
    bundle: &mut crate::vci::Bundle,
    start: Instant,
) -> Result<()> {
    let read = |path: &str| -> Result<Value> {
        Ok(serde_json::from_slice(
            bundle.files.get(path).context("Missing VCI projection.")?,
        )?)
    };
    let mut manifest = read("bundle.json")?;
    let screens = array(&manifest["contents"]["screens"]).to_vec();
    let mut positions = HashMap::new();
    let mut blocked = HashSet::new();
    let entries = manifest["contents"]["faceplates"]
        .as_array_mut()
        .context("Missing faceplate index.")?;
    for (index, entry) in entries.iter().enumerate() {
        let token = entry["containedType"]
            .as_str()
            .context("Missing registry token.")?;
        if positions.insert(token.to_owned(), index).is_some() {
            blocked.insert(token.to_owned());
        }
    }
    let mut requests = Vec::new();
    let mut gaps = std::collections::BTreeSet::new();
    let mut location_budget = 64 * MIB;
    for screen in &screens {
        check(start)?;
        let view = read(screen.as_str().context("Missing screen path.")?)?;
        let path = view["sourcePath"]
            .as_str()
            .context("Missing screen source path.")?;
        let mut stack = vec![(
            &view["root"],
            view["name"].as_str().unwrap_or_default().to_owned(),
        )];
        while let Some((node, location)) = stack.pop() {
            // Reverse the stack push to preserve VCI encounter order.
            for child in array(&node["children"]).iter().rev() {
                let name = child["name"].as_str().unwrap_or_default();
                location_budget = location_budget
                    .checked_sub(location.len() + name.len() + 1)
                    .context("Faceplate diagnostic locations exceed the size limit.")?;
                stack.push((child, format!("{location}/{name}")));
            }
            if node["objectType"] != "HmiFaceplateContainer" {
                continue;
            }
            let token = node["faceplateType"].as_str().unwrap_or_default();
            let link = &node["faceplate"];
            if token.trim().is_empty()
                || blocked.contains(token)
                || link["status"] != "resolved"
                || !positions.get(token).is_some_and(|&index| {
                    let entry = &entries[index];
                    entry["path"] == link["path"]
                        && entry["contentHash"] == link["contentHash"]
                        && bundle
                            .registry_pins
                            .get(token)
                            .and_then(|pin| pin.as_deref())
                            == entry["contentHash"].as_str()
                })
            {
                gaps.insert((
                    path.to_owned(),
                    "required-faceplate",
                    format!("{location}: Faceplate '{token}' is missing or ambiguous."),
                ));
            } else {
                requests.push((token.to_owned(), path.to_owned(), location));
            }
        }
    }
    if requests.is_empty() && gaps.is_empty() {
        return Ok(());
    }

    // The VCI-only pass numbered the roots without their children. Allocate
    // fresh slots as we descend into each selected root, before its siblings.
    let roots = std::mem::take(entries);
    let mut plan = RegistryPlan {
        bundle,
        entries,
        positions: HashMap::new(),
        complete: HashMap::new(),
        visiting: HashSet::new(),
        staged: Files::new(),
        remaining: 64 * MIB,
        start,
    };
    let mut visited = HashSet::new();
    let mut screen_path = String::new();
    for (token, path, location) in requests {
        if path != screen_path {
            visited.clear();
            screen_path.clone_from(&path);
        }
        if let Err(error) = plan.visit(&token, 0) {
            plan.visiting.clear();
            if error.is::<InvalidPart>() {
                gaps.insert((
                    path,
                    "required-faceplate-part",
                    format!("{location}/{token}: {error}"),
                ));
            } else {
                gaps.insert((
                    path.clone(),
                    "required-faceplate",
                    format!("{location}: Faceplate '{token}' is missing or ambiguous."),
                ));
                gaps.insert((
                    path,
                    "required-faceplate-link",
                    format!("{location}: {error}"),
                ));
            }
        } else {
            plan.check_graphics(
                &token,
                &path,
                &format!("{location}/{token}"),
                &mut visited,
                &mut gaps,
            )?;
        }
    }
    if !gaps.is_empty() {
        return Err(Incomplete(
            gaps.into_iter()
                .map(|(path, code, message)| json!({"code":code,"path":path,"message":message}))
                .collect(),
        )
        .into());
    }
    let count = plan.entries.len();
    let nested = plan
        .entries
        .iter()
        .any(|entry| !array(&entry["children"]).is_empty());
    if nested {
        let old_files = roots
            .iter()
            .flat_map(|entry| {
                std::iter::once(&entry["path"])
                    .chain(array(&entry["files"]))
                    .filter_map(Value::as_str)
            })
            .collect::<HashSet<_>>();
        ensure!(
            old_files.iter().all(|path| path.starts_with("faceplates/")),
            "Invalid faceplate registry path."
        );
        let mut paths = HashMap::new();
        for root in &roots {
            let token = root["containedType"]
                .as_str()
                .context("Missing registry token.")?;
            let index = plan
                .positions
                .get(token)
                .context("Unreferenced registry root.")?;
            let before = root["path"]
                .as_str()
                .context("Missing original faceplate path.")?;
            let after = plan.entries[*index]["path"]
                .as_str()
                .context("Missing faceplate path.")?;
            if before != after {
                paths.insert(before, after);
            }
        }
        let mut staged = plan.staged;
        ensure!(
            staged
                .keys()
                .all(|path| !bundle.files.contains_key(path) || old_files.contains(path.as_str())),
            "Faceplate registry path collision."
        );
        if !paths.is_empty() {
            for screen in &screens {
                let path = screen.as_str().context("Missing screen path.")?;
                let mut view = read(path)?;
                if relink(&mut view["root"], &paths) {
                    staged.insert(path.to_owned(), json_bytes(&view)?);
                }
            }
        }
        let inventory_path = manifest["contents"]["inventory"]
            .as_str()
            .context("Missing VCI inventory path.")?
            .to_owned();
        let mut inventory = read(&inventory_path)?;
        inventory["faceplates"]["types"] = json!(count);
        manifest["schemaVersion"] = json!("0.6");
        let manifest = json_bytes(&manifest)?;
        let inventory = json_bytes(&inventory)?;
        check(start)?;
        for path in old_files {
            bundle.files.remove(path);
        }
        bundle.files.extend(staged);
        bundle.files.insert(inventory_path, inventory);
        bundle.files.insert("bundle.json".into(), manifest);
    }
    Ok(())
}
