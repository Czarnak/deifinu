//! Registry packages are immutable. A review freezes their bytes, pinned
//! child identities and the project revision together. Only this operation
//! may create a package and only its saved inverse may remove one.
use super::*;
use crate::bundle::{Document, array, validate_faceplate};
use crate::registry::Registry;
use crate::vci::{Registry as _, Resolution};

mod desktop;
pub(super) use desktop::{desktop_edits, numbered};

const PREFIX: &str = "faceplates/registry/";

pub(super) fn reserved(path: &str) -> bool {
    path.get(..PREFIX.len())
        .is_some_and(|s| s.eq_ignore_ascii_case(PREFIX))
        || numbered(path)
}

#[derive(Debug)]
pub struct EmbedPlan {
    root: PathBuf,
    revision: String,
    changes: Changes,
    assets: BTreeSet<String>,
    summary: String,
    hash: String,
}

impl EmbedPlan {
    pub fn summary(&self) -> &str {
        &self.summary
    }

    pub fn content_hash(&self) -> &str {
        &self.hash
    }

    pub fn save(&self, project: &Project) -> Result<Project> {
        ensure!(
            project.root == self.root && project.revision() == self.revision,
            changed("The project")
        );
        let _lock = journal::lock(project.root())?;
        clean(project)?;
        project.commit_with_assets(self.changes.clone(), None, &self.assets)
    }
}

fn clean(project: &Project) -> Result<()> {
    ensure!(
        project.pending.is_empty(),
        "Save or discard the current edits before embedding a faceplate."
    );
    recovery::verify(project.root(), None)
}

fn field<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .with_context(|| format!("Missing faceplate {key}."))
}

fn entries(manifest: &Value) -> Result<&[Value]> {
    manifest["contents"]["faceplates"]
        .as_array()
        .map(Vec::as_slice)
        .context("Invalid faceplate list.")
}

fn append(manifest: &mut Value, added: &[Value]) -> Result<()> {
    if added.iter().any(|entry| entry["children"].is_array()) {
        manifest["schemaVersion"] = json!("0.6");
        if manifest.get("producer").is_none() {
            manifest["producer"] = json!({"name":"Deifinu","version":env!("CARGO_PKG_VERSION")});
        }
    }
    manifest["contents"]["faceplates"]
        .as_array_mut()
        .context("Missing faceplate list.")?
        .extend_from_slice(added);
    Ok(())
}

struct Graph<'a> {
    registry: &'a Registry,
    project: &'a Project,
    visiting: BTreeSet<String>,
    resolved: BTreeMap<String, Value>,
    added: Vec<Value>,
    changes: Changes,
    remaining: usize,
}

