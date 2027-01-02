//! Keep user outputs out of the application's reclaimable temporary workspace.
use super::{
    Command, Faceplates, Vci,
    editor::{EditCommand, EditorCommand, ProjectCommand},
    parser::Integration,
};
use anyhow::{Result, ensure};
use std::path::{Path, PathBuf};

/// Keep an output directory from being redirected into a project or a
/// VCI workspace after its checks, including during plan serialization.
pub(super) fn with_output_parent<T>(
    path: &Path,
    write: impl FnOnce(&Path) -> Result<T>,
) -> Result<T> {
    let path = std::path::absolute(path)?;
    #[cfg(windows)]
    let _pins = super::startup::workspaces::paths::pin_directory(
        path.parent()
            .ok_or_else(|| anyhow::anyhow!("Expected a file name."))?,
        false,
    )?;
    write(&path)
}

pub(super) fn check_output(path: &Path, data: &Path) -> Result<()> {
    let reserved = data.join("workspaces");
    let path = std::path::absolute(path)?;
    ensure!(
        !inside(&path, &reserved) && !inside(&resolve(&path)?, &resolve(&reserved)?),
        "Choose an output path outside Deifinu's temporary workspace folder."
    );
    Ok(())
}

impl Command {
    pub(super) fn check_outputs(&self, data: &Path) -> Result<()> {
        let check = |path: &Path| check_output(path, data);
        match self {
            Self::Vci(Vci::Bundle { destination, .. }) => check(destination),
            Self::Editor(EditorCommand::Project(ProjectCommand::Create { project, .. })) => {
                check(project)
            }
            Self::Editor(EditorCommand::Edit(EditCommand::ScreenFile {
                out: Some(path), ..
            })) => check(path),
            Self::Faceplates(
                Faceplates::Add { registry, .. }
                | Faceplates::Select { registry, .. }
                | Faceplates::Register { registry, .. },
            ) => check(registry),
            Self::Integration(Integration::Render { output, .. }) => {
                check(output)?;
                check(&super::render::layout_path(output))
            }
            Self::Integration(
                Integration::Plan { output, .. }
                | Integration::Probe {
                    output,
                    allow: true,
                    ..
                },
            ) => check(output),
            Self::Integration(Integration::Bundle { output, keep, .. }) => {
                check(output)?;
                if let Some(path) = keep {
                    check(path)?;
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }
}

pub(super) fn inside(path: &Path, root: &Path) -> bool {
    path.ancestors().any(|ancestor| {
        #[cfg(windows)]
        {
            super::startup::same_path(ancestor, root)
        }
        #[cfg(not(windows))]
        {
            ancestor == root
        }
    })
}

// Resolve existing ancestors, including a final file link. An unresolved
// link must not be mistaken for an ordinary missing destination.
pub(super) fn resolve(path: &Path) -> Result<PathBuf> {
    for parent in path.ancestors() {
        match parent.symlink_metadata() {
            Ok(_) => {
                let resolved = parent.canonicalize()?;
                let tail = path.strip_prefix(parent)?;
                // Joining an empty tail would add a trailing separator and
                // break ordinal Windows comparisons against child ancestors.
                return Ok(if tail.as_os_str().is_empty() {
                    resolved
                } else {
                    resolved.join(tail)
                });
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(e.into()),
        }
    }
    Ok(path.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn plan_output_keeps_the_checked_parent_until_publication() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let parent = temp.path().join("plans");
        let moved = temp.path().join("moved");
        std::fs::create_dir(&parent)?;
        let plan = parent.join("review.json");
        std::fs::write(&plan, b"existing")?;
        with_output_parent(&plan, |file| {
            assert!(std::fs::rename(&parent, &moved).is_err());
            assert!(deifinu::bundle::write_new(file, b"other").is_err());
            Ok(())
        })?;
        assert_eq!(std::fs::read(&plan)?, b"existing");
        std::fs::rename(&parent, &moved)?;
        Ok(())
    }
    #[test]
    fn existing_workspace_root_stays_an_ancestor_after_resolution() -> Result<()> {
        let data = tempfile::tempdir()?;
        let root = data.path().join("workspaces");
        std::fs::create_dir(&root)?;
        assert!(inside(
            &resolve(&root.join("missing/bundle"))?,
            &resolve(&root)?
        ));
        Ok(())
    }

    #[test]
    fn rejects_workspace_descendants_but_accepts_similar_names() {
        let temp = tempfile::tempdir().unwrap();
        let data = temp.path();
        for (path, allowed) in [
            ("workspaces/a/b", false),
            ("workspaces", false),
            ("workspaces-2/a", true),
        ] {
            let command = Command::Editor(EditorCommand::Project(ProjectCommand::Create {
                project: data.join(path),
                from: None,
            }));
            assert_eq!(command.check_outputs(data).is_ok(), allowed);
        }
    }
}
