//! Discover compiles only inside the attached project. A matching screen name
//! corroborates a device, but cannot distinguish two stations using a template.
use super::*;
use crate::hash::sha256_hex;

#[derive(Clone, PartialEq)]
pub(super) struct Discovery {
    project: PathBuf,
    project_digest: [u8; 32],
    software: String,
    selected: PathBuf,
    // Include all candidates so a new or changed sibling invalidates the match.
    candidates: BTreeMap<PathBuf, (String, String)>,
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
            "The open project has no recognized engineering file."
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
        let mut file = open_input(project, true)?;
        let meta = file.metadata()?;
        let mut remaining = 512 * MIB;
        ensure!(
            meta.is_file() && meta.len() <= remaining as u64,
            "Invalid or oversized project file."
        );
        let mut digest = Sha256::new();
        let mut buf = vec![0; 64 * 1024];
        let mut size = meta.len() as usize;
        while size > 0 {
            check(start)?;
            let chunk = size.min(buf.len());
            file.read_exact(&mut buf[..chunk])?;
            digest.update(&buf[..chunk]);
            size -= chunk;
        }
        ensure!(
            file.read(&mut [0])? == 0 && file.metadata()?.modified()? == meta.modified()?,
            "The project changed during discovery."
        );
        remaining -= meta.len() as usize;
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
            unlinked(&catalog)?;
            let catalog = read_input(&catalog, remaining.min(32 * MIB), start)?;
            remaining -= catalog.len();
            let path = saved.join(MANIFEST);
            unlinked(&path).context("A Saved HMI device has no accessible compile manifest.")?;
            let manifest = read_input(&path, remaining.min(2 * MIB), start)?;
            remaining -= manifest.len();
            let info = identity::manifest(&manifest)?;
            if info
                .software
                .context("A Saved device has no HMI software identity.")?
                == software
            {
                ensure!(
                    selected.is_none(),
                    "Multiple Saved devices identify the selected HMI software."
                );
                ensure!(
                    info.project.as_deref() == Some(name),
                    "Saved project identity is missing or does not match."
                );
                selected = Some(saved.clone());
            }
            candidates.insert(saved, (sha256_hex(&catalog), sha256_hex(&manifest)));
        }
        Ok(Self {
            project: project.to_owned(),
            project_digest: digest.finalize().into(),
            software: software.to_owned(),
            selected: selected.context("No Saved compile matches the selected HMI software.")?,
            candidates,
        })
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
        let (catalog, manifest) = &discovery.candidates[path];
        ensure!(
            saved
                .files
                .get(MANIFEST)
                .is_some_and(|bytes| sha256_hex(bytes) == *manifest)
                && sha256_hex(&saved.files[IDENTIFICATION]) == *catalog,
            "Saved identity changed during discovery."
        );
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
