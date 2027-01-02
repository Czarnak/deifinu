use super::*;
mod archive;
mod guard;
mod intake;
mod view;
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Write;

#[derive(Debug, Deserialize, Serialize, PartialEq)]
pub(super) struct Baseline {
    pub path: String,
    pub hash: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Draft {
    source_path: String,
    view_path: String,
}

#[derive(Debug, Deserialize)]
pub(super) struct State {
    version: u8,
    pub baseline: Vec<Baseline>,
    drafts: Option<Vec<Draft>>,
}

#[derive(Debug, Clone)]
pub struct Screen {
    pub name: String,
    pub source_path: String,
    pub view_path: String,
    pub draft: bool,
}

#[derive(Debug)]
pub(super) struct Bundle {
    pub manifest: Value,
    pub screens: Vec<Screen>,
    pub sources: BTreeSet<String>,
    pub references: BTreeSet<String>,
    pub graphic_assets: BTreeSet<String>,
}

fn read_json(
    root: &Path,
    path: &str,
    pending: &Changes,
    saved: Option<&Snapshot>,
) -> Result<Value> {
    let source = resolve(root, path)?;
    let original;
    let bytes = match pending.get(path) {
        Some(Some(data)) => data,
        Some(None) => bail!("The edited project still refers to '{path}'."),
        None => {
            original =
                binary(&source, MAX_JSON).with_context(|| format!("Cannot read '{path}'."))?;
            if let Some(base) = saved {
                ensure!(
                    base.files
                        .get(path)
                        .is_some_and(|v| v.version == hash(&original)),
                    changed(path)
                );
            }
            &original
        }
    };
    decode_json(bytes, path)
}

fn decode_json(bytes: &[u8], path: &str) -> Result<Value> {
    ensure!(
        bytes.len() <= MAX_JSON,
        "Project JSON exceeds the 16 MiB limit."
    );
    serde_json::from_slice(bytes.strip_prefix(b"\xef\xbb\xbf").unwrap_or(bytes))
        .with_context(|| format!("Invalid JSON in '{path}'."))
}

fn reference(node: &Value) -> Result<&str> {
    let path = node.as_str().context("Expected a bundle file path.")?;
    paths::validate(path)?;
    ensure!(
        !path
            .split('/')
            .next()
            .unwrap()
            .eq_ignore_ascii_case(".editor"),
        "Bundle files cannot refer to editor metadata."
    );
    Ok(path)
}

pub(super) fn list<'a>(node: &'a Value, key: &str) -> Result<Vec<&'a str>> {
    let values = node[key]
        .as_array()
        .with_context(|| format!("Expected a list in '{key}'."))?;
    let mut keys = BTreeSet::new();
    values
        .iter()
        .map(|value| {
            let path = reference(value)?;
            ensure!(
                keys.insert(crate::ordinal_path_key(path)),
                "Duplicate path in '{key}'."
            );
            Ok(path)
        })
        .collect()
}

impl Bundle {
    fn load(root: &Path, pending: &Changes) -> Result<Self> {
        Self::load_with(|path| read_json(root, path, pending, None))
    }

