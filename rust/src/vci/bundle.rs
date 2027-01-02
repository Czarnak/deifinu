use super::{
    BundleDestination, Diagnostic, MIB, Workspace, catalog::Selected, ordinal, resources::Resources,
};
use crate::projection;
use anyhow::{Context, Result, ensure};
use regex::Regex;
use serde_json::{Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::PathBuf;
use std::sync::LazyLock;

#[cfg(test)]
mod tests;

pub struct Bundle {
    pub files: BTreeMap<String, Vec<u8>>,
    pub(super) workspace: PathBuf,
    // The exported VCI directory is separate from the attached TIA project.
    // Both remain protected if publication happens after the workspace closes.
    pub(super) live_project: Option<PathBuf>,
    live_compiled: bool,
    // Keep nested dependencies tied to the same selection as direct links.
    // Immutable entry bytes are shared, even when the registry is later changed.
    pub(crate) registry: Option<crate::registry::Registry>,
    pub(crate) registry_pins: BTreeMap<String, Option<String>>,
    pub(crate) compiled: Option<crate::rdf::Stamp>,
}

impl Bundle {
    /// Never label data from a different VCI selection as the inspected pair.
    pub(crate) fn check_workspace(&self, workspace: &Workspace) -> Result<()> {
        ensure!(
            (workspace.from_folder()
                || workspace.live_compiled && workspace.live_project.is_some())
                && self.workspace == workspace.root
                && self.live_project == workspace.live_project
                && self.live_compiled == workspace.live_compiled,
            "Choose the original folder workspace."
        );
        for (path, bytes) in &self.files {
            if let Some(name) = path.strip_prefix("source/") {
                ensure!(
                    workspace
                        .sources
                        .get(name)
                        .is_some_and(|s| &s.bytes == bytes),
                    "A retained VCI file changed. Inspect the workspace again."
                );
            }
        }
        Ok(())
    }
}

pub trait Registry {
    fn snapshot(&self) -> Option<crate::registry::Registry> {
        None
    }
    fn name(&self) -> &str;
    fn resolve(&self, token: &str) -> Result<Resolution>;
    fn pins(&self) -> BTreeMap<String, Option<String>> {
        BTreeMap::new()
    }
    fn versions(&self, _type_name: &str) -> Vec<String> {
        vec![]
    }
}

pub enum Resolution {
    Missing,
    Conflict,
    Resolved {
        metadata: Value,
        files: BTreeMap<String, Vec<u8>>,
        missing_graphics: usize,
    },
}

const INVENTORY: &str = "reports/inventory.json";
static LANGUAGE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-z]{2,3}(-[A-Z][a-z]{3})?(-([A-Z]{2}|[0-9]{3}))?$").unwrap());

fn device_profile(identifier: Option<&str>) -> Option<&'static str> {
    const PC_RUNTIME: &str = "OrderNumber:6AV2 155-xxxxx-xxxx";
    let identifier = identifier?;
    if identifier == "System:Device.PC" || identifier == PC_RUNTIME {
        return Some("PcRuntime");
    }
    // Version.TryParse accepts two to four nonnegative Int32 components.
    let version = identifier.strip_prefix(PC_RUNTIME)?.strip_prefix('/')?;
    let mut count = 0;
    for component in version.split('.') {
        count += 1;
        if count > 4 || component.trim_ascii().parse::<i32>().ok()? < 0 {
            return None;
        }
    }
    (count >= 2).then_some("PcRuntime")
}

impl Workspace {
    /// The CLI and the bundle inventory report the same live selection warning.
    pub fn live_warning(&self) -> Option<(&'static str, &'static str)> {
        self.live_project.as_ref()?;
        Some(if self.live_compiled {
            (
                "compiled-freshness-unverified",
                "The selected Saved compile may differ from the live export. A live read cannot verify its freshness from export file timestamps.",
            )
        } else {
            (
                "live-compiled-device-unconfirmed",
                "The live bundle has no compiled graphics or lists. Choose the Saved folder for the selected HMI device to include them.",
            )
        })
    }

