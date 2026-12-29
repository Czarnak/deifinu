//! Folder exports require explicit confirmation. Live captures use only
//! the Saved resources verified against the worker's project and software.
use super::*;
use crate::{
    bundle::{Document, array},
    vci::{Bundle, Workspace},
};
use serde_json::{Value, json};

#[derive(Clone)]
pub(crate) struct Stamp {
    root: PathBuf,
    pub(crate) id: String,
    pub(super) live: Option<Box<live::Discovery>>,
}

fn fingerprint(files: &BTreeMap<String, Vec<u8>>) -> String {
    let mut sha = Sha256::new();
    for (name, data) in files {
        sha.update((name.len() as u64).to_le_bytes());
        sha.update(name.as_bytes());
        sha.update(Sha256::digest(data));
    }
    crate::hash::hex_lower(&sha.finalize())
}

impl Stamp {
    pub(super) fn new(root: PathBuf, files: &BTreeMap<String, Vec<u8>>) -> Self {
        Self {
            root,
            id: fingerprint(files),
            live: None,
        }
    }

    pub(crate) fn is_live(&self) -> bool {
        self.live.is_some()
    }

    pub(crate) fn verify(&self, start: Instant, full: bool) -> Result<()> {
        if let Some(discovery) = &self.live {
            discovery.verify(start).context(
                "Cannot verify the original project and Saved devices. Read the HMI again.",
            )?;
        }
        let current = snapshot(&self.root, start, full)?;
        ensure!(
            fingerprint(&current) == self.id,
            "The selected compile changed. Read the HMI or inspect the Saved folder again."
        );
        check(start)
    }

