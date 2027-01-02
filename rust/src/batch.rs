//! Translate editor plans into one guarded project transaction. The engine
//! operates on text, while the host owns paths, byte encodings and publication.
mod content;
mod lifecycle;
use content::edit_content;
use lifecycle::lifecycle;

use crate::{
    bundle::{Files, array},
    editor::{Changes, Problem, Project, Screen, move_new},
    edits, ordinal_path_key, projection,
    values::text,
};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::Path;

const SUFFIX: &str = ".screen.hmi.yml";
const EVENT_SUFFIX: &str = ".screen.VirtualEventModule.hmi.js";
// Fingerprint order is part of the shared screen edit protocol.
const PACKAGE: [(&str, &str); 5] = [
    ("source", SUFFIX),
    ("textLibrary", ".screen.TextLibrary.hmi.yml"),
    ("fontLibrary", ".screen.FontLibrary.hmi.yml"),
    ("eventModule", EVENT_SUFFIX),
    ("triggerModule", ".screen.VirtualTriggerModule.hmi.js"),
];
const BOM: &[u8] = b"\xef\xbb\xbf";

pub fn read(path: &Path) -> Result<Vec<u8>> {
    use std::io::Read;
    let input = match fs::File::open(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            anyhow::bail!(
                "Could not find file '{}'.",
                std::path::absolute(path)?.display()
            )
        }
        result => result?,
    };
    ensure!(input.metadata()?.is_file(), "Expected a regular file");
    let mut result = Vec::new();
    input.take(32 * 1024 * 1024 + 1).read_to_end(&mut result)?;
    ensure!(
        result.len() <= 32 * 1024 * 1024,
        "{} exceeds the 32 MiB editor input limit.",
        path.file_name().unwrap_or_default().to_string_lossy()
    );
    Ok(result)
}
fn decode(bytes: &[u8]) -> Result<&str> {
    Ok(std::str::from_utf8(
        bytes.strip_prefix(BOM).unwrap_or(bytes),
    )?)
}
fn encode(old: Option<&Vec<u8>>, value: &str) -> Vec<u8> {
    if old.is_some_and(|s| s.starts_with(BOM)) {
        [BOM, value.as_bytes()].concat()
    } else {
        value.as_bytes().to_vec()
    }
}

#[derive(Default)]
pub struct Plan {
    pub(crate) origin: Option<crate::editor::PlanOrigin>,
    pub changes: Changes,
    /// Publication and undo use the editor's order, independent of the path index.
    pub(crate) order: Vec<String>,
    /// Unchanged inputs pinned by the project snapshot, including absent files.
    pub(crate) guards: Vec<String>,
    /// Fingerprint of the same input snapshot used to compute a screen edit.
    pub original_hash: Option<String>,
    pub hash: Option<String>,
    pub diagnostics: Vec<Value>,
    pub series_preview: Option<Value>,
    pub source_path: Option<String>,
}
impl Plan {
    pub fn success(&self) -> bool {
        !self.diagnostics.iter().any(|d| d["severity"] == "error")
    }
    pub fn paths(&self) -> Vec<&str> {
        self.order
            .iter()
            .filter(|p| p.starts_with("source/"))
            .map(String::as_str)
            .collect()
    }
    fn invalid(message: &str) -> Self {
        Self {
            diagnostics: vec![json!({"code":"invalid_batch","severity":"error","message":message})],
            ..Self::default()
        }
    }

    fn rollback(&mut self) {
        self.changes.clear();
        self.order.clear();
        self.guards.clear();
        self.hash.clone_from(&self.original_hash);
        self.series_preview = None;
    }

