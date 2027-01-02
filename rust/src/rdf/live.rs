//! Discover compiles only inside the attached project. A matching screen name
//! corroborates a device, but cannot distinguish two stations using a template.
use super::*;
use crate::vci::Workspace;
use selection::{FileStamp, live_fingerprint};

#[cfg(test)]
mod tests;

const AMBIGUOUS: &str = "The selected live HMI software could also belong to another Saved device.";
const UNVERIFIED: &str =
    "The Saved compile could not be corroborated for the selected live station and HMI software.";
const CONFLICT: &str =
    "The selected Saved compile does not match the expected project or HMI software.";

impl PinnedInput {
    /// Only the folder chosen before attachment is eligible. A different
    /// catalogue matching the software name can never replace that selection.
    pub fn bind(
        &self,
        project: &Path,
        station: &str,
        software: &str,
        workspace: &Workspace,
    ) -> Result<Saved> {
        let project = std::path::absolute(project)?;
        ensure!(
            project.is_file(),
            "The expected engineering project file could not be located."
        );
        unlinked(&project)?;
        let project = project.canonicalize()?;
        let parent = project.parent().context("Missing project directory.")?;
        let (root, inputs) = self.selected(parent)?;
        self.verify()?;
        let workspace = workspace.live_inputs(parent, station, software)?;
        let start = Instant::now();
        let mut saved = read(root, ReadMode::Bundle, start)?;
        ensure!(
            &saved.stamp.inputs == inputs,
            "The selected Saved folder changed while reading."
        );
        let info = identity::manifest(saved.files.get(MANIFEST).context(UNVERIFIED)?)?;
        let name = project
            .file_stem()
            .and_then(|v| v.to_str())
            .context(UNVERIFIED)?;
        ensure!(
            info.project.as_deref().is_none_or(|p| p == name)
                && info.software.as_deref().is_none_or(|s| s == software),
            CONFLICT
        );
        ensure!(
            saved
                .identity
                .screen
                .values()
                .any(|name| workspace.names.contains(name)),
            "The VCI workspace and selected Saved folder have no matching screen names."
        );
        ensure!(
            info.project.is_some() && info.software.is_some(),
            UNVERIFIED
        );
        let discovery = Discovery::scan(&project, software, start)?;
        discovery.check_selection(&saved)?;
        saved.stamp.live = Some(Box::new(discovery));
        saved.stamp.workspace = Some(workspace);
        Ok(saved)
    }
}

#[derive(Clone, PartialEq)]
pub(super) struct Discovery {
    project: PathBuf,
    project_stamp: FileStamp,
    software: String,
    selected: PathBuf,
    // Include all candidates so a new or changed sibling invalidates the match.
    candidates: BTreeMap<PathBuf, (FileStamp, FileStamp)>,
}