    pub(crate) fn check_destination(&self, parent: &Path) -> Result<()> {
        // Keep published bundles out of the TIA project when selecting
        // .../IM/HMI/I/<id>/Saved. A detached I/<id>/Saved copy has no
        // implied project above I.
        let mut protected = self
            .root
            .ancestors()
            .nth(2)
            .context("Invalid Saved path.")?;
        if let Some(hmi) = protected.parent()
            && hmi
                .file_name()
                .is_some_and(|s| s.eq_ignore_ascii_case("HMI"))
            && let Some(im) = hmi.parent()
            && im.file_name().is_some_and(|s| s.eq_ignore_ascii_case("IM"))
            && let Some(project) = im.parent()
        {
            protected = project;
        }
        ensure!(
            !parent
                .ancestors()
                .any(|a| a.to_string_lossy().to_lowercase()
                    == protected.to_string_lossy().to_lowercase()),
            "Choose a destination outside the compiled project."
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
    pub(super) report: Probe,
    pub(super) identity: identity::Identity,
    pub(super) software: Option<String>,
    pub(super) files: BTreeMap<String, Vec<u8>>,
    pub(super) images: BTreeMap<u32, Image>,
}

impl Saved {
    pub fn open(path: &Path) -> Result<Self> {
        read(path, true, Instant::now())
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

    fn pairing_diagnostic(&self) -> (&'static str, &'static str) {
        if self.stamp.is_live() {
            (
                "compiled-freshness-unverified",
                "The Saved device matches the live project and HMI software. The compile may be older than the exported screens.",
            )
        } else {
            (
                "compiled-identity-user-confirmed",
                "The VCI and Saved pair was confirmed by the user. Compile freshness is unverified.",
            )
        }
    }

    fn graphics(&self, bundle: &mut Bundle) -> Result<Value> {
        let mut entries = Vec::new();
        let mut used = HashSet::new();
        let mut ordered: Vec<_> = self.images.iter().collect();
        ordered.sort_by_key(|(id, image)| (image.name.is_some(), **id));
        for (id, image) in ordered {
            let format = if image.dimensions.is_some() {
                "png"
            } else {
                "svg"
            };
            let stem = image
                .name
                .as_deref()
                .filter(|n| {
                    n.len() <= 96
                        && n.bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                        && crate::vci::validate_path(n).is_ok()
                })
                .map(str::to_owned)
                .unwrap_or_else(|| format!("graphic-{id}"));
            let mut file = format!("graphics/{stem}.{format}");
            let mut suffix = 1;
            while !used.insert(file.to_ascii_lowercase()) {
                file = format!("graphics/{stem}-{suffix}.{format}");
                suffix += 1;
            }
            entries.push(
                json!({"name":image.name,"id":id,"file":file,"format":format,
                "width":image.dimensions.map(|d|d.0),"height":image.dimensions.map(|d|d.1),
                "bytes":image.bytes.len(),"sha256":crate::hash::sha256_hex(&image.bytes)}),
            );
            ensure!(
                bundle.files.insert(file, image.bytes.clone()).is_none(),
                "Compiled graphic path collision."
            );
        }
        let mut diagnostics = self
            .report
            .warnings
            .iter()
            .map(|message| {
                json!({
                    "code":"compiled-graphics","message":message
                })
            })
            .collect::<Vec<_>>();
        let (code, message) = self.pairing_diagnostic();
        diagnostics.push(json!({"code":code,"message":message}));
        let mut missing: Vec<_> = self
            .identity
            .names
            .iter()
            .filter(|(id, name)| !name.is_empty() && !self.images.contains_key(id))
            .collect();
        missing.sort_by_key(|(id, _)| **id);
        for (id, name) in missing {
            diagnostics.push(json!({"code":"unsupported-graphic","name":name,"id":id,
                "message":format!("Graphic {name} has no supported neutral image.")}));
        }
        Ok(json!({
            "source":{"kind":"compiled","device":self.report.device,"compiledAt":self.report.compiled_at,"tool":"Native RDF"},
            "graphics":entries, "diagnostics":diagnostics
        }))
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
        ensure!(
            confirmed,
            "Confirm this exact pair separately with --confirm-unverified-compiled."
        );
        bundle.check_workspace(workspace)?;
        self.enrich(workspace, bundle)
    }

    pub(crate) fn enrich(
        &self,
        workspace: &Workspace,
        mut bundle: Bundle,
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
        let mut overlap = false;
        let mut devices = HashSet::new();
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
            devices.insert(workspace.device_for_saved(source)?);
            let name = view["name"].as_str().context("Missing screen name")?;
            overlap |= self.identity.screen.values().any(|s| s == name);
        }
        ensure!(
            devices.len() == 1,
            "Select screens on exactly one VCI device."
        );
        let device = devices.into_iter().next().unwrap();
        // The worker verifies panel software separately from its station-only path.
        if !live
            && let Some(software) = self.software()
            && device != "."
        {
            ensure!(
                device.rsplit('/').next() == Some(software),
                "The Saved software and selected VCI device disagree."
            );
        }
        ensure!(
            live || overlap,
            "The selected screens and Saved folder share no screen names."
        );
        let graphics = self.graphics(&mut bundle)?;
        let mut warnings = self.report.warnings.clone();
        let (pair_code, pair_message) = self.pairing_diagnostic();
        warnings.push(pair_message.into());
        let lists = lists::project(&self.files, &self.identity, &graphics, start, &mut warnings)?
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
                (!self.images.is_empty()).then_some(&graphics),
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
        let report = json!({
            "identity":if live { "verified" } else { "user-confirmed" },"freshness":"unverified","savedContentId":self.stamp.id,
            "written":self.images.len(),"skipped":self.report.skipped,
            "named":self.images.values().filter(|i|i.name.is_some()).count(),
            "unnamed":self.images.values().filter(|i|i.name.is_none()).count(),
            "diagnostics":warnings.len(),
            "lists":lists.as_ref().map(|l|json!({
                "textLists":l["textLists"].as_object().map_or(0,|m|m.len()),
                "graphicLists":l["graphicLists"].as_object().map_or(0,|m|m.len())
            }))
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
                Some("Project graphics") => (self.images.len(), "graphics/index.json"),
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
        diagnostics.extend(warnings.iter().map(|message| {
            let code = if message == UNREADABLE_GRAPHICS {
                "graphic-library-unavailable"
            } else if message == pair_message {
                pair_code
            } else {
                "compiled-resource"
            };
            json!({"code":code,"path":"graphics/index.json","message":message})
        }));
        bundle.files.insert(path.into(), json_bytes(&inventory)?);
        // Attach compiled definitions after indexing project graphics and lists.
        plates::project(
            &self.files,
            &self.identity,
            &graphics,
            lists.as_ref(),
            &mut bundle,
            start,
        )?;
        bundle.check_entries()?;
        let doc = Document::from_files(bundle.files)?;
        super::dependencies::check(&doc)?;
        bundle.files = doc.files;
        self.stamp.verify(start, true)?;
        bundle.compiled = Some(self.stamp.clone());
        Ok((bundle, report))
    }
}