    fn guard(&mut self, project: &Project, path: &str) -> Result<()> {
        if self.changes.contains_key(path) || self.guards.iter().any(|p| p == path) {
            return Ok(());
        }
        if !project.files().contains_key(path) {
            ensure!(
                !project.resolve(path)?.try_exists()?,
                Problem(
                    "project_changed",
                    format!("{path} changed on disk. Reopen the project before saving."),
                )
            );
        }
        self.guards.push(path.to_owned());
        Ok(())
    }
    fn check(&mut self, expected: &Value, actual: &str) -> bool {
        if !expected.is_null() && !text(expected).eq_ignore_ascii_case(actual) {
            self.diagnostics.push(json!({"code":"stale_hash","severity":"error","message":"The screen or one of its companion files changed. Read the screen package again before editing."}));
            return false;
        }
        true
    }
    fn stage(&mut self, project: &Project, path: &str, data: Option<Vec<u8>>) -> Result<()> {
        let before = if project.files().contains_key(path) {
            Some(project.read(path)?)
        } else {
            None
        };
        if before != data {
            self.write(path, data);
        } else {
            if self.changes.remove(path).is_some() {
                self.order.retain(|p| p != path);
            }
            self.guard(project, path)?;
        }
        Ok(())
    }

    fn write(&mut self, path: &str, data: Option<Vec<u8>>) {
        if self.changes.insert(path.to_owned(), data).is_none() {
            self.order.push(path.to_owned());
            self.guards.retain(|p| p != path);
        }
    }
}

fn same_path(left: &str, right: &str) -> bool {
    left.eq_ignore_ascii_case(right)
        || (!left.is_ascii()
            && !right.is_ascii()
            && ordinal_path_key(left) == ordinal_path_key(right))
}

fn fingerprint(files: &Files, stem: &str) -> Result<String> {
    let mut hash = Sha256::new();
    for (_, suffix) in PACKAGE {
        let path = format!("{stem}{suffix}");
        let bytes = files
            .iter()
            .find(|(name, _)| same_path(name, &path))
            .map(|(_, data)| data);
        ensure!(
            suffix != SUFFIX || bytes.is_some(),
            "The screen package has no primary source."
        );
        hash.update([u8::from(bytes.is_some())]);
        if let Some(data) = bytes {
            hash.update(Sha256::digest(data));
        }
    }
    Ok(crate::hash::hex_lower(&hash.finalize()))
}

// Resolve names once with Windows case semantics and retain the original
// spelling when publishing a copy. Unknown or duplicate roles are ambiguous.
fn member_names<'a>(
    stem: &str,
    paths: impl IntoIterator<Item = &'a str>,
    declared: Option<&BTreeSet<String>>,
) -> Result<BTreeMap<String, String>> {
    let prefix = ordinal_path_key(&format!("{stem}.screen."));
    let mut names = BTreeMap::new();
    for path in paths {
        // Case conversion can change the UTF-8 byte length of a stem.
        // Split the suffix from the same representation used for matching.
        let folded;
        let tail = if prefix.is_ascii() {
            path.get(..prefix.len())
                .filter(|p| p.eq_ignore_ascii_case(&prefix))
                .map(|_| &path[prefix.len()..])
        } else {
            folded = ordinal_path_key(path);
            folded.strip_prefix(&prefix)
        };
        let Some(tail) = tail.filter(|tail| !tail.contains('/')) else {
            continue;
        };
        if declared.is_some_and(|sources| !sources.contains(path)) {
            return Err(Problem(
                "untracked_screen_companion",
                format!("The retained screen package does not declare '{path}'."),
            )
            .into());
        }
        let invalid = || {
            Problem(
                "unsupported_screen_companion",
                format!(
                    "The screen package contains an ambiguous, unsupported or shared file '{path}'."
                ),
            )
        };
        let (_, role) = PACKAGE
            .iter()
            .find(|(_, s)| s[".screen.".len()..].eq_ignore_ascii_case(tail))
            .ok_or_else(invalid)?;
        if names
            .insert(format!("{stem}{role}"), path.to_owned())
            .is_some()
        {
            return Err(invalid().into());
        }
    }
    Ok(names)
}