    fn load_with(mut read: impl FnMut(&str) -> Result<Value>) -> Result<Self> {
        let manifest = read(MANIFEST)?;
        let contents = &manifest["contents"];
        ensure!(
            matches!(
                manifest["schemaVersion"].as_str(),
                Some("0.2" | "0.3" | "0.4" | "0.5" | "0.6")
            ) && manifest["source"]["tiaVersion"] == "V21.1"
                && manifest["name"]
                    .as_str()
                    .is_some_and(|s| !s.trim().is_empty()),
            "The editor requires a V21.1 bundle with retained source files."
        );
        let mut sources = BTreeSet::new();
        let mut references = BTreeSet::from([MANIFEST.to_owned()]);
        for path in list(contents, "sources")? {
            ensure!(path.starts_with("source/"), "Invalid source path '{path}'.");
            sources.insert(path.to_owned());
        }
        let mut screens = Vec::new();
        let mut seen = BTreeSet::new();
        for path in list(contents, "screens")? {
            let view = read(path)?;
            view::validate(&view, path)?;
            let source = view["sourcePath"]
                .as_str()
                .context("Missing screen source path.")?;
            let name = view["name"].as_str().context("Missing screen name.")?;
            ensure!(
                !name.is_empty()
                    && view["root"].is_object()
                    && view["diagnostics"].is_array()
                    && source.to_ascii_lowercase().ends_with(SCREEN_SUFFIX)
                    && sources.contains(&format!("source/{source}"))
                    && seen.insert(crate::ordinal_path_key(source)),
                "A screen must identify a distinct retained source."
            );
            screens.push(Screen {
                name: name.to_owned(),
                source_path: source.into(),
                view_path: path.into(),
                draft: false,
            });
            references.insert(path.to_owned());
        }
        if contents.get("resources").is_some() {
            for path in list(contents, "resources")? {
                if path.starts_with("source/") {
                    sources.insert(path.to_owned());
                }
                references.insert(path.to_owned());
            }
        }
        references.extend(sources.iter().cloned());
        references.extend(list(contents, "scenarios")?.into_iter().map(str::to_owned));
        let faceplates = contents["faceplates"]
            .as_array()
            .context("Invalid faceplate list.")?;
        for entry in faceplates {
            references.insert(reference(&entry["path"])?.to_owned());
            if entry.get("files").is_some() {
                references.extend(list(entry, "files")?.into_iter().map(str::to_owned));
            }
        }
        if manifest["schemaVersion"] == "0.6" {
            validate_links(faceplates, &mut read)?;
        }
        let mut graphic_assets = BTreeSet::new();
        for key in ["inventory", "graphics", "lists"] {
            if let Some(value) = contents.get(key) {
                let path = reference(value)?;
                references.insert(path.to_owned());
                if key == "graphics" {
                    let index = read(path)?;
                    for graphic in index["graphics"]
                        .as_array()
                        .context("Invalid graphics index.")?
                    {
                        graphic_assets.insert(reference(&graphic["file"])?.to_owned());
                    }
                }
            }
        }
        // Only files referenced exclusively as image assets may be absent
        // when resolving a typed graphic for an edit diagnostic.
        graphic_assets.retain(|asset| !references.contains(asset));
        references.extend(graphic_assets.iter().cloned());
        Ok(Self {
            manifest,
            screens,
            sources,
            references,
            graphic_assets,
        })
    }

    pub fn entries(&self, root: &Path) -> Result<BTreeSet<String>> {
        let mut files = self.references.clone();
        let mut dirs = Vec::new();
        for top in [
            "source",
            "screens",
            "reports",
            "scenarios",
            "faceplates",
            "graphics",
            "lists",
        ] {
            if resolve(root, top)?.is_dir() {
                dirs.push(top.to_owned());
            }
        }
        while let Some(dir) = dirs.pop() {
            for item in fs::read_dir(resolve(root, &dir)?)? {
                let item = item?;
                let name = item
                    .file_name()
                    .into_string()
                    .map_err(|_| anyhow::anyhow!("Non-Unicode file name."))?;
                let path = format!("{dir}/{name}");
                if resolve(root, &path)?.is_dir() {
                    dirs.push(path);
                } else {
                    files.insert(path);
                }
            }
        }
        let mut seen = BTreeSet::new();
        ensure!(
            files
                .iter()
                .all(|p| seen.insert(crate::ordinal_path_key(p))),
            "Project file paths differ only in case."
        );
        Ok(files)
    }
}

pub(super) fn read(
    root: &Path,
    pending: &Changes,
    saved: Option<&Snapshot>,
) -> Result<(Bundle, State)> {
    // A draft must not silently adopt new manifest or view bytes from another editor.
    read_with(|path| read_json(root, path, pending, saved))
}

/// Pin the actual bytes that inform the edit. The later file inventory must
/// never attach a newer file's stamp to an older parsed document.
pub(super) fn read_snapshot(
    root: &Path,
    versions: &mut BTreeMap<String, Version>,
) -> Result<(Bundle, State)> {
    read_with(|path| {
        let bytes = binary(&resolve(root, path)?, MAX_JSON)
            .with_context(|| format!("Cannot read '{path}'."))?;
        let version = Version {
            version: hash(&bytes),
            size: bytes.len() as u64,
        };
        if let Some(previous) = versions.insert(path.to_owned(), version.clone()) {
            ensure!(previous == version, changed(path));
        }
        decode_json(&bytes, path)
    })
}

