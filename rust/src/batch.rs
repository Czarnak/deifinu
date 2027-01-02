//! Translate editor plans into one guarded project transaction. The engine
//! operates on text, while the host owns paths, byte encodings and publication.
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
    let input = fs::File::open(path)?;
    ensure!(input.metadata()?.is_file(), "Expected a regular file");
    let mut result = Vec::new();
    input.take(32 * 1024 * 1024 + 1).read_to_end(&mut result)?;
    ensure!(result.len() <= 32 * 1024 * 1024, "File exceeds 32 MiB");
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
    pub changes: Changes,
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
        if self.changes.len() == 1 && self.changes.contains_key("bundle.json") {
            return vec!["bundle.json"];
        }
        self.changes
            .keys()
            .filter(|p| p.starts_with("source/"))
            .map(String::as_str)
            .collect()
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
            self.changes.insert(path.to_owned(), data);
        } else {
            self.changes.remove(path);
        }
        Ok(())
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
            project.faceplate_events(screen, array(&batch["operations"]))?;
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
            plan.diagnostics.push(json!({"code":"series_tags_require_project","severity":"error","message":"Use edit apply on an editable project to check the destination tags."}));
        }
        if array(&result["faceplateBindings"])
            .iter()
            .any(|v| v["bindingKind"] == "structureTag")
        {
            plan.diagnostics.push(json!({"code":"faceplate_structure_requires_project","severity":"error","message":"Structured assignments require a captured interface and type verification."}));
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

struct Package {
    stem: String,
    files: Files,
    names: BTreeMap<String, String>,
}

fn package(path: &Path) -> Result<Package> {
    let path = std::path::absolute(path)?;
    let name = path
        .file_name()
        .and_then(|v| v.to_str())
        .context("Missing file name")?;
    let stem = screen_stem(name)?.to_owned();
    let mut entries = Vec::new();
    for entry in fs::read_dir(path.parent().context("Missing screen directory")?)? {
        let entry = entry?;
        if !entry.file_type()?.is_dir()
            && let Ok(name) = entry.file_name().into_string()
        {
            entries.push(name);
        }
    }
    let names = member_names(&stem, entries.iter().map(String::as_str), None)?;
    ensure!(
        names.contains_key(&format!("{stem}{SUFFIX}")),
        "Missing screen source."
    );
    let mut files = Files::new();
    for (role, original) in &names {
        let member = path.with_file_name(original);
        ensure!(
            member.symlink_metadata()?.is_file(),
            "Expected a regular screen file"
        );
        files.insert(role.clone(), read(&member)?);
    }
    Ok(Package { stem, files, names })
}

pub fn screen_files(path: &Path) -> Result<Value> {
    let Package { stem, files, .. } = package(path)?;
    let mut out = json!({});
    for (key, suffix) in PACKAGE {
        if let Some(file) = files.get(&format!("{stem}{suffix}")) {
            out[key] = json!(decode(file)?);
        }
    }
    Ok(out)
}

pub fn screen_file(path: &Path, batch: &Value, output: Option<&Path>) -> Result<Plan> {
    let Package {
        stem,
        mut files,
        names,
    } = package(path)?;
    let original = files.clone();
    let mut plan = Plan::default();
    edit(&mut files, &stem, batch, None, &mut plan)?;
    if plan.success() {
        if let Some(out) = output {
            let out = std::path::absolute(out)?;
            let temp = tempfile::tempdir_in(out.parent().context("Expected an output directory")?)?;
            let stage = temp.path().join("edited");
            fs::create_dir(&stage)?;
            for (name, data) in &files {
                fs::write(stage.join(names.get(name).unwrap_or(name)), data)?;
            }
            move_new(&stage, &out)?;
        }
        for (name, data) in files {
            if original.get(&name) != Some(&data) {
                plan.changes
                    .insert(names.get(&name).cloned().unwrap_or(name), Some(data));
            }
        }
    }
    Ok(plan)
}

pub(crate) fn project_view(
    project: &Project,
    previous_path: Option<&str>,
    source: &str,
    bytes: &[u8],
) -> Result<Vec<u8>> {
    let data = projection::parse(decode(bytes)?, &mut 2_000_000)?;
    let mut view = projection::project(source, &data)?;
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
        "Edited screen projection exceeds 16 MiB."
    );
    Ok(result)
}