impl Graph<'_> {
    fn include(&mut self, token: &str) -> Result<Value> {
        if let Some(pin) = self.resolved.get(token) {
            return Ok(pin.clone());
        }
        ensure!(
            self.visiting.len() < 8 && self.visiting.insert(token.to_owned()),
            "Cyclic or too deeply nested faceplate '{token}'."
        );
        let (mut reference, files) = match self.registry.resolve(token)? {
            Resolution::Missing => bail!("Missing registry definition for '{token}'."),
            Resolution::Conflict => {
                bail!("Select one registry variant for '{token}' before embedding.")
            }
            Resolution::Resolved {
                metadata,
                files,
                missing_graphics,
            } => {
                ensure!(
                    missing_graphics == 0,
                    "The registry capture for '{token}' is missing {missing_graphics} graphics."
                );
                (metadata, files)
            }
        };
        let hash = field(&reference, "contentHash")?.to_owned();
        let mut existing = entries(self.project.manifest())?.iter().filter(|entry| {
            entry["containedType"]
                .as_str()
                .is_some_and(|s| s.eq_ignore_ascii_case(token))
                || (entry["type"] == reference["type"] && entry["version"] == reference["version"])
                || entry["contentHash"] == hash
        });
        if let Some(entry) = existing.next() {
            ensure!(
                existing.next().is_none()
                    && entry["containedType"] == token
                    && entry["contentHash"] == hash,
                "A different or ambiguous capture of '{token}' is already in this project."
            );
            ensure!(
                self.visiting.len() > 1,
                "'{token}' is already embedded in this project."
            );
            let dir = resolve(self.project.root(), field(entry, "path")?)?;
            ensure!(
                dir.file_name().is_some_and(|s| s == "definition.json")
                    && crate::registry::definition_matches(
                        dir.parent().context("Missing definition directory.")?,
                        entry
                    )?,
                "The embedded dependency '{token}' does not match its registry capture."
            );
            self.visiting.remove(token);
            self.resolved.insert(token.into(), entry.clone());
            return Ok(entry.clone());
        }

        let folder = format!("{PREFIX}{hash}/");
        ensure!(
            !self
                .project
                .files()
                .keys()
                .any(|p| p.to_ascii_lowercase().starts_with(&folder)),
            "A file already occupies the destination for '{token}'."
        );
        let mut assets = Vec::new();
        let mut definition = None;
        for (relative, bytes) in files {
            let path = format!("{folder}{relative}");
            paths::validate(&path)?;
            ensure!(
                bytes.len() <= MAX_FILE && self.changes.len() < 8192,
                "Faceplate package exceeds project limits."
            );
            self.remaining = self
                .remaining
                .checked_sub(bytes.len())
                .context("The embedded packages exceed 128 MiB.")?;
            if relative == "definition.json" {
                ensure!(
                    bytes.len() <= MAX_JSON,
                    "Faceplate definition exceeds 16 MiB."
                );
                let def: Value =
                    serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&bytes))?;
                validate_faceplate(&def)?;
                ensure!(
                    def["compiledName"] == token
                        && def["type"] == reference["type"]
                        && def["version"] == reference["version"],
                    "Unexpected identity in '{token}'."
                );
                definition = Some(def);
                reference["path"] = json!(path);
            } else {
                ensure!(
                    relative.starts_with("graphics/"),
                    "Unexpected registry file."
                );
                assets.push(path.clone());
            }
            ensure!(
                self.changes.insert(path, Some(bytes)).is_none(),
                "Repeated registry file."
            );
        }
        reference["files"] = json!(assets);
        let definition = definition.context("Missing registry definition.")?;
        let mut links = Vec::new();
        for item in array(&definition["screenItems"]) {
            if item["type"] != "HmiFaceplateContainer" {
                continue;
            }
            let item_id = match &item["elementId"] {
                Value::String(s) if !s.is_empty() => s.clone(),
                Value::Number(n) if n.is_i64() => n.to_string(),
                _ => bail!("Nested faceplate in '{token}' requires a stable ID."),
            };
            let child = self.include(field(&item["properties"], "ContainedType")?)?;
            links.push(json!({"itemId":item_id, "path":child["path"], "type":child["type"],
                "version":child["version"],"containedType":child["containedType"],"contentHash":child["contentHash"]}));
        }
        if !links.is_empty() {
            reference["children"] = json!(links);
        }
        self.added.push(reference.clone());
        self.visiting.remove(token);
        self.resolved.insert(token.into(), reference.clone());
        Ok(reference)
    }
}

fn relink(view: &mut Value, added: &[Value]) -> Result<usize> {
    ensure!(view["root"].is_object(), "Missing screen root.");
    let targets: BTreeMap<_, _> = added
        .iter()
        .map(|fp| Ok((field(fp, "containedType")?, fp)))
        .collect::<Result<_>>()?;
    ensure!(targets.len() == added.len(), "Ambiguous faceplate names.");
    let mut ids = BTreeSet::new();
    let mut duplicates = BTreeSet::new();
    let mut nodes = vec![&view["root"]];
    while let Some(node) = nodes.pop() {
        if let Some(id) = node["id"].as_str()
            && !ids.insert(id)
        {
            duplicates.insert(id.to_owned());
        }
        nodes.extend(array(&node["children"]));
    }
    let mut count = 0;
    let mut pending = vec![&mut view["root"]];
    while let Some(node) = pending.pop() {
        if let Some(token) = node["faceplateType"].as_str()
            && let Some(entry) = targets.get(token)
        {
            ensure!(
                node["objectType"] == "HmiFaceplateContainer"
                    && node["properties"]["ContainedType"]
                        .as_str()
                        .is_none_or(|s| s == token)
                    && !duplicates.contains(field(node, "id")?),
                "Ambiguous faceplate container for '{token}'."
            );
            let pin = &node["faceplate"];
            ensure!(
                pin.is_null()
                    || (matches!(pin["status"].as_str(), Some("missing" | "conflict"))
                        && pin["path"].is_null()
                        && pin["contentHash"].is_null()),
                "Refusing to replace an existing link to '{token}'."
            );
            node["faceplate"] = json!({"status":"resolved","path":entry["path"],"contentHash":entry["contentHash"]});
            count += 1;
        }
        if let Some(children) = node.get_mut("children").and_then(Value::as_array_mut) {
            pending.extend(children);
        }
    }
    Ok(count)
}

