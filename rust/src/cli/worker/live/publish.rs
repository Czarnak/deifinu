//! Publish verified worker bytes without allowing an export to replace user data.
mod stage;

use crate::{outputs, startup::workspaces::paths};
use anyhow::{Context, Result, bail, ensure};
use deifinu::vci::validate_path;
use paths::movable_directory as directory;
use stage::Stage;
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io;
use std::path::{Component, Path, PathBuf};
use uuid::Uuid;

pub(in crate::worker) struct Destination {
    path: PathBuf,
    original: Option<File>,
    _parents: Vec<File>,
}

impl Destination {
    pub(in crate::worker) fn pin(
        path: &Path,
        project: &Path,
        data_root: &Path,
        retained: bool,
    ) -> Result<Self> {
        let path = std::path::absolute(path)?;
        let parent = path
            .parent()
            .context("Choose a folder below the drive root for the live export.")?;
        let name = path
            .file_name()
            .context("Choose a folder below the drive root for the live export.")?;
        for component in path.components() {
            if let Component::Normal(value) = component {
                validate_path(value.to_str().context("Invalid live export path.")?)?;
            }
        }
        let path = parent.join(name);
        let project = std::path::absolute(project)?;
        let project = project
            .parent()
            .context("The attached project has no parent directory.")?;
        let guard = || -> Result<()> {
            ensure!(
                !outputs::inside(&path, project)
                    && !outputs::inside(
                        &outputs::resolve(parent)?.join(name),
                        &outputs::resolve(project)?
                    ),
                "Choose a live export folder outside the attached project."
            );
            if retained {
                outputs::check_output(&path, data_root)?;
            }
            Ok(())
        };
        guard()?;
        check(&crate::worker::cancelled)?;
        let parents = paths::pin_directory(parent, true)?;
        guard()?;
        let original = match path.symlink_metadata() {
            Ok(meta) if !meta.is_dir() => {
                bail!(
                    "The live export path '{}' is already a file.",
                    path.display()
                )
            }
            Ok(meta) => {
                ensure!(paths::plain(&meta), "{}", empty_error(&path));
                let handle = directory(&path)?;
                require_empty(&path)?;
                Some(handle)
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => None,
            Err(err) => return Err(err.into()),
        };
        Ok(Self {
            path,
            original,
            _parents: parents,
        })
    }

    pub(in crate::worker) fn publish(self, files: &BTreeMap<String, Vec<u8>>) -> Result<PathBuf> {
        self.publish_with(files, crate::worker::cancelled)
    }

    fn publish_with(
        self,
        files: &BTreeMap<String, Vec<u8>>,
        cancelled: impl Fn() -> bool,
    ) -> Result<PathBuf> {
        check(&cancelled)?;
        let mut stage = Stage::create(self.path.parent().unwrap())?;
        stage.write(files, &cancelled)?;
        self.commit(&mut stage, &cancelled)?;
        Ok(self.path)
    }

    fn commit(&self, stage: &mut Stage<'_>, cancelled: &impl Fn() -> bool) -> Result<()> {
        stage.check_inventory()?;
        check(cancelled)?;
        let Some(original) = &self.original else {
            return stage.install(&self.path, cancelled, || Ok(()));
        };

        // Keep ownership, identity and permissions of the original empty directory
        // until publication has succeeded. All three renames refuse replacement.
        require_empty(&self.path)?;
        let parked = sibling(self.path.parent().unwrap());
        paths::rename_new(original, &parked)?;
        let result = stage.install(&self.path, cancelled, || {
            require_empty(&parked)?;
            paths::delete_on_close(original, true)?;
            Ok(())
        });
        if let Err(error) = &result {
            // If another writer has taken the name, preserve both entries.
            paths::rename_new(original, &self.path).with_context(|| {
                format!(
                    "{error} The original live export directory remains at '{}'.",
                    parked.display()
                )
            })?;
        }
        result
    }
}

fn check(cancelled: &impl Fn() -> bool) -> Result<()> {
    if cancelled() {
        return Err(
            io::Error::new(io::ErrorKind::Interrupted, "The operation was canceled.").into(),
        );
    }
    Ok(())
}

fn sibling(parent: &Path) -> PathBuf {
    parent.join(format!(".deifinu-live-{}", Uuid::new_v4().simple()))
}

fn empty_error(path: &Path) -> String {
    format!(
        "The live export folder '{}' must be an ordinary, empty folder.",
        path.display()
    )
}

fn require_empty(path: &Path) -> Result<()> {
    ensure!(
        fs::read_dir(path)?.next().is_none(),
        "{}",
        empty_error(path)
    );
    Ok(())
}

#[cfg(test)]
mod tests;