fn lifecycle(project: &Project, command: &Value, expected: &Value) -> Result<Plan> {
    let mut manifest = project.manifest().clone();
    let mut metadata = project.json(".editor/project.json")?;
    let screens: Vec<_> = project
        .screens()
        .iter()
        .map(|s| json!({"name":s.name,"sourcePath":s.source_path,"viewPath":s.view_path}))
        .collect();
    let inventory = json!({
        "screens":screens, "sources":array(&manifest["contents"]["sources"]), "resources":array(&manifest["contents"]["resources"]),
        "drafts":array(&metadata["drafts"]), "occupied":project.files().keys().collect::<Vec<_>>(),
        "baseline": array(&metadata["baseline"]).iter().map(|b|&b["path"]).collect::<Vec<_>>()
    });
    let run = |request: &Value, plan: &mut Plan| -> Result<Option<Value>> {
        let result = edits::change_screen(request)?;
        if let Some(error) = result.get("error") {
            plan.diagnostics
                .push(json!({"severity":"error","code":error["code"],"message":error["message"]}));
            return Ok(None);
        }
        Ok(result.get("result").cloned())
    };
    let mut request = json!({"inventory":inventory,"command":command,"files":{}});
    let mut plan = Plan::default();
    let Some(prepared) = run(&request, &mut plan)? else {
        return Ok(plan);
    };
    if let Some(previous) = prepared["previous"]["sourcePath"].as_str() {
        let hash = project.fingerprint(project.screen(previous)?)?;
        plan.hash = Some(hash.clone());
        if !plan.check(expected, &hash) {
            return Ok(plan);
        }
    } else {
        ensure!(
            expected.is_null(),
            "Cannot specify expectHash for a new screen"
        );
    }
    for path in array(&prepared["packageFiles"])
        .iter()
        .map(|v| &v["path"])
        .chain(array(&prepared["references"]))
    {
        let path = text(path);
        request["files"][path] = json!(decode(&project.read(path)?)?);
    }
    request["prepared"] = prepared;
    let Some(result) = run(&request, &mut plan)? else {
        return Ok(plan);
    };
    plan.source_path = result["sourcePath"].as_str().map(str::to_owned);
    plan.diagnostics = array(&result["diagnostics"]).to_vec();
    if !plan.success() || array(&result["edits"]).is_empty() {
        return Ok(plan);
    }
    let mut files = Files::new();
    for change in array(&result["edits"]) {
        let key = text(&change["path"]);
        let copy = change["copyFrom"]
            .as_str()
            .map(|s| project.read(s))
            .transpose()?;
        let data = if let Some(value) = change["text"].as_str() {
            Some(encode(copy.as_ref(), value))
        } else {
            copy
        };
        if let Some(bytes) = &data {
            files.insert(key.to_owned(), bytes.clone());
        }
        plan.stage(project, key, data)?;
    }
    if let Some(source) = result["sourcePath"].as_str() {
        let main = format!("source/{source}");
        let bytes = files.get(&main).context("No draft source")?;
        plan.stage(
            project,
            text(&result["viewPath"]),
            Some(project_view(
                project,
                request["prepared"]["previous"]["viewPath"].as_str(),
                source,
                bytes,
            )?),
        )?;
        plan.hash = Some(fingerprint(
            &files,
            main.strip_suffix(SUFFIX).context("Invalid screen path.")?,
        )?);
    } else {
        plan.stage(
            project,
            text(&request["prepared"]["previous"]["viewPath"]),
            None,
        )?;
        plan.hash = None;
    }
    manifest["contents"]["screens"] = result["views"].clone();
    manifest["contents"]["sources"] = result["sources"].clone();
    metadata["version"] = json!(2);
    metadata["drafts"] = result["drafts"].clone();
    plan.stage(
        project,
        "bundle.json",
        Some(serde_json::to_vec_pretty(&manifest)?),
    )?;
    plan.stage(
        project,
        ".editor/project.json",
        Some(serde_json::to_vec_pretty(&metadata)?),
    )?;
    Ok(plan)
}