/// Apply the same structural checks to a rollback copy as to a live project.
/// Positional arrays are not valid substitutes for named JSON records.
pub(super) fn metadata(value: Value) -> Result<(State, BTreeSet<String>)> {
    ensure!(
        value.is_object()
            && ["baseline", "drafts"].iter().all(|key| value[*key]
                .as_array()
                .is_none_or(|rows| rows.iter().all(Value::is_object))),
        "Invalid project metadata record."
    );
    let state: State = serde_json::from_value(value)?;
    ensure!(
        match state.version {
            1 => state.drafts.as_ref().is_none_or(Vec::is_empty),
            2 => state.drafts.is_some(),
            _ => false,
        },
        "Unsupported editable project metadata."
    );
    let mut originals = BTreeSet::new();
    for original in &state.baseline {
        paths::validate(&original.path)?;
        ensure!(
            original.path.starts_with("source/") && paths::is_hash(&original.hash),
            "Invalid baseline metadata."
        );
        ensure!(
            originals.insert(crate::ordinal_path_key(&original.path)),
            "The editable project lists a baseline path more than once."
        );
    }
    Ok((state, originals))
}

fn read_with(mut read: impl FnMut(&str) -> Result<Value>) -> Result<(Bundle, State)> {
    let (state, originals) = metadata(read(METADATA)?)?;
    let mut bundle = Bundle::load_with(read)?;
    for draft in state.drafts.iter().flatten() {
        let screen = bundle
            .screens
            .iter_mut()
            .find(|s| s.source_path == draft.source_path && s.view_path == draft.view_path)
            .context("Draft metadata does not match the retained screens.")?;
        ensure!(
            !screen.draft
                && !originals.contains(&crate::ordinal_path_key(&format!(
                    "source/{}",
                    draft.source_path
                ))),
            "Invalid or duplicate draft screen."
        );
        screen.draft = true;
    }
    Ok((bundle, state))
}

fn copy(from: &Path, to: &Path) -> Result<()> {
    fs::create_dir_all(to.parent().context("Missing parent folder.")?)?;
    ensure!(!to.try_exists()?, "Duplicate file in project.");
    fs::copy(from, to)?;
    Ok(())
}

/// Publish only after every reference, baseline and source can be read.
pub fn create(path: &Path, from: Option<&Path>) -> Result<()> {
    create_project(path, from, None, false).map(drop)
}

/// CLI creation plans workspace corrections while the original baseline is
/// still private. The result is built before publishing the directory.
pub fn create_report(path: &Path, from: Option<&Path>) -> Result<Value> {
    create_project(path, from, None, from.is_some())
}

/// Copy the bytes the user inspected. Do not reopen an archive or enumerate
/// the original directory, which may have changed since the viewer opened it.
pub fn create_from_document(
    path: &Path,
    doc: &crate::bundle::Document,
    source_root: Option<&Path>,
) -> Result<()> {
    create_project(path, source_root, Some(doc), false).map(drop)
}

fn stage_snapshot(stage: &Path, doc: &crate::bundle::Document) -> Result<()> {
    let mut names = BTreeSet::new();
    for name in doc.files.keys() {
        paths::validate(name)?;
        ensure!(
            names.insert(crate::ordinal_path_key(name)),
            "Duplicate bundle entry '{name}'."
        );
        ensure!(
            !name
                .split('/')
                .next()
                .unwrap()
                .eq_ignore_ascii_case(".editor"),
            "Open an existing editable project directly."
        );
    }
    let bytes = |path: &str| {
        doc.files
            .get(path)
            .with_context(|| format!("Missing bundle file '{path}'."))
    };
    let bundle = Bundle::load_with(|path| decode_json(bytes(path)?, path))?;
    // Only the validated manifest and transitive references become files.
    // Unlisted archive entries and unrelated folder contents stay out.
    stage_files(stage, doc, bundle.references)
}

fn stage_files(stage: &Path, doc: &crate::bundle::Document, paths: BTreeSet<String>) -> Result<()> {
    fs::create_dir(stage)?;
    for path in paths {
        let data = doc
            .files
            .get(&path)
            .with_context(|| format!("Missing bundle file '{path}'."))?;
        ensure!(
            data.len() <= MAX_FILE,
            "Bundle file '{path}' exceeds 32 MiB."
        );
        let target = resolve(stage, &path)?;
        fs::create_dir_all(target.parent().context("Missing parent folder.")?)?;
        fs::File::create_new(target)?.write_all(data)?;
    }
    Ok(())
}

fn destination(path: &Path) -> Result<PathBuf> {
    let destination = absolute(path)?;
    ensure!(
        destination
            .extension()
            .is_some_and(|s| s.eq_ignore_ascii_case("deifinu"))
            && !destination.try_exists()?,
        "Choose a new project directory ending in .deifinu."
    );
    Ok(destination)
}

