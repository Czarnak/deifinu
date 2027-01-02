//! A compiled export is paired with all valid screens in its selected scope.
//! Guard every VCI input, including files omitted from the resulting bundle.
use super::{MIB, Workspace, read_file, screen_root, source_paths};
use anyhow::{Context, Result, ensure};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::SystemTime;

const CHANGED: &str = "The selected inputs changed while reading. Reopen the workspace and select the Saved compile again.";
const SINGLE_DEVICE: &str =
    "Choose screens from one VCI HMI device when including compiled graphics.";

#[derive(Clone, PartialEq)]
struct SourceStamp {
    modified: SystemTime,
    digest: [u8; 32],
}

#[derive(Clone)]
pub(crate) struct CompiledInputs {
    root: PathBuf,
    requested: PathBuf,
    sources: BTreeMap<String, SourceStamp>,
    pub(crate) names: HashSet<String>,
    pub(crate) exported_at: SystemTime,
}

impl Workspace {
    pub(crate) fn live_inputs(
        &self,
        project: &Path,
        station: &str,
        software: &str,
    ) -> Result<CompiledInputs> {
        ensure!(
            !self.from_folder()
                && self.live_compiled
                && self.live_project.as_deref() == Some(project)
                && !station.trim().is_empty()
                && !software.trim().is_empty(),
            "Expected a live export of the selected project and HMI device."
        );
        let screens = self.ordered_screen_paths();
        let pc = format!("{station}/{software}");
        for path in &screens {
            let device = self.device_for_saved(path)?;
            ensure!(
                device == station || device == pc,
                "The worker's export device does not match the selected device and software."
            );
        }
        self.compiled_inputs(&screens)
    }

    pub(crate) fn compiled_screens(
        &self,
        selected: &[String],
    ) -> Result<Vec<(&str, &serde_json::Value)>> {
        let scope = &self
            .packages
            .get(selected.first().context(SINGLE_DEVICE)?)
            .context(SINGLE_DEVICE)?
            .scope;
        self.screens
            .keys()
            .filter(|path| &self.packages[*path].scope == scope)
            .map(|path| screen_root(&self.sources[path].document).context(CHANGED))
            .collect()
    }

    pub(crate) fn compiled_inputs(&self, selected: &[String]) -> Result<CompiledInputs> {
        let scope = &self
            .packages
            .get(selected.first().context(SINGLE_DEVICE)?)
            .context(SINGLE_DEVICE)?
            .scope;
        ensure!(
            selected.iter().all(|path| self
                .packages
                .get(path)
                .is_some_and(|package| &package.scope == scope)),
            SINGLE_DEVICE
        );
        let requested = self.requested_root.as_deref().context(CHANGED)?;
        let sources = snapshot(requested, &self.root).context(CHANGED)?;
        self.check_sources(&sources)?;
        let mut names = HashSet::new();
        let mut exported_at = None;
        for path in self
            .screens
            .keys()
            .filter(|path| &self.packages[*path].scope == scope)
        {
            let (name, _) = screen_root(&self.sources[path].document).context(CHANGED)?;
            names.insert(name.to_owned());
            exported_at = exported_at.max(Some(sources[path].modified));
        }
        Ok(CompiledInputs {
            root: self.root.clone(),
            requested: requested.to_owned(),
            sources,
            names,
            exported_at: exported_at.context(SINGLE_DEVICE)?,
        })
    }

    fn check_sources(&self, sources: &BTreeMap<String, SourceStamp>) -> Result<()> {
        ensure!(
            sources.len() == self.sources.len()
                && self.sources.iter().all(|(path, source)| {
                    sources.get(path).is_some_and(|stamp| {
                        stamp.digest == <[u8; 32]>::from(Sha256::digest(&source.bytes))
                    })
                }),
            CHANGED
        );
        Ok(())
    }
}

impl CompiledInputs {
    pub(crate) fn check_live(&self, workspace: &Workspace, project: &Path) -> Result<()> {
        ensure!(
            !workspace.from_folder()
                && workspace.live_compiled
                && workspace.live_project.as_deref() == Some(project)
                && workspace.requested_root.as_ref() == Some(&self.requested)
                && workspace.root == self.root,
            "Choose the original live workspace."
        );
        workspace.check_sources(&self.sources)
    }

    pub(crate) fn verify(&self) -> Result<()> {
        ensure!(
            snapshot(&self.requested, &self.root).context(CHANGED)? == self.sources,
            CHANGED
        );
        Ok(())
    }
}

fn snapshot(requested: &Path, root: &Path) -> Result<BTreeMap<String, SourceStamp>> {
    ensure!(requested.canonicalize()? == root, CHANGED);
    let mut remaining = 64 * MIB;
    let mut sources = BTreeMap::new();
    for path in source_paths(root)? {
        let file = root.join(&path);
        let before = fs::symlink_metadata(&file)?;
        ensure!(before.is_file() && file.canonicalize()? == file, CHANGED);
        let modified = before.modified()?;
        let bytes = read_file(&file, remaining)?;
        remaining -= bytes.len();
        let digest = Sha256::digest(&bytes).into();
        let after = fs::symlink_metadata(&file)?;
        ensure!(
            after.is_file()
                && after.len() == before.len()
                && after.len() == bytes.len() as u64
                && after.modified()? == modified,
            CHANGED
        );
        sources.insert(path, SourceStamp { modified, digest });
    }
    Ok(sources)
}