impl Project {
    fn package_files(&self, screen: &Screen, changes: &Changes) -> Result<(String, Files)> {
        let path = format!("source/{}", screen.source_path);
        let stem = screen_stem(&path)?.to_owned();
        let names = member_names(
            &stem,
            self.files().keys().map(String::as_str),
            Some(self.sources()),
        )?;
        let resources = array(&self.manifest()["contents"]["resources"]);
        for name in names.values() {
            if resources.iter().any(|r| same_path(text(r), name)) {
                return Err(Problem(
                    "unsupported_screen_companion",
                    format!("The screen package contains an ambiguous, unsupported or shared file '{name}'."),
                )
                .into());
            }
        }
        let mut files = Files::new();
        for (_, suffix) in PACKAGE {
            let key = format!("{stem}{suffix}");
            let existing = names.get(&key);
            let path = existing.unwrap_or(&key);
            match changes.get(path) {
                Some(Some(data)) => {
                    decode(data)?;
                    files.insert(key, data.clone());
                }
                None if existing.is_some() => {
                    let bytes = self.read(path)?;
                    decode(&bytes)?;
                    files.insert(key, bytes);
                }
                _ => (),
            }
        }
        Ok((stem, files))
    }

    pub fn fingerprint(&self, screen: &Screen) -> Result<String> {
        let (stem, files) = self.package_files(screen, &Changes::new())?;
        fingerprint(&files, &stem)
    }
}

fn edit(
    files: &mut Files,
    stem: &str,
    batch: &Value,
    project: Option<(&Project, &Screen)>,
    plan: &mut Plan,
) -> Result<Value> {
    let hash = fingerprint(files, stem)?;
    plan.original_hash = Some(hash.clone());
    plan.hash = Some(hash.clone());
    if !plan.check(&batch["expectHash"], &hash) {
        return Ok(Value::Null);
    }
    let mut request = json!({"batch":batch,"sourceStem":stem.rsplit('/').next()});
    if let Some((project, screen)) = project {
        let locales = &project.manifest()["languages"];
        if !array(locales).is_empty() {
            request["projectLanguages"] = locales.clone();
        }
        request["faceplateEvents"] =
            project.faceplate_events(screen, array(&batch["operations"]), &mut plan.guards)?;
    }
    for (key, suffix) in PACKAGE {
        if let Some(bytes) = files.get(&format!("{stem}{suffix}")) {
            request[key] = json!(decode(bytes)?);
        }
    }
    let result = edits::edit_screen(&request)?;
    plan.series_preview = result
        .get("seriesPreview")
        .filter(|v| !array(v).is_empty())
        .cloned();
    plan.diagnostics
        .extend(array(&result["diagnostics"]).iter().cloned());
    if !plan.success() {
        return Ok(Value::Null);
    }
    ensure!(
        result["diagnostics"].is_array() && result["source"].is_string(),
        "Invalid editor response."
    );
    if project.is_none() {
        if !array(&result["seriesTags"]).is_empty() {
            plan.diagnostics.push(json!({"code":"series_tags_require_project","severity":"error","message":"Duplicate tag-bound items with edit apply on an editable project so the destination tags can be checked."}));
        } else if array(&result["faceplateBindings"])
            .iter()
            .any(|v| v["bindingKind"] == "structureTag")
        {
            plan.diagnostics.push(json!({"code":"faceplate_structure_requires_project","severity":"error","message":"Bind faceplate structure tags with edit apply on an editable project so the interface and tag types can be checked."}));
        }
        if !plan.success() {
            return Ok(Value::Null);
        }
    }

    for (key, suffix) in PACKAGE {
        let path = format!("{stem}{suffix}");
        if let Some(value) = result[key].as_str() {
            files.insert(path.clone(), encode(files.get(&path), value));
        } else {
            ensure!(
                !files.contains_key(&path),
                "Editor dropped the {key} companion"
            );
        }
    }
    plan.hash = Some(fingerprint(files, stem)?);
    Ok(
        json!({"seriesTags":result["seriesTags"],"pastedTags":result["pastedTags"],
        "faceplateBindings":result["faceplateBindings"],"localizedLanguages":result["localizedLanguages"]}),
    )
}