    /// An empty CLI selection requests every valid screen.
    pub(crate) fn device_for_saved(&self, path: &str) -> Result<&str> {
        self.packages
            .get(path)
            .and_then(|p| p.device.as_deref())
            .context("Ambiguous VCI device for compiled pairing.")
    }

    pub fn build(&self, selected: &[String], excluded: &[String]) -> Result<Bundle> {
        self.build_with_registry(selected, excluded, None)
    }

    pub fn build_with_registry(
        &self,
        selected: &[String],
        excluded: &[String],
        registry: Option<&dyn Registry>,
    ) -> Result<Bundle> {
        self.build_selection(self.bundle_selection(selected, excluded)?, registry)
    }

    pub fn build_for_output(
        &self,
        selected: &[String],
        excluded: &[String],
        registry: Option<&dyn Registry>,
        destination: &BundleDestination,
        compiled: Option<&crate::rdf::Saved>,
    ) -> Result<Bundle> {
        // The archive validates its outer destination before selecting screens.
        // Folder writes validate after selection. Both precede compiled pairing.
        let validate = || {
            destination.check(
                &self.root,
                self.live_project.as_deref(),
                compiled.map(|saved| saved.snapshot()),
            )
        };
        if destination.zip {
            validate()?;
        }
        let selection = self.bundle_selection(selected, excluded)?;
        if !destination.zip {
            validate()?;
        }
        self.build_selection(selection, registry)
    }

