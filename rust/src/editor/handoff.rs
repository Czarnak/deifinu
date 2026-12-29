//! Offline SIMATIC SD review. The only output is a new human-approved
//! folder. No Openness request, project write or execution of retained code.
use super::*;
use crate::{bundle::array, vci::Workspace};
use std::fs;
use std::io::Write;
use unicode_normalization::UnicodeNormalization;
mod assets;
mod compare;
#[cfg(test)]
mod tests;

struct Package {
    kind: &'static str,
    name: String,
    action: &'static str,
    approved: BTreeMap<String, Vec<u8>>,
    backup: BTreeMap<String, Vec<u8>>,
}

/// Keep the exact bytes and decisions in the reviewing process. Neither a plan
/// on disk nor a received CLI command is a grant to publish a handoff.
pub struct Handoff {
    project: PathBuf,
    target: PathBuf,
    device: String,
    packages: Vec<Package>,
    plan: Value,
    id: String,
    published: Option<PathBuf>,
}

fn normalized(s: &str) -> String {
    s.nfc().collect::<String>().to_lowercase()
}

// Resolve aliases before comparing. Fold case conservatively, including
// on platforms where filesystem case sensitivity varies per directory.
fn contains(root: &Path, path: &Path) -> bool {
    path.ancestors()
        .any(|a| normalized(&a.to_string_lossy()) == normalized(&root.to_string_lossy()))
}

fn versions(files: &BTreeMap<String, Vec<u8>>) -> BTreeMap<&str, String> {
    files
        .iter()
        .map(|(path, bytes)| (path.as_str(), hash(bytes)))
        .collect()
}

fn snapshot(ws: &Workspace) -> Result<String> {
    ensure!(
        ws.from_folder(),
        "Use a complete, fresh SIMATIC SD folder export for this review."
    );
    if let Some((path, _, message)) = ws.readiness_issues().next() {
        bail!("Resolve the target export issue in {path} before review. {message}");
    }
    let streams = ws
        .readiness_streams()
        .map(|(path, data, _)| (path, hash(data)))
        .collect::<BTreeMap<_, _>>();
    Ok(hash(&serde_json::to_vec(&streams)?))
}

fn screens(project: &Project, ws: &Workspace, device: &str) -> Result<Vec<Package>> {
    let report = project.readiness(ws, device)?;
    for issue in array(&report["diagnostics"]) {
        if issue["code"] != "no_screens_to_import" {
            bail!("Screen review blocked. {}", issue["message"]);
        }
    }
    let current = ws
        .readiness_streams()
        .map(|(p, b, _)| (p, b))
        .collect::<BTreeMap<_, _>>();
    let mut packages = Vec::new();
    for row in array(&report["screens"]) {
        let action = match row["status"].as_str() {
            Some("unchanged") => continue,
            Some("review") => "replace",
            Some("new") => "create",
            _ => bail!(
                "Cannot hand off {}. {}",
                row["sourcePath"],
                row["diagnostics"][0]["message"]
            ),
        };
        let source = row["sourcePath"].as_str().context("Missing screen path")?;
        let target = row["targetPath"].as_str().context("Missing target path")?;
        let mut approved = BTreeMap::new();
        let mut backup = BTreeMap::new();
        for (src, dst) in readiness::package_paths(source)
            .into_iter()
            .zip(readiness::package_paths(target))
        {
            let path = format!("source/{src}");
            if project.sources().contains(&path) {
                approved.insert(dst.clone(), project.read(&path)?);
            }
            if let Some(data) = current.get(dst.as_str()) {
                backup.insert(dst, data.to_vec());
            }
        }
        ensure!(
            approved.contains_key(target)
                && ((action == "replace" && backup.contains_key(target))
                    || (action == "create" && backup.is_empty())),
            "Missing or inconsistent screen package for {target}"
        );
        packages.push(Package {
            kind: "screen",
            name: row["name"].as_str().context("Missing screen name")?.into(),
            action,
            approved,
            backup,
        });
    }
    Ok(packages)
}