pub fn screen_stem(name: &str) -> Result<&str> {
    name.split_at_checked(name.len().saturating_sub(SUFFIX.len()))
        .filter(|(stem, suffix)| !stem.is_empty() && suffix.eq_ignore_ascii_case(SUFFIX))
        .map(|(stem, _)| stem)
        .context("Choose a .screen.hmi.yml file")
}

/// One validated, immutable input package. A failed batch still reports the
/// fingerprint of precisely the bytes that were read before opening the batch.
pub struct Package {
    stem: String,
    files: Files,
    names: BTreeMap<String, String>,
}

impl Package {
    pub fn open(path: &Path) -> Result<Self> {
        let path = std::path::absolute(path)?;
        let name = path
            .file_name()
            .and_then(|v| v.to_str())
            .context("Missing file name")?;
        let stem = screen_stem(name)?.to_owned();
        let directory = path.parent().context("Missing screen directory")?;
        ensure!(
            directory.is_dir(),
            "Could not find a part of the path '{}'.",
            directory.display()
        );
        let mut entries = Vec::new();
        for entry in fs::read_dir(directory)? {
            let entry = entry?;
            if !entry.file_type()?.is_dir()
                && let Ok(member) = entry.path().into_os_string().into_string()
            {
                entries.push(member);
            }
        }
        let full_stem = directory.join(&stem);
        let matches = member_names(
            full_stem.to_str().context("Invalid screen path.")?,
            entries.iter().map(String::as_str),
            None,
        )?;
        let mut files = Files::new();
        let mut names = BTreeMap::new();
        for (_, suffix) in PACKAGE {
            let key = format!("{stem}{suffix}");
            let Some(original) = matches.get(&format!("{}{suffix}", full_stem.display())) else {
                ensure!(
                    suffix != SUFFIX,
                    "The screen package has no primary source."
                );
                continue;
            };
            let member = Path::new(original);
            let name = member
                .file_name()
                .and_then(|name| name.to_str())
                .context("Invalid screen file name.")?;
            ensure!(
                member.symlink_metadata()?.is_file(),
                "Expected a regular screen file"
            );
            let bytes = read(member)?;
            decode(&bytes)?;
            names.insert(key.clone(), name.to_owned());
            files.insert(key, bytes);
        }
        Ok(Self { stem, files, names })
    }

    pub fn fingerprint(&self) -> Result<String> {
        fingerprint(&self.files, &self.stem)
    }

    pub fn edit(&self, batch: &Value, output: Option<&Path>) -> Result<Plan> {
        let mut files = self.files.clone();
        let mut plan = Plan::default();
        edit(&mut files, &self.stem, batch, None, &mut plan)?;
        if plan.success() {
            if let Some(out) = output {
                self.write_copy(&files, out)?;
            }
            for (name, data) in files {
                if self.files.get(&name) != Some(&data) {
                    plan.changes
                        .insert(self.names.get(&name).cloned().unwrap_or(name), Some(data));
                }
            }
        }
        Ok(plan)
    }