fn create_project(
    path: &Path,
    from: Option<&Path>,
    snapshot: Option<&crate::bundle::Document>,
    adjust_workspace: bool,
) -> Result<Value> {
    let destination = destination(path)?;
    let name = destination
        .file_stem()
        .and_then(|n| n.to_str())
        .context("Choose a project name.")?;
    let input = from.map(absolute).transpose()?;
    if let Some(source) = &input {
        // A Windows picker may use a drive path while the original is a
        // canonical verbatim path. Compare resolved ancestors before creating
        // even missing parents of the destination.
        let ancestor = destination
            .ancestors()
            .skip(1)
            .find(|p| p.exists())
            .context("Choose an existing parent directory.")?
            .canonicalize()?;
        ensure!(
            source.is_dir() && !ancestor.starts_with(source.canonicalize()?),
            "Choose an existing export folder and a destination outside it."
        );
        if snapshot.is_some() {
            ensure!(
                !resolve(source, ".editor")?.try_exists()?,
                "Open the existing editable project directly."
            );
        }
    }
    let parent = destination
        .parent()
        .context("Choose a project directory below the drive root.")?;
    fs::create_dir_all(parent)?;
    let workspace = tempfile::Builder::new()
        .prefix(".deifinu-project-")
        .tempdir_in(parent)?;
    let stage = workspace.path().join("project.deifinu");
    let empty = Changes::new();
    let input_guard = input
        .as_deref()
        .filter(|_| snapshot.is_none())
        .map(guard::Input::capture)
        .transpose()?;
    if let Some(doc) = snapshot {
        stage_snapshot(&stage, doc)?;
    } else {
        match input {
            None => {
                let manifest = json!({"schemaVersion":"0.2","name":name,"createdAt":crate::timestamps::now(),
                "source":{"tiaVersion":"V21.1","project":null,"hmiDevice":null,"deviceType":null},
                "languages":[],"registry":null,"contents":{"screens":[],"sources":[],"faceplates":[],"scenarios":[]}});
                fs::create_dir(&stage)?;
                fs::write(
                    stage.join(MANIFEST),
                    crate::wire::protocol_bytes(&manifest)?,
                )?;
            }
            Some(source) if resolve(&source, MANIFEST)?.is_file() => {
                for entry in Bundle::load(&source, &empty)?.entries(&source)? {
                    copy(&resolve(&source, &entry)?, &resolve(&stage, &entry)?)?;
                }
            }
            Some(source) => {
                crate::vci::Workspace::read(&source)?
                    .build(&[], &[])?
                    .publish(&stage, false)?;
            }
        }
    }
    write_baseline(&stage, Bundle::load(&stage, &empty)?)?;
    let project = Project::capture(&stage)?;
    let guard = guard::Guard::capture(&project, input_guard)?;
    if snapshot.is_some() {
        crate::bundle::Document::from_project(&project)?;
    }
    let mut report = json!({
        "path":destination.to_str().context("Non-Unicode project path.")?,
        "name":project.name(),
        "screens":project.screens().len()
    });
    let changes = if adjust_workspace {
        let (changes, adjustments) = intake::apply(&project)?;
        if !adjustments.is_empty() {
            report["workspaceAdjustments"] = Value::Array(adjustments);
        }
        changes
    } else {
        empty
    };
    crate::vci::move_directory_checked(&stage, &destination, || guard.verify(&changes))?;
    Ok(report)
}

fn write_baseline(stage: &Path, mut bundle: Bundle) -> Result<()> {
    // The managed metadata stores retained sources in manifest order, then
    // any additional retained resources. Shared references occur only once.
    let mut baseline = Vec::new();
    let contents = &bundle.manifest["contents"];
    let ordered = ["sources", "resources"]
        .into_iter()
        .filter_map(|key| contents[key].as_array())
        .flatten()
        .filter_map(Value::as_str)
        .filter_map(|path| bundle.sources.take(path));
    for path in ordered {
        let target = resolve(stage, &format!("{BASELINE}{path}"))?;
        copy(&resolve(stage, &path)?, &target)?;
        let hash = paths::version(&target)?
            .context("Missing baseline file.")?
            .version
            .to_lowercase();
        baseline.push(Baseline { path, hash });
    }
    fs::create_dir_all(stage.join(".editor"))?;
    fs::write(
        stage.join(METADATA),
        crate::wire::bytes(&json!({"version":1,"baseline":baseline}))?,
    )?;
    Ok(())
}
