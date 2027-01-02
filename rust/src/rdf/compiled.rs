//! Folder exports require explicit confirmation. Live captures use only
//! the Saved resources verified against the worker's project and software.
use super::*;
use crate::{
    bundle::{Document, array},
    vci::{Bundle, Workspace},
};
use serde_json::{Value, json};

mod graphic_join;
mod graphic_screen;
mod graphics;

#[derive(Clone)]
pub(crate) struct Stamp {
    root: PathBuf,
    pub(crate) id: String,
    pub(super) inputs: selection::Inputs,
    screen_budget: u64,
    list_bytes: u64,
    pub(crate) workspace: Option<crate::vci::CompiledInputs>,
    pub(super) live: Option<Box<live::Discovery>>,
}

impl Stamp {
    pub(super) fn new(
        root: PathBuf,
        inputs: selection::Inputs,
        screen_budget: u64,
        list_bytes: u64,
    ) -> Self {
        Self {
            root,
            id: inputs.saved_content_id(),
            inputs,
            screen_budget,
            list_bytes,
            workspace: None,
            live: None,
        }
    }

    pub(crate) fn is_live(&self) -> bool {
        self.live.is_some()
    }

    pub(super) fn screens(&self, start: Instant) -> selection::ScreenReader<'_> {
        self.inputs
            .screens(&self.root, start, self.screen_budget, self.list_bytes)
    }

    pub(super) fn faceplates(&self, start: Instant) -> selection::FaceplateReader<'_> {
        self.inputs
            .faceplates(&self.root, start, self.screen_budget - self.list_bytes)
    }

    pub(crate) fn verify(&self, start: Instant, _full: bool) -> Result<()> {
        if let Some(source) = &self.workspace {
            source.verify()?;
        }
        if let Some(discovery) = &self.live {
            discovery.verify(start).context(
                "Cannot verify the original project and Saved devices. Read the HMI again.",
            )?;
        }
        self.inputs.verify(&self.root, start)?;
        check(start)
    }

    pub(crate) fn check_destination(&self, parent: &Path) -> Result<()> {
        // Keep published bundles out of the TIA project when selecting
        // .../IM/HMI/I/<id>/Saved. A detached I/<id>/Saved copy has no
        // implied project above I.
        let protected = selection::project_folder(&self.root).unwrap_or(&self.root);
        ensure!(
            !parent
                .ancestors()
                .any(|a| a.to_string_lossy().to_lowercase()
                    == protected.to_string_lossy().to_lowercase()),
            "Choose a bundle destination outside the compiled project."
        );
        Ok(())
    }
}

pub(super) struct Image {
    pub name: Option<String>,
    pub(super) dimensions: Option<(u32, u32)>,
    pub(super) bytes: Vec<u8>,
}

impl Image {
    pub fn png(bytes: &[u8]) -> Self {
        // The enclosing reader already checked the complete IHDR and CRC.
        let size = |offset| u32::from_be_bytes(bytes[offset..offset + 4].try_into().unwrap());
        Self {
            name: None,
            dimensions: Some((size(16), size(20))),
            bytes: bytes.to_vec(),
        }
    }
    pub fn svg(bytes: Vec<u8>) -> Self {
        Self {
            name: None,
            dimensions: None,
            bytes,
        }
    }
}

pub struct Saved {
    pub(super) stamp: Stamp,
    pub(super) review_start: Option<Instant>,
    pub(super) report: Probe,
    pub(super) identity: identity::Identity,
    pub(super) software: Option<String>,
    pub(super) files: BTreeMap<String, Vec<u8>>,
    pub(super) images: BTreeMap<u32, Image>,
}

impl Saved {
    pub fn open(path: &Path) -> Result<Self> {
        read(path, ReadMode::Full, Instant::now())
    }
    pub(crate) fn open_for_review(path: &Path) -> Result<Self> {
        read(path, ReadMode::Review, Instant::now())
    }
    pub(crate) fn snapshot(&self) -> &Stamp {
        &self.stamp
    }
    pub fn path(&self) -> &Path {
        &self.stamp.root
    }
    pub fn report(&self) -> &Probe {
        &self.report
    }
    pub fn software(&self) -> Option<&str> {
        self.software.as_deref()
    }