impl Project {
    pub fn prepare_embed(&self, registry: &Registry, token: &str) -> Result<EmbedPlan> {
        let _lock = journal::review_lock(self.root())?;
        clean(self)?;
        self.verify_saved()?;
        let mut graph = Graph {
            registry,
            project: self,
            visiting: BTreeSet::new(),
            resolved: BTreeMap::new(),
            added: vec![],
            changes: Changes::new(),
            remaining: 128 * 1024 * 1024,
        };
        let selected = graph.include(token)?;
        let mut manifest = self.manifest().clone();
        append(&mut manifest, &graph.added)?;
        let assets = added_paths(self.manifest(), &manifest)?;
        let mut changes = graph.changes;
        ensure!(
            changes.keys().eq(assets.iter()),
            "An embedded file is undeclared."
        );
        let mut lines = vec![format!("Embed {token} from {}", registry.name())];
        for entry in &graph.added {
            lines.push(format!(
                "{} · {} graphics · {}",
                field(entry, "containedType")?,
                array(&entry["files"]).len(),
                field(entry, "contentHash")?
            ));
        }
        for screen in self.screens() {
            let mut view = self.json(&screen.view_path)?;
            let count = relink(&mut view, &graph.added)?;
            if count != 0 {
                lines.push(format!(
                    "Resolve {count} containers in {}",
                    screen.source_path
                ));
                ensure!(
                    changes
                        .insert(
                            screen.view_path.clone(),
                            Some(serde_json::to_vec_pretty(&view)?)
                        )
                        .is_none(),
                    "A screen path conflicts with the package."
                );
            }
        }
        if self.manifest()["schemaVersion"] != manifest["schemaVersion"] {
            lines.push("Upgrade the bundle to schema 0.6 for pinned child links.".into());
        }
        changes.insert(MANIFEST.into(), Some(serde_json::to_vec_pretty(&manifest)?));
        let staged = self.stage_with_assets(changes, &assets)?;
        Document::from_project(&staged)?;
        Ok(EmbedPlan {
            root: self.root.clone(),
            revision: self.revision(),
            changes: staged.pending,
            assets,
            summary: lines.join("\n"),
            hash: field(&selected, "contentHash")?.to_owned(),
        })
    }
}

// History and interrupted journals are untrusted input. Derive the only
// permissible asset paths from a strict append of content-addressed packages
// to the old manifest. Never use a saved path as an authorization by itself.
pub(super) fn added_paths(base: &Value, next: &Value) -> Result<BTreeSet<String>> {
    let previous = entries(base)?;
    let added = entries(next)?
        .strip_prefix(previous)
        .filter(|a| !a.is_empty())
        .context("Embedding must append to the existing faceplate graph.")?;
    let mut expected = base.clone();
    append(&mut expected, added)?;
    let desktop = if numbered(field(&added[0], "path")?) {
        desktop::manifest_changes(base, next, &mut expected)?;
        Some(desktop::first_number(previous, &added[0])?)
    } else {
        None
    };
    // A project may have been saved by an earlier release of this app.
    if base.get("producer").is_none()
        && expected["producer"].is_object()
        && next["producer"]["name"] == "Deifinu"
        && next["producer"]["version"].is_string()
    {
        expected["producer"]["version"] = next["producer"]["version"].clone();
    }
    ensure!(
        &expected == next,
        "Unrelated changes in the faceplate transaction."
    );
    let mut tokens = previous
        .iter()
        .filter_map(|fp| fp["containedType"].as_str())
        .map(str::to_lowercase)
        .collect::<BTreeSet<_>>();
    let mut assets = BTreeSet::new();
    for (offset, entry) in added.iter().enumerate() {
        let hash = field(entry, "contentHash")?;
        let token = field(entry, "containedType")?;
        let folder = if let Some(first) = desktop {
            let number = first
                .checked_add(offset as u64)
                .context("Invalid desktop faceplate number.")?;
            format!("faceplates/{number:04}/{hash}/")
        } else {
            format!("{PREFIX}{hash}/")
        };
        let definition = format!("{folder}definition.json");
        ensure!(
            paths::is_hash(hash)
                && hash == hash.to_ascii_lowercase()
                && token
                    == format!(
                        "{}_V_{}",
                        field(entry, "type")?,
                        field(entry, "version")?.replace('.', "_")
                    )
                && tokens.insert(token.to_lowercase())
                && entry["path"] == definition
                && assets.insert(definition),
            "Invalid or duplicate embedded faceplate reference."
        );
        let graphics = format!("{folder}graphics/");
        for path in bundle::list(entry, "files")? {
            ensure!(
                path.starts_with(&graphics) && assets.insert(path.into()),
                "Invalid or duplicate embedded graphic path."
            );
        }
    }
    Ok(assets)
}