    fn bundle_selection(
        &self,
        selected: &[String],
        excluded: &[String],
    ) -> Result<Vec<Selected<'_>>> {
        let all;
        let selected = if selected.is_empty() {
            all = self.ordered_screen_paths();
            &all
        } else {
            selected
        };
        let selection = self.select(selected, excluded)?;
        ensure!(
            !selection.is_empty(),
            "Select at least one screen for the bundle. (Parameter 'selected')"
        );
        Ok(selection)
    }

    fn build_selection(
        &self,
        selection: Vec<Selected<'_>>,
        registry: Option<&dyn Registry>,
    ) -> Result<Bundle> {
        let mut bundle = Bundle {
            files: BTreeMap::new(),
            workspace: self.root.clone(),
            live_project: self.live_project.clone(),
            live_compiled: self.live_compiled,
            compiled: None,
            registry: registry.and_then(Registry::snapshot),
            registry_pins: registry.map(Registry::pins).unwrap_or_default(),
        };
        let mut budget = Budget::default();
        let mut devices = HashMap::new();
        let mut views = vec![];
        let mut sources = vec![];
        let mut resource_paths = vec![];
        let resources = Resources::collect(self, &selection);
        let mut paths: Vec<_> = resources.paths.iter().copied().collect();
        paths.sort_unstable_by(|a, b| ordinal(a, b));
        for path in paths {
            let name = format!("source/{path}");
            let bytes = &self.sources[path].bytes;
            if name.to_lowercase().ends_with(".hmi.yml") {
                budget.source(&name, bytes.len())?;
            }
            bundle.files.insert(name.clone(), bytes.clone());
            resource_paths.push(name);
        }
        let scopes = selection
            .iter()
            .map(|s| &self.packages[s.path].scope)
            .collect::<HashSet<_>>();
        let mut diagnostics = Vec::new();
        if let Some((code, message)) = self.live_warning() {
            diagnostics.push(Diagnostic::new(code, INVENTORY, message));
        }
        diagnostics.extend(
            self.diagnostics
                .iter()
                .filter(|d| {
                    resources.paths.contains(d.path.as_str())
                        || (!self.screens.contains_key(&d.path)
                            && self
                                .packages
                                .get(&d.path)
                                .is_some_and(|p| scopes.contains(&p.scope)))
                })
                .cloned(),
        );
        let mut faceplates = Faceplates {
            registry,
            ..Default::default()
        };
        for selected in &selection {
            let path = selected.path;
            let package = &self.packages[path];
            if let Some(device) = &package.device {
                devices.insert(crate::ordinal_path_key(device), device.as_str());
            }
            let paths = std::iter::once(path)
                .chain(package.companions.iter().flatten().map(String::as_str));
            for source in paths {
                let name = format!("source/{source}");
                let bytes = &self.sources[source].bytes;
                if source != path && source.to_lowercase().ends_with(".hmi.yml") {
                    budget.source(&name, bytes.len())?;
                }
                sources.push(name.clone());
                bundle.files.insert(name, bytes.clone());
            }
            let mut view = projection::project(path, &self.sources[path].document)?;
            let warnings = view["diagnostics"]
                .as_array_mut()
                .context("Expected screen diagnostics.")?;
            warnings.extend(
                self.screens[path]
                    .diagnostics
                    .iter()
                    .cloned()
                    .map(Value::String),
            );
            for d in &self.diagnostics {
                if d.path == path
                    || package
                        .companions
                        .iter()
                        .flatten()
                        .any(|source| source == &d.path)
                {
                    warnings.push(Value::String(d.message.clone()));
                    diagnostics.push(d.clone());
                }
            }
            faceplates.link(
                &mut view["root"],
                path,
                &mut bundle,
                &mut budget,
                &mut diagnostics,
            )?;
            let name = format!("screens/{:04}.json", views.len() + 1);
            let bytes = crate::wire::bytes(&view)?;
            budget.projection(&name, bytes.len())?;
            bundle.files.insert(name.clone(), bytes);
            views.push(name);
        }
        let resource_report = resources.report(&mut diagnostics);
        let report = json!({
            "screens": selection,
            "diagnostics": diagnostics,
            "resources": resource_report,
            "faceplates": {
                "resolved": faceplates.resolved, "missing":faceplates.missing, "conflicts":faceplates.conflicts,
                "types":faceplates.references.len(), "missingGraphics":faceplates.missing_graphics
            }
        });
        let bytes = crate::wire::bytes(&report)?;
        budget.projection(INVENTORY, bytes.len())?;
        bundle.files.insert(INVENTORY.into(), bytes);

        let languages: Vec<_> = resources
            .languages
            .iter()
            .filter(|lang| LANGUAGE.is_match(lang))
            .collect();
        let hmi_device = devices
            .values()
            .next()
            .filter(|device| devices.len() == 1 && **device != ".")
            .and_then(|device| device.rsplit('/').next());
        let manifest = json!({
            "schemaVersion": "0.5",
            "name": "Unified VCI session",
            "createdAt": crate::timestamps::now(),
            "producer": { "name": "Deifinu", "version": crate::product_version() },
            "source": {
                "tiaVersion": "V21.1", "project":null, "hmiDevice":hmi_device,
                "deviceType":device_profile(self.live_device_type.as_deref())
            },
            "languages": languages, "registry":registry.map(Registry::name),
            "contents": {
                "screens":views, "sources":sources, "resources":resource_paths, "inventory":INVENTORY,
                "faceplates":faceplates.references, "scenarios":[]
            }
        });
        let bytes = crate::wire::bytes(&manifest)?;
        ensure!(
            bytes.len() <= 16 * MIB,
            "Bundle JSON 'bundle.json' exceeds the 16 MiB file limit. Choose fewer screens or resources."
        );
        bundle.files.insert("bundle.json".into(), bytes);
        bundle.check_entries()?;
        if let Some(saved) = &self.live_saved {
            return Ok(saved.enrich(self, bundle)?.0);
        }
        Ok(bundle)
    }
}

#[derive(Default)]
struct Budget {
    source: usize,
    projection: usize,
}

impl Budget {
    fn source(&mut self, path: &str, size: usize) -> Result<()> {
        ensure!(
            size <= 16 * MIB,
            "Renderer source '{path}' exceeds the 16 MiB YAML file limit."
        );
        self.source += size;
        ensure!(
            self.source <= 64 * MIB,
            "Renderer source '{path}' exceeds the bundle's 64 MiB YAML limit. Choose fewer screens or resources."
        );
        Ok(())
    }