    /// Keep a failed pair from falling back to an apparently successful
    /// screen-only bundle. Consume the provisional builder on every attempt.
    pub fn pair(
        &self,
        workspace: &Workspace,
        bundle: Bundle,
        confirmed: bool,
    ) -> Result<(Bundle, Value)> {
        ensure!(
            workspace.from_folder() && bundle.compiled.is_none(),
            "Only a fresh folder export supports offline pairing."
        );
        bundle.check_workspace(workspace)?;
        self.enrich_pair(workspace, bundle, confirmed)
    }

    pub fn pair_live(&self, workspace: &Workspace, bundle: Bundle) -> Result<(Bundle, Value)> {
        let live = self
            .stamp
            .live
            .as_ref()
            .context("Expected a live Saved match.")?;
        let inputs = self
            .stamp
            .workspace
            .as_ref()
            .context("Expected a pinned live workspace.")?;
        inputs.check_live(workspace, live.project_folder()?)?;
        bundle.check_workspace(workspace)?;
        self.enrich_pair(workspace, bundle, false)
    }

    pub(crate) fn enrich(&self, workspace: &Workspace, bundle: Bundle) -> Result<(Bundle, Value)> {
        self.enrich_pair(workspace, bundle, false)
    }

    fn enrich_pair(
        &self,
        workspace: &Workspace,
        mut bundle: Bundle,
        confirmed: bool,
    ) -> Result<(Bundle, Value)> {
        let live = self.stamp.is_live();
        ensure!(
            live != workspace.from_folder() && bundle.compiled.is_none(),
            "Unexpected Saved pairing mode."
        );
        let start = Instant::now();
        self.stamp.verify(start, true)?;
        let mut manifest: Value = serde_json::from_slice(
            bundle
                .files
                .get("bundle.json")
                .context("Missing bundle manifest")?,
        )?;
        let mut selected = Vec::new();
        for path in array(&manifest["contents"]["screens"]) {
            let view: Value = serde_json::from_slice(
                bundle
                    .files
                    .get(path.as_str().context("Missing view")?)
                    .context("Missing projection")?,
            )?;
            let source = view["sourcePath"]
                .as_str()
                .context("Missing selected source")?;
            selected.push(source.to_owned());
        }
        let mut stamp = self.stamp.clone();
        let freshness = if live {
            let devices = selected
                .iter()
                .map(|source| workspace.device_for_saved(source))
                .collect::<Result<HashSet<_>>>()?;
            ensure!(
                devices.len() == 1,
                "Choose screens from one VCI HMI device when including compiled graphics."
            );
            "unverified"
        } else {
            let inputs = workspace.compiled_inputs(&selected)?;
            ensure!(
                self.identity
                    .screen
                    .values()
                    .any(|name| inputs.names.contains(name)),
                "The VCI workspace and selected Saved folder have no matching screen names."
            );
            // Offline folder names cannot establish or contradict an HMI's identity.
            ensure!(
                confirmed,
                "The selected VCI workspace and Saved folder share screen names, but their project and device identity cannot be verified. Confirm this exact pair separately to include compiled graphics."
            );
            let label = match self
                .report
                .compiled_at
                .as_deref()
                .and_then(|s| s.parse::<jiff::Timestamp>().ok())
            {
                None => "unverified",
                Some(time) if time < jiff::Timestamp::try_from(inputs.exported_at)? => "stale",
                Some(_) => "current",
            };
            stamp.workspace = Some(inputs);
            label
        };
        let screens = workspace.compiled_screens(&selected)?;
        let mut reader = self.stamp.screens(start);
        let export = self.graphics(&mut bundle, freshness, &screens, &mut reader, start)?;
        reader.reserve_lists()?;
        let graphics = export.index;
        let mut list_warnings = Vec::new();
        let lists = lists::project(
            &self.files,
            &self.identity,
            &graphics,
            start,
            &mut list_warnings,
        )?
        .or_else(|| Some(json!({"schemaVersion":"0.4","textLists":{},"graphicLists":{}})));
        let mut languages = array(&manifest["languages"]).to_vec();
        if let Some(lists) = &lists {
            for list in lists["textLists"]
                .as_object()
                .into_iter()
                .flat_map(|m| m.values())
            {
                for row in array(&list["entries"]).iter().chain(list.get("default")) {
                    for language in row["text"].as_object().into_iter().flat_map(|m| m.keys()) {
                        if !languages.iter().any(|l| l == language) {
                            languages.push(json!(language));
                        }
                    }
                }
            }
        }
        manifest["languages"] = Value::Array(languages);
        for (kind, path, data) in [
            (
                "graphics",
                "graphics/index.json",
                (!export.omit).then_some(&graphics),
            ),
            ("lists", "lists/index.json", lists.as_ref()),
        ] {
            if let Some(data) = data {
                ensure!(
                    bundle
                        .files
                        .insert(path.into(), json_bytes(data)?)
                        .is_none(),
                    "Resource index collision."
                );
                manifest["contents"][kind] = json!(path);
            }
        }
        bundle
            .files
            .insert("bundle.json".into(), json_bytes(&manifest)?);
        let written = array(&graphics["graphics"]).len();
        let named = array(&graphics["graphics"])
            .iter()
            .filter(|entry| entry["name"].is_string())
            .count();
        let report = json!({
            "written":written,
            "named":named,
            "unnamed":written - named,
            "skipped":self.report.skipped + self.images.len() - written,
            "diagnostics":array(&graphics["diagnostics"]).len(),
            "truncated":false,
            "lists":lists.as_ref().map(|l|json!({
                "textLists":l["textLists"].as_object().map_or(0,|m|m.len()),
                "graphicLists":l["graphicLists"].as_object().map_or(0,|m|m.len()),
                "diagnostics":list_warnings.len()
            })),
            "identity":if live { "verified" } else { "user-confirmed" },
            "freshness":freshness,
            "savedContentId":self.stamp.id
        });
        let path = manifest["contents"]["inventory"]
            .as_str()
            .context("Missing inventory")?;
        let mut inventory: Value =
            serde_json::from_slice(bundle.files.get(path).context("Missing inventory file")?)?;
        inventory["graphics"] = report.clone();
        let resources = &mut inventory["resources"];
        resources["languages"] = manifest["languages"].clone();
        for row in resources["categories"].as_array_mut().into_iter().flatten() {
            let (count, files) = match row["kind"].as_str() {
                Some("Project graphics") => (written, "graphics/index.json"),
                Some("Text lists") => (
                    report["lists"]["textLists"].as_u64().unwrap_or(0) as usize,
                    "lists/index.json",
                ),
                Some("Graphic lists") => (
                    report["lists"]["graphicLists"].as_u64().unwrap_or(0) as usize,
                    "lists/index.json",
                ),
                _ => continue,
            };
            if count != 0 {
                row["status"] = json!("included");
                row["count"] = json!(count);
                row["files"] = json!([files]);
                row["detail"] = Value::Null;
            }
        }
        if let Some(issues) = resources["referenceIssues"].as_array_mut() {
            issues.retain(|i| {
                !matches!(
                    i["kind"].as_str(),
                    Some("Project graphic" | "Resource list")
                )
            });
        }
        let diagnostics = inventory["diagnostics"]
            .as_array_mut()
            .context("Invalid inventory diagnostics")?;
        diagnostics.retain(|d| d["code"] != "resource-list-unavailable");
        diagnostics.extend(list_warnings.iter().map(|warning| {
            json!({"code":warning.code,"path":"lists/index.json","message":warning.message})
        }));
        diagnostics.extend(export.inventory_diagnostics);
        bundle.files.insert(path.into(), json_bytes(&inventory)?);
        // Attach compiled definitions after indexing project graphics and lists.
        let plate_gaps = match plates::project(
            &self.files,
            &self.identity,
            &graphics,
            lists.as_ref(),
            &mut bundle,
            start,
        ) {
            Ok(()) => Vec::new(),
            Err(error) => error.downcast::<super::dependencies::Incomplete>()?.0,
        };
        bundle.check_entries()?;
        let mut doc = Document::from_files(bundle.files)?;
        super::dependencies::check(
            &mut doc,
            &workspace.catalog(),
            self.identity.system,
            bundle.registry.as_ref().map_or(&[][..], |r| r.evidence()),
            &self.stamp.id,
            lists.as_ref().filter(|_| list_warnings.is_empty()),
            plate_gaps,
        )?;
        bundle.files = doc.files;
        bundle.check_entries()?;
        stamp.verify(start, true)?;
        bundle.compiled = Some(stamp);
        Ok((bundle, report))
    }
}