// A journal may describe an interrupted addition or removal. Its own
// stamps alone cannot authorize arbitrary payloads, even inside graphics/.
pub(super) fn verify_packages(
    base: &Value,
    next: &Value,
    load: impl Fn(&str) -> Result<Vec<u8>>,
) -> Result<()> {
    let added = entries(next)?
        .strip_prefix(entries(base)?)
        .context("Unexpected registry references.")?;
    let mut remaining = 128 * 1024 * 1024usize;
    let mut read = |path: &str| -> Result<Vec<u8>> {
        let bytes = load(path)?;
        remaining = remaining
            .checked_sub(bytes.len())
            .context("Excessive registry package size.")?;
        Ok(bytes)
    };
    for entry in added {
        let path = field(entry, "path")?;
        let raw = read(path)?;
        ensure!(raw.len() <= MAX_JSON, "Oversized embedded definition.");
        let definition: Value =
            serde_json::from_slice(raw.strip_prefix(b"\xef\xbb\xbf").unwrap_or(&raw))?;
        validate_faceplate(&definition)?;
        ensure!(
            definition["type"] == entry["type"]
                && definition["version"] == entry["version"]
                && definition["compiledName"] == entry["containedType"],
            "Unexpected embedded definition identity."
        );
        // The metadata must not be able to claim unrelated sibling files.
        let mut pending = vec![&definition];
        let mut declared = BTreeSet::new();
        let folder = path
            .strip_suffix("definition.json")
            .context("Invalid definition path.")?;
        while let Some(node) = pending.pop() {
            if let Some(graphic) = node["graphic"].as_str().filter(|s| !s.is_empty()) {
                declared.insert(format!("{folder}{}", graphic.replace('\\', "/")));
            }
            if let Some(fields) = node.as_object() {
                pending.extend(fields.values());
            }
            pending.extend(array(node));
        }
        let packaged = bundle::list(entry, "files")?
            .into_iter()
            .map(str::to_owned)
            .collect::<BTreeSet<_>>();
        ensure!(
            packaged == declared,
            "The graphic list does not match the faceplate definition."
        );
        let mut bytes = BTreeMap::new();
        for path in packaged {
            let name = path
                .strip_prefix(folder)
                .context("Unexpected graphic location.")?;
            bytes.insert(name.into(), read(&path)?);
        }
        ensure!(
            crate::registry::content_hash(&raw, &bytes)? == entry["contentHash"],
            "The embedded faceplate has changed."
        );
    }
    Ok(())
}

pub(super) fn undo_assets(project: &Project, changes: &Changes) -> Result<BTreeSet<String>> {
    let restored = changes
        .get(MANIFEST)
        .and_then(Option::as_deref)
        .context("Missing previous manifest for faceplate undo.")?;
    let base: Value =
        serde_json::from_slice(restored.strip_prefix(b"\xef\xbb\xbf").unwrap_or(restored))?;
    let current = project.manifest();
    // A forged step can omit every package file while rolling back the
    // manifest. Only ordinary edits may omit all package paths.
    if entries(&base)? == entries(current)? {
        ensure!(
            !changes.keys().any(|path| reserved(path)),
            "The faceplate undo does not remove a package."
        );
        return Ok(BTreeSet::new());
    }
    let assets = added_paths(&base, current)?;
    let added = &entries(current)?[entries(&base)?.len()..];
    verify_packages(&base, current, |path| project.read(path))?;
    ensure!(
        assets.iter().all(|asset| changes.get(asset) == Some(&None)),
        "Incomplete faceplate undo."
    );
    if numbered(field(&added[0], "path")?) {
        let ordinary = desktop_edits(&base, current)?;
        ensure!(
            changes
                .keys()
                .all(|path| path == MANIFEST || assets.contains(path) || ordinary.contains(path)),
            "Unrelated file in the desktop faceplate undo."
        );
        // The normal transaction validation also checks the restored views,
        // original screen identities, retained resources and draft metadata.
        return Ok(assets);
    }
    for (path, before) in changes {
        if assets.contains(path) || path == MANIFEST {
            continue;
        }
        ensure!(
            project.screens().iter().any(|s| s.view_path == *path),
            "Unrelated file in the faceplate undo."
        );
        let bytes = before
            .as_deref()
            .context("Missing screen in the faceplate undo.")?;
        let mut view: Value =
            serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes))?;
        ensure!(
            relink(&mut view, added)? > 0 && view == project.json(path)?,
            "Unexpected edits in the faceplate undo."
        );
    }
    Ok(assets)
}

#[cfg(test)]
mod tests;