impl Discovery {
    fn scan(project: &Path, software: &str, start: Instant) -> Result<Self> {
        let name = project
            .file_stem()
            .and_then(|s| s.to_str())
            .context("Missing project name.")?;
        ensure!(
            project
                .extension()
                .and_then(|s| s.to_str())
                .is_some_and(|s| {
                    s.to_ascii_lowercase().starts_with("ap")
                        && s.as_bytes().get(2).is_some_and(u8::is_ascii_digit)
                }),
            "The expected engineering project file could not be located."
        );
        unlinked(project)?;
        let folder = project
            .parent()
            .context("Missing project directory.")?
            .join("IM/HMI/I");
        ensure!(
            folder.try_exists()?,
            "No Saved HMI compile was found. Compile and save the project in Portal."
        );
        unlinked(&folder)?;

        // The engineering file may be open for writing in Portal. Fingerprint
        // it with read/write sharing, without parsing it.
        let mut remaining = 512 * MIB as u64;
        let project_stamp = live_fingerprint(project, true, &mut remaining, start, None)?;
        let mut selected = None;
        let mut candidates = BTreeMap::new();
        for (index, entry) in fs::read_dir(folder)?.enumerate() {
            check(start)?;
            ensure!(
                index < 8192,
                "Too many entries in the compiled device folder."
            );
            let entry = entry?;
            let number = entry.file_name();
            if !number.to_str().is_some_and(|s| {
                (1..=10).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit())
            }) {
                continue;
            }
            unlinked(&entry.path())?;
            if !entry.file_type()?.is_dir() {
                continue;
            }
            let saved = entry.path().join("Saved");
            let catalog = saved.join(IDENTIFICATION);
            if !catalog.try_exists()? {
                continue;
            }
            ensure!(candidates.len() < 128, "Too many Saved HMI devices.");
            let catalog = live_fingerprint(&catalog, false, &mut remaining, start, None)?;
            let path = saved.join(MANIFEST);
            ensure!(path.is_file(), AMBIGUOUS);
            let mut manifest = Vec::new();
            let stamp = live_fingerprint(&path, false, &mut remaining, start, Some(&mut manifest))?;
            let info = identity::manifest(&manifest)?;
            if info.software.context(AMBIGUOUS)? == software {
                ensure!(selected.is_none(), AMBIGUOUS);
                ensure!(info.project.as_deref() == Some(name), CONFLICT);
                selected = Some(saved.clone());
            }
            candidates.insert(saved, (catalog, stamp));
        }
        Ok(Self {
            project: project.to_owned(),
            project_stamp,
            software: software.to_owned(),
            selected: selected.context("No Saved compile matches the selected HMI software.")?,
            candidates,
        })
    }

    pub(super) fn project_folder(&self) -> Result<&Path> {
        self.project.parent().context("Missing project directory.")
    }

    fn check_selection(&self, saved: &Saved) -> Result<()> {
        let (catalog, manifest) = &self.candidates[&self.selected];
        ensure!(
            self.selected.canonicalize()? == saved.path()
                && saved
                    .files
                    .get(MANIFEST)
                    .is_some_and(|bytes| <[u8; 32]>::from(Sha256::digest(bytes)) == manifest.digest)
                && <[u8; 32]>::from(Sha256::digest(&saved.files[IDENTIFICATION])) == catalog.digest,
            "Saved identity changed during discovery."
        );
        Ok(())
    }

    pub(super) fn verify(&self, start: Instant) -> Result<()> {
        ensure!(
            Self::scan(&self.project, &self.software, start)? == *self,
            "The project or available Saved devices changed. Read the HMI again."
        );
        Ok(())
    }
}

#[cfg(test)]
impl Saved {
    pub(crate) fn for_live(project: &Path, software: &str) -> Result<Self> {
        let start = Instant::now();
        let discovery = Discovery::scan(project, software, start)?;
        let path = &discovery.selected;
        let mut saved = read(path, ReadMode::Full, start)?;
        discovery.check_selection(&saved)?;
        saved.stamp.live = Some(Box::new(discovery));
        Ok(saved)
    }

    pub(crate) fn corroborate(
        &self,
        project_root: &Path,
        software: &str,
        screens: &HashSet<&str>,
    ) -> Result<()> {
        let discovery = self
            .stamp
            .live
            .as_ref()
            .context("Expected a live Saved match.")?;
        ensure!(
            discovery
                .project
                .parent()
                .context("Missing project directory.")?
                .canonicalize()?
                == project_root
                && discovery.software == software,
            "The capture and Saved project or software do not match."
        );
        ensure!(
            self.identity
                .screen
                .values()
                .any(|name| screens.contains(name.as_str())),
            "The live device and Saved compile share no screen names."
        );
        Ok(())
    }

    pub(crate) fn live_report(&self) -> serde_json::Value {
        serde_json::json!({
            "identity":"verified", "freshness":"unverified", "device":self.report.device,
            "compiledAt":self.report.compiled_at, "images":self.report.images,
            "faceplateTypes":self.identity.faceplates.len()
        })
    }
}