impl Handoff {
    pub fn review(project: &Project, workspace: &Workspace, device: &str) -> Result<Self> {
        let target = workspace.readiness_root();
        let fingerprint = snapshot(workspace)?;
        ensure!(
            workspace.readiness_devices().iter().any(|d| d == device),
            "Choose the exact device in this export."
        );
        let mut packages = assets::collect(project, workspace, device)?;
        packages.extend(screens(project, workspace, device)?);
        ensure!(
            !packages.is_empty(),
            "No changed or new packages for this device."
        );
        packages.sort_by_key(|p| match p.kind {
            "tags" => 0,
            "script" => 1,
            _ => 2,
        });
        let mut seen = BTreeSet::new();
        let mut names = BTreeSet::new();
        let mut total = 0usize;
        for package in &packages {
            ensure!(
                !package.approved.is_empty()
                    && names.insert((package.kind, normalized(&package.name))),
                "Empty or ambiguous package {}",
                package.name
            );
            ensure!(
                (package.action == "create") == package.backup.is_empty(),
                "Missing or unexpected backup for {}",
                package.name
            );
            for (folder, files) in [("approved", &package.approved), ("backup", &package.backup)] {
                for (file, bytes) in files {
                    paths::validate(file)?;
                    ensure!(
                        device == "."
                            || file
                                .strip_prefix(device)
                                .is_some_and(|s| s.starts_with('/')),
                        "Off-device package {file}"
                    );
                    ensure!(
                        seen.insert((folder, normalized(file))),
                        "Duplicate package file {file}"
                    );
                    total += bytes.len();
                    ensure!(
                        seen.len() <= 16384 && total <= 128 * 1024 * 1024,
                        "Too many files or bytes in this handoff."
                    );
                }
            }
        }
        let warnings = project.check(None)?;
        if let Some(blocker) = warnings.iter().find(|d| d["severity"] != "warning") {
            bail!(
                "Resolve project checks before export. {}",
                blocker["message"]
            );
        }
        let rows = packages
            .iter()
            .map(|p| {
                json!({
                    "kind":p.kind,"name":p.name,"action":p.action,
                    "approved":versions(&p.approved),"backup":versions(&p.backup)
                })
            })
            .collect::<Vec<_>>();
        let plan = json!({"format":"deifinu.native-handoff.1","device":device,
            "projectRevision":project.revision(),"targetRevision":fingerprint,
            "items":rows,"warnings":warnings});
        let bytes = serde_json::to_vec_pretty(&plan)?;
        ensure!(bytes.len() <= MAX_JSON, "The handoff plan is too large.");
        Ok(Self {
            project: project.root().to_owned(),
            target: target.to_owned(),
            device: device.into(),
            packages,
            plan,
            id: hash(&bytes),
            published: None,
        })
    }

    pub fn plan(&self) -> &Value {
        &self.plan
    }
    pub fn digest(&self) -> &str {
        &self.id
    }
    pub fn published(&self) -> Option<&Path> {
        self.published.as_deref()
    }
    pub fn target(&self) -> &Path {
        &self.target
    }

    pub fn review_text(&self, index: usize, file: &str, original: bool) -> Option<String> {
        let package = self.packages.get(index)?;
        let bytes = if original {
            &package.backup
        } else {
            &package.approved
        }
        .get(file)?;
        // Use the immutable submitted copy for previews, never a path from the UI.
        let end = bytes.len().min(1024 * 1024);
        let mut content = String::from_utf8_lossy(&bytes[..end]).into_owned();
        if end < bytes.len() {
            content.push_str("\n… preview limited to 1 MiB");
        }
        Some(content)
    }

