//! CLI workspace adjustments belong to the initial working copy. Keep the
//! retained baseline intact and leave the first undo step for the user's edits.
use super::*;

#[cfg(test)]
mod tests;
mod translation;

const BOM: &[u8] = b"\xef\xbb\xbf";

pub(super) fn apply(project: &Project) -> Result<(Changes, Vec<Value>)> {
    let mut changes = Changes::new();
    let mut adjustments = Vec::new();
    for screen in project.screens() {
        let path = format!("source/{}", screen.source_path);
        let original = project.read(&path)?;
        let text = std::str::from_utf8(original.strip_prefix(BOM).unwrap_or(&original))?;
        let (source, entries) =
            crate::workspace::intake(text, &screen.name, &screen.source_path)
                .map_err(|error| Problem("workspace_intake_failed", error.to_string()))?;
        ensure!(
            entries.is_empty() == (source == text)
                && entries.iter().all(|entry| entry["screen"] == screen.name
                    && entry["sourcePath"] == screen.source_path),
            Problem(
                "editor_failed",
                format!(
                    "Invalid workspace adjustment plan for '{}'.",
                    screen.source_path
                )
            )
        );
        if entries.is_empty() {
            continue;
        }
        let replacement = if original.starts_with(BOM) {
            [BOM, source.as_bytes()].concat()
        } else {
            source.into_bytes()
        };
        guard::validate_replacement(&path, &original, &replacement)?;
        let adjusted = std::str::from_utf8(replacement.strip_prefix(BOM).unwrap_or(&replacement))?;
        translation::validate(&screen.source_path, &screen.name, text, adjusted)?;
        changes.insert(path, Some(replacement));
        adjustments.extend(entries);
    }
    if changes.is_empty() {
        return Ok((changes, adjustments));
    }

    guard::validate_workspace(project, &changes)?;
    // Reproject only adjusted screens after all sources have been accepted.
    for screen in project.screens() {
        let path = format!("source/{}", screen.source_path);
        let Some(Some(bytes)) = changes.get(&path) else {
            continue;
        };
        let view = crate::batch::project_view(
            project,
            Some(&screen.view_path),
            &screen.source_path,
            &crate::bundle::Files::from([(path, bytes.clone())]),
        )?;
        ensure!(
            changes
                .insert(screen.view_path.clone(), Some(view))
                .is_none(),
            "The adjusted screen view must have a distinct path."
        );
    }

    let mut stage = project.stage(changes)?;
    check_projection_budget(&stage)?;
    let _lock = lock_stage(project.root())?;
    let writes = std::mem::take(&mut stage.pending)
        .into_iter()
        .map(|(path, after)| {
            Ok(journal::Change {
                before: Some(project.read(&path)?),
                path,
                after,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    journal::commit(project.root(), &writes, &[], stage.files())?;
    let changes = writes
        .into_iter()
        .map(|change| (change.path, change.after))
        .collect();
    Ok((changes, adjustments))
}

// A new private stage cannot legitimately contain an earlier save. Acquiring
// the normal write lock here could replay a journal added during planning.
fn lock_stage(root: &Path) -> Result<fs::File> {
    let path = resolve(root, ".editor/write.lock")?;
    if let Err(error) = fs::File::create_new(path) {
        ensure!(
            error.kind() != std::io::ErrorKind::AlreadyExists,
            guard::changed()
        );
        return Err(error.into());
    }
    journal::review_lock(root).map_err(|_| guard::changed().into())
}

fn check_projection_budget(project: &Project) -> Result<()> {
    let contents = &project.manifest()["contents"];
    let paths = project
        .screens()
        .iter()
        .map(|screen| screen.view_path.as_str())
        .chain(
            contents["faceplates"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|entry| entry["path"].as_str()),
        )
        .chain(
            ["inventory", "graphics", "lists"]
                .into_iter()
                .filter_map(|key| contents[key].as_str()),
        );
    let mut size = 0u64;
    for path in paths {
        size = size.saturating_add(
            project
                .files()
                .get(path)
                .context("Missing viewer projection.")?
                .size,
        );
        ensure!(
            size <= 64 * 1024 * 1024,
            "Bundle JSON '{path}' exceeds the bundle's 64 MiB projection limit. Choose fewer screens or resources."
        );
    }
    Ok(())
}
