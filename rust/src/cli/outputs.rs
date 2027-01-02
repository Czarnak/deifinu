//! Keep user outputs out of the application's reclaimable temporary workspace.
use super::{
    Command, Faceplates, Vci,
    editor::{EditCommand, EditorCommand, ProjectCommand},
    parser::Integration,
};
use anyhow::{Result, ensure};
use std::path::{Path, PathBuf};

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
                check(&output.with_extension("layout.json"))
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

fn inside(path: &Path, root: &Path) -> bool {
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
fn resolve(path: &Path) -> Result<PathBuf> {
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