    fn projection(&mut self, path: &str, size: usize) -> Result<()> {
        ensure!(
            size <= 16 * MIB,
            "Bundle JSON '{path}' exceeds the 16 MiB file limit. Choose fewer screens or resources."
        );
        self.projection += size;
        ensure!(
            self.projection <= 64 * MIB,
            "Bundle JSON '{path}' exceeds the bundle's 64 MiB projection limit. Choose fewer screens or resources."
        );
        Ok(())
    }
}

#[derive(Default)]
struct Faceplates<'a> {
    registry: Option<&'a dyn Registry>,
    links: HashMap<String, Value>,
    references: Vec<Value>,
    resolved: usize,
    missing: usize,
    conflicts: usize,
    missing_graphics: usize,
}

impl Faceplates<'_> {
    fn link(
        &mut self,
        node: &mut Value,
        path: &str,
        bundle: &mut Bundle,
        budget: &mut Budget,
        diagnostics: &mut Vec<Diagnostic>,
    ) -> Result<()> {
        if let Some(token) = node["faceplateType"].as_str() {
            if !self.links.contains_key(token) {
                let link = self.resolve(token, path, bundle, budget, diagnostics)?;
                self.links.insert(token.into(), link);
            }
            let link = &self.links[token];
            match link["status"].as_str() {
                Some("resolved") => self.resolved += 1,
                Some("conflict") => self.conflicts += 1,
                _ => self.missing += 1,
            }
            node["faceplate"] = link.clone();
        }
        if let Some(children) = node["children"].as_array_mut() {
            for child in children {
                self.link(child, path, bundle, budget, diagnostics)?;
            }
        }
        Ok(())
    }

    fn resolve(
        &mut self,
        token: &str,
        path: &str,
        bundle: &mut Bundle,
        budget: &mut Budget,
        diagnostics: &mut Vec<Diagnostic>,
    ) -> Result<Value> {
        let resolution = self
            .registry
            .map(|r| r.resolve(token))
            .transpose()?
            .unwrap_or(Resolution::Missing);
        match resolution {
            Resolution::Conflict => Ok(json!({"status":"conflict","path":null,"contentHash":null})),
            Resolution::Missing => {
                let detail = match self.registry {
                    None => "No faceplate registry is configured.".to_owned(),
                    Some(registry) => {
                        let name = token.rsplit_once("_V_").map_or(token, |(name, _)| name);
                        let mut versions = registry.versions(name);
                        versions.sort();
                        versions.dedup();
                        if versions.is_empty() {
                            "The registry has no versions of this faceplate type.".to_owned()
                        } else {
                            format!("Available versions: {}.", versions.join(", "))
                        }
                    }
                };
                diagnostics.push(Diagnostic::new(
                    "faceplate-missing",
                    path,
                    format!("Could not resolve faceplate '{token}'. {detail}"),
                ));
                Ok(json!({"status":"missing","path":null,"contentHash":null}))
            }
            Resolution::Resolved {
                mut metadata,
                files,
                missing_graphics,
            } => {
                let hash = metadata["contentHash"]
                    .as_str()
                    .context("Missing faceplate content hash.")?
                    .to_owned();
                ensure!(
                    hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()),
                    "Invalid faceplate content hash."
                );
                let folder = format!("faceplates/{:04}/{hash}", self.references.len() + 1);
                let path = format!("{folder}/definition.json");
                let definition = files
                    .get("definition.json")
                    .context("Missing faceplate definition.")?;
                budget.projection(&path, definition.len())?;
                let mut assets = vec![];
                for (relative, bytes) in files {
                    let name = format!("{folder}/{relative}");
                    if relative.starts_with("graphics/") {
                        assets.push(name.clone());
                    } else if relative != "definition.json" {
                        continue;
                    }
                    bundle.files.insert(name, bytes);
                }
                metadata["path"] = json!(path);
                metadata["files"] = json!(assets);
                self.references.push(metadata);
                self.missing_graphics += missing_graphics;
                Ok(json!({"status":"resolved","path":path,"contentHash":hash}))
            }
        }
    }
}
