//! Adapt retained project resources and pending screen edits to the content editor.
use super::*;

#[cfg(test)]
mod tests;

const BASELINE: &str = ".editor/baseline/";
const FILE_LIMIT: usize = 32 * 1024 * 1024;
const INPUT_LIMIT: usize = 64 * 1024 * 1024;

fn tags(path: &str) -> bool {
    path.starts_with("source/") && path.contains("/hmi tags/") && path.ends_with(".hmi.yml")
}

fn global(path: &str) -> bool {
    path.starts_with("source/")
        && path.contains("/scripts/")
        && (path.ends_with(".hmi.yml") || path.ends_with(".hmi.js"))
}

fn script_input(path: &str) -> bool {
    global(path) || (path.starts_with("source/") && path.ends_with(".hmi.js"))
}

fn faceplate(path: &str) -> bool {
    path.starts_with("faceplates/") && path.ends_with("/definition.json")
}

#[derive(Default)]
struct Selection {
    tags: bool,
    scripts: bool,
    references: bool,
}

impl Selection {
    fn for_operations(ops: &[&Value]) -> Self {
        let mut selected = Self::default();
        for operation in ops {
            match text(&operation["op"]) {
                "createTagTable" | "upsertInternalTags" | "renameInternalTag"
                | "deleteInternalTag" => {
                    selected.tags = true;
                }
                "renameGlobalFunction" | "renameGlobalScript" | "deleteGlobalScript" => {
                    selected.scripts = true;
                    selected.references = true;
                }
                _ => selected.scripts = true,
            }
        }
        selected
    }

    fn paths(&self, project: &Project, plan: &Plan) -> Vec<String> {
        // Preserve the manifest's order for import rewrites and diagnostics.
        // Unlisted files are not owned by the editor, even under source/.
        let contents = &project.manifest()["contents"];
        let sources = array(&contents["sources"])
            .iter()
            .chain(array(&contents["resources"]))
            .filter_map(Value::as_str)
            .filter(|path| project.sources().contains(*path));
        let definitions = array(&contents["faceplates"])
            .iter()
            .filter_map(|entry| entry["path"].as_str())
            .filter(|path| self.references && faceplate(&path.to_ascii_lowercase()));
        let mut seen = BTreeSet::new();
        sources
            .chain(definitions)
            .chain(plan.paths())
            .filter(|path| {
                let key = path.to_ascii_lowercase();
                (self.tags && tags(&key)
                    || self.scripts && script_input(&key)
                    || self.references && (key.ends_with(".xml") || faceplate(&key)))
                    && seen.insert(*path)
            })
            .map(str::to_owned)
            .collect()
    }
}

fn read_input(project: &Project, path: &str) -> Result<Vec<u8>> {
    if let Some(file) = project.files().get(path) {
        ensure!(
            file.size <= FILE_LIMIT as u64,
            "{} exceeds the 32 MiB editor input limit.",
            path.rsplit('/').next().unwrap_or(path)
        );
    }
    project.read(path)
}

fn charge(remaining: &mut usize, bytes: &[u8]) -> Result<()> {
    *remaining = remaining
        .checked_sub(bytes.len())
        .context("Project content inputs exceed 64 MiB.")?;
    Ok(())
}

fn update_resource(manifest: &mut Value, path: &str, remove: bool) -> Result<()> {
    let resources = &mut manifest["contents"]["resources"];
    if resources.is_null() {
        *resources = json!([]);
    }
    let entries = resources.as_array_mut().context("Invalid resources")?;
    if remove {
        if let Some(index) = entries.iter().position(|resource| resource == path) {
            entries.remove(index);
        }
    } else {
        entries.push(json!(path));
    }
    Ok(())
}

pub(super) fn edit_content(
    project: &Project,
    ops: &[&Value],
    manifest: &mut Value,
    plan: &mut Plan,
    event_path: Option<String>,
) -> Result<Value> {
    let selection = Selection::for_operations(ops);
    let baseline: Vec<_> = project
        .files()
        .keys()
        .filter_map(|path| path.strip_prefix(BASELINE))
        .collect();
    let mut request = json!({
        "files": {}, "baseline": baseline, "tagBaseline": {}, "operations": ops, "eventPath": event_path
    });
    let mut preambles = BTreeSet::new();
    let mut remaining = INPUT_LIMIT;
    for path in selection.paths(project, plan) {
        plan.guard(project, &path)?;
        let original;
        let bytes = match plan.changes.get(&path) {
            Some(None) => continue,
            Some(Some(bytes)) => bytes,
            None => {
                original = read_input(project, &path)?;
                &original
            }
        };
        charge(&mut remaining, bytes)?;
        request["files"][&path] = json!(decode(bytes)?);
        if bytes.starts_with(BOM) {
            preambles.insert(path);
        }
    }
    if selection.tags {
        for path in baseline
            .iter()
            .filter(|path| tags(&path.to_ascii_lowercase()))
        {
            let original = format!("{BASELINE}{path}");
            let bytes = read_input(project, &original)?;
            charge(&mut remaining, &bytes)?;
            request["tagBaseline"][*path] = json!(decode(&bytes)?);
        }
    }
    plan.guard(project, ".editor/project.json")?;
    plan.guard(project, "bundle.json")?;
    let result = edits::edit_content(&request)?;
    plan.diagnostics
        .extend_from_slice(array(&result["diagnostics"]));
    if !plan.success() {
        return Ok(Value::Null);
    }

    let mut changes = Vec::new();
    for (path, value) in result["changes"]
        .as_object()
        .context("Missing content edits")?
    {
        let key = path.to_ascii_lowercase();
        let resource = global(&key) || tags(&key);
        let exists = request["files"].get(path).is_some();
        ensure!(
            path.starts_with("source/")
                && (script_input(&key) || tags(&key))
                && !(value.is_null() && baseline.iter().any(|original| same_path(original, path))),
            "'{path}' is not an editable project content file."
        );
        if !exists {
            ensure!(
                resource
                    && !project.sources().iter().any(|known| same_path(known, path))
                    && !project.resolve(path)?.try_exists()?,
                "The project content destination '{path}' is unavailable."
            );
        }
        let after = value.as_str().map(|source| {
            if preambles.contains(path) {
                [BOM, source.as_bytes()].concat()
            } else {
                source.as_bytes().to_vec()
            }
        });
        ensure!(
            after.as_ref().is_none_or(|bytes| bytes.len() <= FILE_LIMIT),
            "'{path}' exceeds the 32 MiB editor file limit."
        );
        changes.push((path, after, resource && (!exists || value.is_null())));
    }
    for (path, after, update) in changes {
        if update {
            update_resource(manifest, path, after.is_none())?;
        }
        plan.stage(project, path, after)?;
    }
    Ok(result["eventImports"].clone())
}