    fn destination(&self, destination: &Path) -> Result<PathBuf> {
        let raw = absolute(destination)?;
        let parent = raw
            .parent()
            .context("Select a new folder below an existing parent.")?
            .canonicalize()?;
        let leaf = raw
            .file_name()
            .and_then(|v| v.to_str())
            .context("Choose a valid folder name.")?;
        paths::validate(leaf)?;
        let output = parent.join(leaf);
        ensure!(
            !output.try_exists()?,
            "Choose a new folder. The destination already exists."
        );
        for input in [&self.project, &self.target] {
            let canonical = input.canonicalize()?;
            // Check ancestors as well as spelling to catch alternate case and
            // aliases on filesystems that provide the same directory twice.
            ensure!(
                !contains(&canonical, &parent),
                "Choose a new folder outside the project and target export."
            );
        }
        for file in self.packages.iter().flat_map(|p| p.approved.keys()) {
            let path = output.join("workspace").join(file);
            ensure!(
                path.to_string_lossy()
                    .trim_start_matches(r"\\?\")
                    .encode_utf16()
                    .count()
                    < 256,
                "The VCI path would exceed 255 characters. Choose a shorter location."
            );
        }
        Ok(output)
    }

    fn verify_inputs(&self, project: &Project) -> Result<()> {
        ensure!(
            self.project == project.root()
                && self.plan["projectRevision"] == project.revision()
                && project.pending().is_empty(),
            "The project changed. Prepare a new review."
        );
        project.verify_draft(None)?;
        let root = absolute(&self.target)?;
        let fresh = Workspace::read(&root)?;
        ensure!(
            fresh.readiness_root() == self.target
                && snapshot(&fresh)? == self.plan["targetRevision"],
            "The target export changed. Open the fresh folder and review again."
        );
        Ok(())
    }

    /// The caller must collect a new explicit decision for every replacement
    /// and merge in this review. A failed publication never updates the inputs.
    pub fn publish(
        &mut self,
        project: &Project,
        destination: &Path,
        confirmed_fresh: bool,
        confirmed: &BTreeSet<usize>,
    ) -> Result<()> {
        ensure!(
            self.published.is_none(),
            "This handoff has already been exported."
        );
        let required = self
            .packages
            .iter()
            .enumerate()
            .filter_map(|(i, p)| (p.action != "create").then_some(i))
            .collect();
        ensure!(
            confirmed_fresh && *confirmed == required,
            "Confirm this export is complete and fresh and review every replacement and merge."
        );
        let output = self.destination(destination)?;
        self.verify_inputs(project)?;
        let stage = tempfile::Builder::new()
            .prefix(".deifinu-handoff-")
            .tempdir_in(output.parent().unwrap())?;
        fs::create_dir(stage.path().join("workspace"))?;
        let mut instructions = format!(
            "SIMATIC SD manual handoff\nDevice: {}\nPlan SHA-256: {}\n\n",
            self.device, self.id
        );
        instructions.push_str(GUIDE);
        for package in &self.packages {
            instructions.push_str(&format!(
                "\n{} {} — {}\n",
                package.action, package.kind, package.name
            ));
            for (folder, files) in [("approved", &package.approved), ("backup", &package.backup)] {
                for (file, bytes) in files {
                    let path = resolve(stage.path(), &format!("{folder}/{file}"))?;
                    fs::create_dir_all(path.parent().unwrap())?;
                    fs::File::create_new(&path)?.write_all(bytes)?;
                    instructions.push_str(&format!("  {folder}/{file}\n"));
                }
            }
        }
        fs::write(
            stage.path().join("plan.json"),
            serde_json::to_vec_pretty(&self.plan)?,
        )?;
        fs::write(stage.path().join("instructions.txt"), instructions)?;
        self.verify_inputs(project)?;
        ensure!(
            self.destination(destination)? == output,
            "Destination changed during review."
        );
        crate::vci::move_directory(stage.path(), &output)?;
        let _ = stage.keep();
        self.published = Some(output);
        Ok(())
    }

    pub fn compare_export(&self, folder: &Path) -> Result<Vec<String>> {
        let handoff = self
            .published
            .as_deref()
            .context("Approve and export this review first.")?;
        let plan = binary(&resolve(handoff, "plan.json")?, MAX_JSON)?;
        ensure!(hash(&plan) == self.id, "The approved plan changed.");
        // A map of expected files alone misses added companions or an
        // extra mapped package. Compare the complete approved and backup trees.
        for section in ["approved", "backup"] {
            let mut expected = BTreeMap::new();
            for p in &self.packages {
                for (file, data) in if section == "approved" {
                    &p.approved
                } else {
                    &p.backup
                } {
                    expected.insert(resolve(handoff, &format!("{section}/{file}"))?, data);
                }
            }
            let directory = resolve(handoff, section)?;
            if expected.is_empty() {
                ensure!(!directory.try_exists()?, "Unexpected handoff folder.");
                continue;
            }
            let mut pending = vec![directory];
            let mut entries = 0;
            while let Some(dir) = pending.pop() {
                for entry in fs::read_dir(dir)? {
                    entries += 1;
                    ensure!(entries <= 65536, "Too many entries in the handoff.");
                    let entry = entry?;
                    let path = entry.path();
                    ensure!(
                        absolute(&path)? == path,
                        "Invalid path in approved package."
                    );
                    if entry.file_type()?.is_dir() {
                        pending.push(path);
                        continue;
                    }
                    let bytes = expected.remove(&path).context("Unexpected handoff file.")?;
                    ensure!(
                        entry.file_type()?.is_file() && binary(&path, MAX_FILE)? == *bytes,
                        "The reviewed copy of {} changed.",
                        path.display()
                    );
                }
            }
            ensure!(expected.is_empty(), "Missing handoff files.");
        }
        let root = absolute(folder)?.canonicalize()?;
        for input in [handoff, &self.target, &self.project] {
            let path = input.canonicalize()?;
            ensure!(
                !contains(&path, &root) && !contains(&root, &path),
                "Use a separate fresh export after import."
            );
        }
        let fresh = Workspace::read(&root)?;
        snapshot(&fresh)?;
        compare::compare(&self.packages, &self.device, &fresh)
    }
}

const GUIDE: &str = "Keep this folder private. No changes were made to Portal.\n\
1. Back up the intended TIA project. Verify the device and save it before importing.\n\
2. Create a fresh SIMATIC SD workspace in the empty workspace folder or another short path. Establish mappings by exporting the existing target items. Verify each path against the plan. Stop if anything changed since review.\n\
3. Import only the listed packages, in order. Copy complete packages from approved, including companion files. For replacements, remove mapped companions absent from approved. Map new rows to the intended folder and verify each tag-table merge.\n\
4. Export the imported items from that same device to a separate fresh directory. Compare it with this review in Deifinu before saving in TIA. Inspect every difference. Check dependencies, compile and test in the target Runtime.\n\
5. On a failure, leave the project unsaved and restore the saved version. After a save, restore the project backup or remap original packages from backup. Remove new objects and reconcile merged tags manually. Earlier tag packages cannot remove added rows.\n";