pub fn apply(project: &Project, batch: &Value) -> Result<Plan> {
    let operations = batch["operations"]
        .as_array()
        .context("Expected an operations array")?;
    if let [command] = &operations[..]
        && command["op"] == "setProjectName"
    {
        ensure!(
            batch["screen"].is_null() && batch["expectHash"].is_null(),
            "Edit the project name separately from screen changes."
        );
        let name = text(&command["name"]).trim();
        ensure!(
            !name.is_empty() && !name.chars().any(char::is_control),
            "Enter a project name on one line."
        );
        let mut plan = Plan::default();
        if project.name() != name {
            let mut manifest = project.manifest().clone();
            manifest["name"] = json!(name);
            let mut bytes = serde_json::to_vec_pretty(&manifest)?;
            bytes.push(b'\n');
            plan.stage(project, "bundle.json", Some(bytes))?;
        }
        return Ok(plan);
    }
    if let [command] = &operations[..]
        && matches!(
            text(&command["op"]),
            "createScreen" | "copyScreen" | "deleteScreen" | "renameScreen"
        )
    {
        return lifecycle(project, command, &batch["expectHash"]);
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
    let mut plan = Plan::default();
    let mut checks = json!({});
    let target = if !screen_ops.is_empty() || content.is_empty() {
        Some(project.screen(text(&batch["screen"]))?)
    } else {
        None
    };
    if let Some(screen) = target {
        let source = &screen.source_path;
        let (stem, mut files) = project.package_files(screen, &Changes::new())?;
        let request =
            json!({"screen":screen.name,"operations":screen_ops,"expectHash":batch["expectHash"]});
        checks = edit(
            &mut files,
            &stem,
            &request,
            Some((project, screen)),
            &mut plan,
        )?;
        if !plan.success() {
            return Ok(plan);
        }
        if array(&manifest["languages"]).is_empty()
            && !array(&checks["localizedLanguages"]).is_empty()
        {
            manifest["languages"] = checks["localizedLanguages"].clone();
        }
        for (name, data) in &files {
            let path = project
                .sources()
                .iter()
                .find(|p| same_path(p, name))
                .unwrap_or(name);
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
            plan.stage(
                project,
                &screen.view_path,
                Some(project_view(
                    project,
                    Some(&screen.view_path),
                    source,
                    &files[&format!("{stem}{SUFFIX}")],
                )?),
            )?;
        }
    } else {
        ensure!(
            batch["expectHash"].is_null(),
            "expectHash requires a screen batch"
        );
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
        checks["eventImports"] =
            edit_content(project, &content, &mut manifest, &mut plan, event_path)?;
        if !plan.success() {
            return Ok(plan);
        }
    }
    if manifest != *project.manifest() {
        plan.stage(
            project,
            "bundle.json",
            Some(serde_json::to_vec_pretty(&manifest)?),
        )?;
    }
    if let Some(screen) = target {
        plan.diagnostics
            .extend(project.check_references(screen, batch, &checks, &plan.changes)?);
        if !plan.success() {
            plan.changes.clear();
            plan.hash = Some(project.fingerprint(screen)?);
        } else if !content.is_empty() {
            // A script rename can also change the event module after the screen edit.
            let (stem, files) = project.package_files(screen, &plan.changes)?;
            plan.hash = Some(fingerprint(&files, &stem)?);
        }
    }
    Ok(plan)
}

fn edit_content(
    project: &Project,
    ops: &[&Value],
    manifest: &mut Value,
    plan: &mut Plan,
    event_path: Option<String>,
) -> Result<Value> {
    let mut req =
        json!({"files":{},"baseline":[],"tagBaseline":{},"operations":ops,"eventPath":event_path});
    let mut budget = 64 * 1024 * 1024usize;
    for path in project.files().keys().chain(
        plan.changes
            .keys()
            .filter(|p| !project.files().contains_key(*p)),
    ) {
        let base = path.strip_prefix(".editor/baseline/");
        let key = base.unwrap_or(path);
        let lower = key.to_lowercase();
        let tags = lower.contains("/hmi tags/") && lower.ends_with(".hmi.yml");
        if base.is_some() {
            req["baseline"].as_array_mut().unwrap().push(json!(key));
            if !tags {
                continue;
            }
        } else if !(tags
            || lower.ends_with(".hmi.js")
            || lower.ends_with(".xml")
            || lower.ends_with("/definition.json")
            || lower.contains("/scripts/") && lower.ends_with(".hmi.yml"))
        {
            continue;
        }
        let data = match plan.changes.get(path) {
            Some(Some(v)) => v.clone(),
            Some(None) => continue,
            None => project.read(path)?,
        };
        budget = budget
            .checked_sub(data.len())
            .context("Project content exceeds 64 MiB")?;
        req[if base.is_some() {
            "tagBaseline"
        } else {
            "files"
        }][key] = json!(decode(&data)?);
    }
    let result = edits::edit_content(&req)?;
    plan.diagnostics
        .extend_from_slice(array(&result["diagnostics"]));
    if !plan.success() {
        plan.changes.clear();
        return Ok(Value::Null);
    }
    for (path, value) in result["changes"]
        .as_object()
        .context("Missing content edits")?
    {
        let exists = project.sources().contains(path);
        ensure!(
            exists || !project.files().keys().any(|p| p.eq_ignore_ascii_case(path)),
            "An unlisted project file occupies '{path}'."
        );
        let old = if exists {
            Some(project.read(path)?)
        } else {
            None
        };
        let lower = path.to_ascii_lowercase();
        ensure!(
            path.starts_with("source/")
                && (lower.ends_with(".hmi.yml") || lower.ends_with(".hmi.js")),
            "Invalid script or tag path"
        );
        ensure!(
            !value.is_null()
                || !project
                    .files()
                    .contains_key(&format!(".editor/baseline/{path}")),
            "Cannot remove a captured source"
        );
        let event = lower.ends_with(".screen.virtualeventmodule.hmi.js");
        if !event && (!exists || value.is_null()) {
            let contents = &mut manifest["contents"];
            if contents["resources"].is_null() {
                contents["resources"] = json!([]);
            }
            let resources = contents["resources"]
                .as_array_mut()
                .context("Invalid resources")?;
            if value.is_null() {
                resources.retain(|p| p != path);
            } else {
                resources.push(json!(path));
            }
        }
        plan.stage(
            project,
            path,
            value.as_str().map(|s| encode(old.as_ref(), s)),
        )?;
    }
    Ok(result["eventImports"].clone())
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