    fn write_copy(&self, files: &Files, out: &Path) -> Result<()> {
        use std::io::Write;
        let out = std::path::absolute(out)?;
        match out.symlink_metadata() {
            Ok(_) => anyhow::bail!("Choose a new directory for the edited screen copy."),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        let parent = out
            .parent()
            .context("Choose an output directory below the drive root.")?;
        ensure!(
            parent.is_dir(),
            "The parent of the output directory must exist."
        );
        let temp = tempfile::Builder::new()
            .prefix(".deifinu-edit-")
            .tempdir_in(parent)?;
        let stage = temp.path().join("edited");
        fs::create_dir(&stage)?;
        for (role, data) in files {
            let name = self.names.get(role).unwrap_or(role);
            fs::File::create_new(stage.join(name))?.write_all(data)?;
        }
        move_new(&stage, &out)
    }
}

pub fn screen_files(path: &Path) -> Result<Value> {
    let Package { stem, files, .. } = Package::open(path)?;
    let mut out = json!({});
    for (key, suffix) in PACKAGE {
        if let Some(file) = files.get(&format!("{stem}{suffix}")) {
            out[key] = json!(decode(file)?);
        }
    }
    Ok(out)
}

pub fn screen_file(path: &Path, batch: &Value, output: Option<&Path>) -> Result<Plan> {
    Package::open(path)?.edit(batch, output)
}

pub(crate) fn project_view(
    project: &Project,
    previous_path: Option<&str>,
    source: &str,
    files: &Files,
) -> Result<Vec<u8>> {
    let paths = files
        .keys()
        .map(|path| {
            path.strip_prefix("source/")
                .context("Expected a retained project source path.")
        })
        .collect::<Result<Vec<_>>>()?;
    let workspace = crate::vci::Workspace::project_inventory(paths.into_iter(), |path| {
        files
            .get(&format!("source/{path}"))
            .cloned()
            .context("Missing staged screen source.")
    })?;
    let mut view = projection::project(source, workspace.edited_screen(source)?)?;
    let previous = previous_path
        .map(|path| project.json(path))
        .transpose()?
        .unwrap_or_default();

    // A uniquely pinned capture takes precedence. Retain the previous link
    // when the manifest alone cannot resolve a container unambiguously.
    let mut links = BTreeMap::new();
    for entry in array(&project.manifest()["contents"]["faceplates"]) {
        if let Some(token) = entry["containedType"].as_str()
            && entry["path"].is_string()
            && entry["contentHash"].is_string()
        {
            links.entry(token).and_modify(|v| *v = Value::Null).or_insert_with(|| {
                json!({"status":"resolved","path":entry["path"],"contentHash":entry["contentHash"]})
            });
        }
    }
    links.retain(|_, link| !link.is_null());
    let mut previous_nodes = vec![&previous["root"]];
    while let Some(node) = previous_nodes.pop() {
        if let Some(token) = node["faceplateType"].as_str()
            && node["faceplate"].is_object()
        {
            links
                .entry(token)
                .or_insert_with(|| node["faceplate"].clone());
        }
        previous_nodes.extend(array(&node["children"]).iter().rev());
    }
    let mut nodes = vec![&mut view["root"]];
    while let Some(node) = nodes.pop() {
        if let Some(token) = node["faceplateType"].as_str()
            && let Some(link) = links.get(token)
        {
            node["faceplate"] = link.clone();
        }
        if let Some(children) = node["children"].as_array_mut() {
            nodes.extend(children);
        }
    }

    let mut seen = BTreeSet::new();
    view["diagnostics"] = array(&view["diagnostics"])
        .iter()
        .chain(array(&previous["diagnostics"]))
        .filter_map(Value::as_str)
        .filter(|s| seen.insert(*s))
        .map(Value::from)
        .collect();
    let result = crate::wire::protocol_bytes(&view)?;
    ensure!(
        result.len() <= 16 * 1024 * 1024,
        "The edited screen exceeds the 16 MiB viewer projection limit."
    );
    Ok(result)
}

pub fn apply(project: &Project, batch: &Value) -> Result<Plan> {
    let mut plan = Plan::default();
    plan_batch(project, batch, false, &mut plan)?;
    plan.origin = Some(project.plan_origin());
    Ok(plan)
}

#[derive(Debug)]
pub struct PlanFailure {
    pub error: anyhow::Error,
    pub original_hash: Option<String>,
}

/// Keep the public CLI's reference checks within the managed editor contract.
pub fn apply_cli(project: &Project, batch: &Value) -> Result<Plan, PlanFailure> {
    let mut plan = Plan::default();
    match plan_batch(project, batch, true, &mut plan) {
        Ok(()) => {
            plan.origin = Some(project.plan_origin());
            Ok(plan)
        }
        // Once the package has been read, keep its original fingerprint even
        // when a later stage fails. Never reread files to reconstruct it.
        Err(error) => Err(PlanFailure {
            error,
            original_hash: plan.original_hash,
        }),
    }
}

fn plan_batch(project: &Project, batch: &Value, cli: bool, plan: &mut Plan) -> Result<()> {
    let operations = batch["operations"]
        .as_array()
        .context("Expected an operations array")?;
    if let Some(command) = operations.iter().find(|command| {
        matches!(
            text(&command["op"]),
            "createScreen" | "copyScreen" | "deleteScreen" | "renameScreen"
        )
    }) {
        if operations.len() != 1 {
            *plan = Plan::invalid("Create, copy, rename or delete one screen in its own batch.");
            return Ok(());
        }
        *plan = lifecycle(project, command, &batch["expectHash"])?;
        return Ok(());
    }
    let (content, screen_ops): (Vec<_>, Vec<_>) = operations.iter().partition(|op| {
        matches!(
            text(&op["op"]),
            "createTagTable"
                | "upsertInternalTags"
                | "renameInternalTag"
                | "deleteInternalTag"
                | "createGlobalScript"
                | "setGlobalScript"
                | "renameGlobalFunction"
                | "renameGlobalScript"
                | "deleteGlobalScript"
        )
    });
    let mut manifest = project.manifest().clone();
    let mut checks = json!({});
    let target = if !screen_ops.is_empty() || content.is_empty() {
        if text(&batch["screen"]).trim().is_empty() {
            *plan = Plan::invalid("Supply a screen name for the object edit batch.");
            return Ok(());
        }
        Some(project.screen(text(&batch["screen"]))?)
    } else {
        if !batch["expectHash"].is_null() {
            *plan = Plan::invalid("ExpectHash requires a screen batch.");
            return Ok(());
        }
        None
    };
    if let Some(screen) = target {
        plan.guard(project, ".editor/project.json")?;
        let source = &screen.source_path;
        let (stem, mut files) = project.package_files(screen, &Changes::new())?;
        let request =
            json!({"screen":screen.name,"operations":screen_ops,"expectHash":batch["expectHash"]});
        checks = edit(&mut files, &stem, &request, Some((project, screen)), plan)?;
        if !plan.success() {
            return Ok(());
        }
        if array(&manifest["languages"]).is_empty()
            && !array(&checks["localizedLanguages"]).is_empty()
        {
            manifest["languages"] = checks["localizedLanguages"].clone();
        }
        // The editor writes event changes before fonts. Fingerprints use the
        // fixed package order instead, even when both companions are new.
        for (_, suffix) in [PACKAGE[0], PACKAGE[1], PACKAGE[3], PACKAGE[2], PACKAGE[4]] {
            let name = format!("{stem}{suffix}");
            let path = project
                .sources()
                .iter()
                .find(|p| same_path(p, &name))
                .unwrap_or(&name);
            let Some(data) = files.get(&name) else {
                plan.guard(project, path)?;
                continue;
            };
            if !project.sources().contains(path) {
                ensure!(
                    !project
                        .files()
                        .keys()
                        .any(|p| same_path(p.trim_start_matches(".editor/baseline/"), path)),
                    "A companion named '{path}' already exists."
                );
                manifest["contents"]["sources"]
                    .as_array_mut()
                    .context("Missing sources")?
                    .push(json!(path));
            }
            plan.stage(project, path, Some(data.clone()))?;
        }
        if !plan.changes.is_empty() {
            if manifest != *project.manifest() {
                plan.stage(
                    project,
                    "bundle.json",
                    Some(crate::wire::protocol_bytes(&manifest)?),
                )?;
            } else {
                plan.guard(project, "bundle.json")?;
            }
            plan.write(
                &screen.view_path,
                Some(project_view(
                    project,
                    Some(&screen.view_path),
                    source,
                    &files,
                )?),
            );
        }
    }
    if !content.is_empty() {
        let event_path = target
            .map(|s| -> Result<String> {
                let path = format!("source/{}{EVENT_SUFFIX}", screen_stem(&s.source_path)?);
                Ok(project
                    .sources()
                    .iter()
                    .find(|p| same_path(p, &path))
                    .cloned()
                    .unwrap_or(path))
            })
            .transpose()?;
        checks["eventImports"] = edit_content(project, &content, &mut manifest, plan, event_path)?;
        if !plan.success() {
            plan.rollback();
            return Ok(());
        }
    }
    if manifest["contents"]["resources"] != project.manifest()["contents"]["resources"] {
        // A mixed batch updates the screen manifest in place or inserts a
        // resource manifest before the additional script/tag changes.
        let append = !plan.changes.contains_key("bundle.json");
        plan.stage(project, "bundle.json", Some(crate::wire::bytes(&manifest)?))?;
        if let Some(screen) = target
            && append
        {
            let before_content = plan
                .order
                .iter()
                .position(|path| *path == screen.view_path)
                .map_or(0, |i| i + 1);
            plan.order[before_content..].rotate_right(1);
        }
    }
    if let Some(screen) = target {
        let references = if cli {
            Project::check_cli_references
        } else {
            Project::check_references
        };
        plan.diagnostics
            .extend(references(project, screen, batch, &checks, &plan.changes)?);
        if !plan.success() {
            plan.rollback();
        } else if !content.is_empty() {
            // A script rename can also change the event module after the screen edit.
            let (stem, files) = project.package_files(screen, &plan.changes)?;
            plan.hash = Some(fingerprint(&files, &stem)?);
        }
    }
    Ok(())
}

#[test]
fn rejected_project_batches_cannot_stage_changes() -> Result<()> {
    let temp = tempfile::tempdir()?;
    let root = temp.path().canonicalize()?.join("Demo.deifinu");
    crate::editor::create(&root, None)?;
    let project = Project::open(&root)?;
    for (batch, message) in [
        (
            json!({"operations":[{"op":"setProjectName","name":"Changed"}]}),
            "Supply a screen name for the object edit batch.",
        ),
        (
            json!({"screen":"  ","operations":[]}),
            "Supply a screen name for the object edit batch.",
        ),
        (
            json!({"operations":[{"op":"moveItem"},{"op":"createScreen"}]}),
            "Create, copy, rename or delete one screen in its own batch.",
        ),
        (
            json!({"operations":[{"op":"createTagTable"}],"expectHash":"f".repeat(64)}),
            "ExpectHash requires a screen batch.",
        ),
    ] {
        let plan = apply_cli(&project, &batch).map_err(|failure| failure.error)?;
        assert_eq!(plan.diagnostics[0]["code"], "invalid_batch");
        assert_eq!(plan.diagnostics[0]["message"], message);
        assert!(plan.hash.is_none() && plan.changes.is_empty() && plan.order.is_empty());
    }
    Ok(())
}

#[test]
fn matches_shared_screen_package_fingerprints() {
    let vectors: Value = serde_json::from_str(include_str!(
        "../../tests/fixtures/screen-fingerprints.json"
    ))
    .unwrap();
    assert_eq!(array(&vectors).len(), 26);
    for row in array(&vectors) {
        let mut files = Files::new();
        for (role, suffix) in [
            ("source", ".screen.hmi.yml"),
            ("text", ".screen.TextLibrary.hmi.yml"),
            ("font", ".screen.FontLibrary.hmi.yml"),
            ("event", ".screen.VirtualEventModule.hmi.js"),
            ("trigger", ".screen.VirtualTriggerModule.hmi.js"),
        ] {
            if let Some(value) = row[role].as_str() {
                files.insert(format!("Panel{suffix}"), value.as_bytes().to_vec());
            }
        }
        assert_eq!(
            fingerprint(&files, "Panel").unwrap(),
            row["hash"],
            "{}",
            row["name"]
        );
    }
}
