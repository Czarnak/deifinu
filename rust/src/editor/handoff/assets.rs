//! Offline package planning. Global module pairs move together. A merge
//! contains only explicitly changed internal tags, never an entire PLC table.
use super::normalized as key;
use super::*;

const TAGS: &str = "HMI tags/";
const SCRIPTS: &str = "Scripts/";
const YAML: &str = ".hmi.yml";
const JS: &str = ".hmi.js";
const BINDINGS: [&str; 4] = ["Connection", "Address", "SymbolicAddress", "PlcTag"];
const GROUPS: [&str; 3] = ["SimpleTags", "StructureTags", "ArrayTags"];

fn canonical(path: &str) -> String {
    path.strip_suffix(".tagtable.hmi.yml")
        .map_or_else(|| path.to_owned(), |stem| format!("{stem}{YAML}"))
}

fn name_of(path: &str) -> Result<String> {
    let name = path
        .rsplit('/')
        .next()
        .unwrap_or("")
        .strip_suffix(YAML)
        .context("Expected an exact .hmi.yml filename")?;
    ensure!(
        !name.is_empty() && name.trim() == name && !name.chars().any(char::is_control),
        "Invalid asset name in {path}"
    );
    Ok(name.into())
}

fn document(path: &str, bytes: &[u8], events: &mut usize) -> Result<(Value, bool)> {
    ensure!(bytes.len() <= MAX_FILE, "{path} exceeds 32 MiB");
    let source = std::str::from_utf8(bytes)?.trim_start_matches('\u{feff}');
    let mut version = None;
    let mut direct = false;
    for line in source
        .lines()
        .map(str::trim)
        .take_while(|line| line.is_empty() || line.starts_with('#'))
    {
        if let Some(value) = line.strip_prefix("#Version:") {
            ensure!(
                version.replace(value.trim()).is_none(),
                "Duplicate version header in {path}"
            );
        }
        direct |= line == "#DirectExport";
    }
    ensure!(
        version == Some("2.0"),
        "Missing SIMATIC SD 2.0 header in {path}"
    );
    // Preserve decimal strings, IEC literals, empty bindings and booleans
    // exactly. Numeric projection can otherwise hide a change to an HMI tag.
    let doc = crate::projection::parse_with(source, events, |_, word, _| Value::String(word))?;
    Ok((doc, direct))
}

pub(super) struct Tag {
    pub name: String,
    pub group: String,
    pub fields: Value,
}

impl Tag {
    pub fn internal(&self) -> bool {
        self.group == "SimpleTags"
            && self.fields["ObjectType"] == "HmiSimpleTag"
            && BINDINGS
                .iter()
                .all(|field| self.fields.get(field).is_none_or(|v| v == ""))
    }

    pub fn same(&self, other: &Self) -> bool {
        let equal = |a: &Self, b: &Self| {
            a.fields
                .as_object()
                .unwrap()
                .iter()
                .all(|(k, v)| BINDINGS.contains(&k.as_str()) || b.fields.get(k) == Some(v))
        };
        self.name == other.name
            && self.group == other.group
            && (self.fields == other.fields
                || self.internal() && other.internal() && equal(self, other) && equal(other, self))
    }

    fn valid_change(&self, before: Option<&Self>) -> bool {
        if !self.internal()
            || self.name.trim() != self.name
            || self.name.chars().any(char::is_control)
            || self.fields.get("StartValue").is_some() && self.fields.get("InitialValue").is_some()
            || self
                .fields
                .as_object()
                .unwrap()
                .iter()
                .any(|(k, v)| k.trim().is_empty() || !v.is_string())
        {
            return false;
        }
        before.is_none_or(|old| {
            old.name == self.name
                && old.internal()
                && old
                    .fields
                    .as_object()
                    .unwrap()
                    .iter()
                    .all(|(field, value)| {
                        let current = self.fields.get(field).or_else(|| match field.as_str() {
                            "InitialValue" => self.fields.get("StartValue"),
                            "StartValue" => self.fields.get("InitialValue"),
                            _ => None,
                        });
                        value == ""
                            || current
                                .and_then(Value::as_str)
                                .is_some_and(|s| !s.is_empty())
                    })
        })
    }
}

pub(super) struct Table {
    pub name: String,
    pub rows: BTreeMap<String, Tag>,
    direct: bool,
    pub metadata: Value,
}

pub(super) fn table(path: &str, bytes: &[u8]) -> Result<Table> {
    let (doc, direct) = document(path, bytes, &mut 2_000_000)?;
    read_table(path, doc, direct)
}

fn read_table(path: &str, mut doc: Value, direct: bool) -> Result<Table> {
    let name = name_of(&canonical(path))?;
    let mut data = if let Some(wrapper) = doc.get("TagTables") {
        ensure!(
            doc.as_object().is_some_and(|m| m.len() == 1)
                && wrapper.as_object().is_some_and(|m| m.len() == 1)
                && matches!(
                    wrapper[&name]["ObjectType"].as_str(),
                    Some("TagTable" | "HmiTagTable")
                ),
            "Expected one tag table named {name} in {path}"
        );
        doc["TagTables"][&name].take()
    } else {
        ensure!(
            GROUPS.iter().any(|group| doc.get(group).is_some()),
            "Missing tag table in {path}"
        );
        doc
    };
    ensure!(
        BINDINGS.iter().all(|k| data.get(k).is_none()),
        "Cannot merge a bound tag table in {path}"
    );
    let mut rows = BTreeMap::new();
    let mapping = data
        .as_object_mut()
        .context("Expected a tag table mapping")?;
    for group in GROUPS {
        let Some(node) = mapping.remove(group) else {
            continue;
        };
        let Value::Object(members) = node else {
            bail!("Invalid {group} in {path}");
        };
        for (name, fields) in members {
            ensure!(
                !name.trim().is_empty() && fields.is_object(),
                "Invalid {group} row in {path}"
            );
            let k = key(&name);
            let row = Tag {
                name,
                group: group.into(),
                fields,
            };
            ensure!(
                rows.insert(k, row).is_none(),
                "Ambiguous tag name in {path}"
            );
        }
    }
    Ok(Table {
        name,
        rows,
        direct,
        metadata: data,
    })
}

type Files = BTreeMap<String, Vec<u8>>;

fn folder(path: &str, device: &str) -> Result<Option<&'static str>> {
    for name in [TAGS, SCRIPTS] {
        let prefix = if device == "." {
            name.into()
        } else {
            format!("{device}/{name}")
        };
        if key(path).starts_with(&key(&prefix)) {
            ensure!(
                path.starts_with(&prefix),
                "Device or folder spelling does not match {path}"
            );
            if path.to_ascii_lowercase().ends_with(YAML) || path.to_ascii_lowercase().ends_with(JS)
            {
                paths::validate(path)?;
                ensure!(
                    path.ends_with(YAML) || name == SCRIPTS && path.ends_with(JS),
                    "Unexpected asset suffix in {path}"
                );
                return Ok(Some(name));
            }
        }
    }
    Ok(None)
}

fn module_path(path: &str) -> String {
    format!("{}{JS}", path.strip_suffix(YAML).unwrap())
}

fn script_name(path: &str, doc: &Value) -> Result<String> {
    let name = name_of(path)?;
    let modules = &doc["ScriptModules"];
    let item = &modules[&name];
    ensure!(
        doc.as_object().is_some_and(|o| o.len() == 1)
            && modules.as_object().is_some_and(|o| o.len() == 1)
            && item["ObjectType"] == "HmiScriptModule"
            && item["ScriptFile"] == format!("{name}{JS}"),
        "Expected an exact SIMATIC SD global module declaration in {path}"
    );
    Ok(name)
}

// Validate the complete selected inventory before deciding whether a changed
// name is unique. An unparseable table cannot establish absence of a tag.
struct Inventory {
    files: Files,
    scripts: BTreeMap<String, String>,
    tables: BTreeMap<String, Table>,
    locations: BTreeMap<(&'static str, String), String>,
    tags: BTreeMap<String, Option<Arc<str>>>,
}

impl Inventory {
    fn read(files: Files, device: &str) -> Result<Self> {
        let mut scripts = BTreeMap::new();
        let mut tables = BTreeMap::new();
        let mut locations = BTreeMap::new();
        let mut tags = BTreeMap::<String, Option<Arc<str>>>::new();
        let mut events = 2_000_000;
        for (path, bytes) in &files {
            if let Some(stem) = path.strip_suffix(JS) {
                ensure!(
                    files.contains_key(&format!("{stem}{YAML}")),
                    "Missing script metadata for {path}"
                );
                continue;
            }
            let folder = folder(path, device)?.context("Unexpected asset folder")?;
            let (doc, direct) = document(path, bytes, &mut events)?;
            let name = if folder == SCRIPTS {
                let name = script_name(path, &doc)?;
                let source = files
                    .get(&module_path(path))
                    .with_context(|| format!("Missing JavaScript companion for {path}"))?;
                std::str::from_utf8(source)
                    .with_context(|| format!("Invalid UTF-8 companion for {path}"))?;
                scripts.insert(path.clone(), name.clone());
                name
            } else {
                let table = read_table(path, doc, direct)?;
                let owner: Arc<str> = Arc::from(path.as_str());
                for tag in table.rows.keys() {
                    // Duplicate names on the device cannot be approved. Share
                    // the owner string across large internal tables.
                    tags.entry(tag.clone())
                        .and_modify(|slot| *slot = None)
                        .or_insert_with(|| Some(Arc::clone(&owner)));
                }
                let name = table.name.clone();
                tables.insert(path.clone(), table);
                name
            };
            ensure!(
                locations
                    .insert((folder, key(&name)), path.clone())
                    .is_none(),
                "More than one {folder} package is named {name}"
            );
        }
        Ok(Self {
            files,
            scripts,
            tables,
            locations,
            tags,
        })
    }

    fn location(&self, folder: &'static str, name: &str) -> Option<&str> {
        self.locations.get(&(folder, key(name))).map(String::as_str)
    }

    fn exact_tag(&self, tag: &str, path: &str) -> bool {
        self.tags
            .get(tag)
            .is_none_or(|owner| owner.as_deref() == Some(path))
    }

    fn script_pair(&self, path: &str) -> Files {
        [path.to_owned(), module_path(path)]
            .into_iter()
            .map(|p| {
                let data = self.files[&p].clone();
                (p, data)
            })
            .collect()
    }
}

fn captured(project: &Project, device: &str) -> Result<(Inventory, Inventory)> {
    let mut before = Files::new();
    let mut current = Files::new();
    let mut remaining = 128 * 1024 * 1024usize;
    let mut read = |path: &str| -> Result<Vec<u8>> {
        ensure!(
            project
                .files()
                .get(path)
                .is_some_and(|f| f.size <= remaining as u64),
            "Retained assets exceed 128 MiB"
        );
        let bytes = project.read(path)?;
        remaining -= bytes.len();
        Ok(bytes)
    };
    let mut originals = BTreeSet::new();
    for entry in &project.view.state.baseline {
        originals.insert(entry.path.as_str());
        let Some(path) = entry.path.strip_prefix("source/") else {
            continue;
        };
        if folder(path, device)?.is_none() {
            continue;
        }
        ensure!(
            project.sources().contains(&entry.path),
            "Delete or rename the captured asset {path} in TIA."
        );
        let bytes = read(&format!("{BASELINE}{}", entry.path))?;
        ensure!(
            entry.hash.eq_ignore_ascii_case(&hash(&bytes)),
            "The captured baseline for {path} is missing or changed"
        );
        ensure!(
            before.insert(path.into(), bytes).is_none(),
            "Duplicate baseline file {path}"
        );
    }
    for source in project.sources() {
        let Some(path) = source.strip_prefix("source/") else {
            continue;
        };
        let destination = if folder(path, device)?.is_some() {
            path.to_owned()
        } else if device != "."
            && !originals.contains(source.as_str())
            && folder(path, ".")?.is_some()
        {
            format!("{device}/{path}")
        } else {
            continue;
        };
        if folder(&destination, device)? == Some(SCRIPTS) {
            let other = if let Some(stem) = source.strip_suffix(JS) {
                format!("{stem}{YAML}")
            } else {
                module_path(source)
            };
            ensure!(
                project.sources().contains(&other)
                    && originals.contains(source.as_str()) == originals.contains(other.as_str()),
                "Incomplete retained script package {source}"
            );
        }
        ensure!(
            current.len() < 8192 && current.insert(destination, read(source)?).is_none(),
            "Duplicate or excessive retained assets at {source}"
        );
    }
    Ok((
        Inventory::read(before, device)?,
        Inventory::read(current, device)?,
    ))
}

fn scripts(
    packages: &mut Vec<Package>,
    original: &Inventory,
    local: &Inventory,
    fresh: &Inventory,
) -> Result<()> {
    for (path, name) in &local.scripts {
        let module = module_path(path);
        let old = original.scripts.get(path);
        if old.is_some()
            && local.files[path] == original.files[path]
            && local.files[&module] == original.files[&module]
        {
            continue;
        }
        let existing = fresh.location(SCRIPTS, name);
        let (action, backup) = match old {
            None => {
                ensure!(
                    existing.is_none(),
                    "A target script named {name} already exists. Capture it before editing."
                );
                ("create", Files::new())
            }
            Some(_) => {
                ensure!(
                    existing == Some(path.as_str()),
                    "The captured script {name} is missing or moved on the target"
                );
                ensure!(
                    fresh.files[path] == original.files[path]
                        && fresh.files[&module] == original.files[&module],
                    "The target script {name} changed after capture"
                );
                ("replace", fresh.script_pair(path))
            }
        };
        let source = std::str::from_utf8(&local.files[&module])?.trim_start_matches('\u{feff}');
        crate::edits::parse_module(source)
            .with_context(|| format!("Invalid JavaScript in {module}"))?;
        packages.push(Package {
            kind: "script",
            name: name.clone(),
            action,
            approved: local.script_pair(path),
            backup,
        });
    }
    Ok(())
}

fn payload(path: &str, source: &Table, rows: serde_json::Map<String, Value>) -> Result<Vec<u8>> {
    let content = json!({"TagTables":{(&source.name):{"ObjectType":"TagTable","SimpleTags":rows}}});
    let direct = if source.direct { "#DirectExport\n" } else { "" };
    let text = format!(
        "#Version: 2.0\n{direct}{}",
        crate::edits::handoff_yaml(&content)
    );
    let bytes = text.into_bytes();
    let (check, _) = document(path, &bytes, &mut 2_000_000)?;
    ensure!(
        check == content,
        "Tag values did not survive the SIMATIC SD round trip in {path}"
    );
    Ok(bytes)
}

fn tables(
    packages: &mut Vec<Package>,
    original: &Inventory,
    local: &Inventory,
    fresh: &Inventory,
) -> Result<()> {
    for (path, source) in &local.tables {
        let before = original.tables.get(path);
        if let Some(before) = before {
            ensure!(
                source.metadata == before.metadata,
                "Unsupported table metadata change in {path}"
            );
            ensure!(
                before.rows.keys().all(|k| source.rows.contains_key(k)),
                "Tag deletions and renames must be done in TIA for {path}"
            );
        } else {
            ensure!(
                source
                    .metadata
                    .as_object()
                    .unwrap()
                    .keys()
                    .all(|k| k == "ObjectType"),
                "Unsupported new tag table metadata in {path}"
            );
        }
        let mut changed = serde_json::Map::new();
        let existing = fresh.location(TAGS, &source.name);
        let target_path = if existing == Some(path) {
            path.clone()
        } else {
            canonical(path)
        };
        let target = fresh.tables.get(&target_path);
        for (k, row) in &source.rows {
            let old = before.and_then(|table| table.rows.get(k));
            if old.is_some_and(|b| row.same(b)) {
                continue;
            }
            ensure!(
                row.valid_change(old),
                "Unsupported tag edit for {}. Only scalar internal tags can be merged, without clearing existing values.",
                row.name
            );
            ensure!(
                local.exact_tag(k, path) && fresh.exact_tag(k, &target_path),
                "Another table already uses the tag name {}",
                row.name
            );
            let latest = target.and_then(|t| t.rows.get(k));
            ensure!(
                match (old, latest) {
                    (None, None) => true,
                    (Some(a), Some(b)) => a.same(b),
                    _ => false,
                },
                "The target tag {} changed after capture",
                row.name
            );
            changed.insert(row.name.clone(), row.fields.clone());
        }
        if changed.is_empty() {
            continue;
        }
        let (action, backup) = if before.is_none() {
            ensure!(
                existing.is_none(),
                "A target tag table named {} already exists. Capture it before editing.",
                source.name
            );
            ("create", Files::new())
        } else {
            ensure!(
                existing == Some(&target_path) && target.is_some(),
                "The captured tag table {} is missing or moved on the target",
                source.name
            );
            (
                "merge",
                Files::from([(target_path.clone(), fresh.files[&target_path].clone())]),
            )
        };
        let bytes = payload(&target_path, source, changed)?;
        packages.push(Package {
            kind: "tags",
            name: source.name.clone(),
            action,
            approved: Files::from([(target_path, bytes)]),
            backup,
        });
    }
    Ok(())
}

pub(super) fn collect(
    project: &Project,
    workspace: &Workspace,
    device: &str,
) -> Result<Vec<Package>> {
    if device != "." {
        paths::validate(device)?;
    }
    let (original, local) = captured(project, device)?;
    let mut target = Files::new();
    for (path, _, _) in workspace.readiness_issues() {
        ensure!(
            folder(path, device)?.is_none(),
            "Fix target export diagnostic for {path}"
        );
    }
    for (path, bytes, _) in workspace.readiness_streams() {
        if folder(path, device)?.is_some() {
            target.insert(path.into(), bytes.to_vec());
        }
    }
    let fresh = Inventory::read(target, device)?;
    let mut packages = Vec::new();
    tables(&mut packages, &original, &local, &fresh)?;
    scripts(&mut packages, &original, &local, &fresh)?;
    Ok(packages)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    const DEVICE: &str = "Plant/Display";
    const TABLE: &str = "Plant/Display/HMI tags/Test.hmi.yml";
    const META: &str = "Plant/Display/Scripts/Probe.hmi.yml";
    const MODULE: &str = "Plant/Display/Scripts/Probe.hmi.js";
    const BEFORE: &str = "#Version: 2.0\n#DirectExport\nTagTables:\n  Test:\n    ObjectType: TagTable\n    SimpleTags:\n      Keep:\n        ObjectType: HmiSimpleTag\n        DataType: DInt\n        InitialValue: 17\n      Omit:\n        ObjectType: HmiSimpleTag\n        DataType: Bool\n        InitialValue: True\n";
    const DECLARATION: &str = "#Version: 2.0\n#DirectExport\nScriptModules:\n  Probe:\n    ObjectType: HmiScriptModule\n    ScriptFile: Probe.hmi.js\n";
    const ORIGINAL: &str = "export function read() { return 17; }\n";

    fn write(root: &Path, path: &str, data: &str) -> Result<()> {
        let path = root.join(path);
        fs::create_dir_all(path.parent().unwrap())?;
        fs::write(path, data)?;
        Ok(())
    }

    fn fixture(captured: bool) -> Result<(tempfile::TempDir, Project, Workspace)> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        let export = root.join("export");
        write(
            &export,
            "Plant/Display/Screens/Main.screen.hmi.yml",
            "#Version: 2.0\nScreens:\n  Main:\n    ObjectType: HmiScreen\n    Width: 640\n    Height: 360\n",
        )?;
        if captured {
            write(&export, TABLE, BEFORE)?;
            write(&export, META, DECLARATION)?;
            write(&export, MODULE, ORIGINAL)?;
        }
        let path = root.join("Plant.deifinu");
        create(&path, Some(&export))?;
        Ok((dir, Project::open(&path)?, Workspace::read(&export)?))
    }

    fn edit(project: &Project, path: &str, text: &str) -> Result<Project> {
        project.stage(Changes::from([(
            format!("source/{path}"),
            Some(text.as_bytes().to_vec()),
        )]))
    }

    #[test]
    fn merged_payload_contains_only_changed_rows_and_backs_up_the_actual_target() -> Result<()> {
        let (_dir, project, ws) = fixture(true)?;
        assert!(collect(&project, &ws, DEVICE)?.is_empty());
        let local = edit(&project, TABLE, &BEFORE.replace("17", "23"))?;
        let fresh = BEFORE.replace("True", "False");
        write(ws.readiness_root(), TABLE, &fresh)?;
        let target = Workspace::read(ws.readiness_root())?;
        let packages = collect(&local, &target, DEVICE)?;
        assert_eq!(packages.len(), 1);
        let package = &packages[0];
        assert_eq!((package.kind, package.action), ("tags", "merge"));
        assert_eq!(package.backup[TABLE], fresh.as_bytes());
        let parsed = table(TABLE, &package.approved[TABLE])?;
        assert!(parsed.direct);
        assert_eq!(parsed.rows.len(), 1);
        assert_eq!(parsed.rows["keep"].fields["InitialValue"], "23");
        write(ws.readiness_root(), TABLE, &fresh.replace("17", "20"))?;
        assert!(collect(&local, &Workspace::read(ws.readiness_root())?, DEVICE).is_err());
        Ok(())
    }

    #[test]
    fn row_validation_blocks_rename_clear_external_binding_nested_values_and_ambiguous_names()
    -> Result<()> {
        let (_dir, project, ws) = fixture(true)?;
        for edited in [
            BEFORE.replace("Keep:", "Renamed:"),
            BEFORE.replace("Keep:", "keep:"),
            BEFORE.replace("InitialValue: 17", ""),
            BEFORE.replace("InitialValue: 17", "InitialValue: ''"),
            BEFORE.replace(
                "InitialValue: 17",
                "InitialValue: 23\n        Connection: PLC",
            ),
            BEFORE.replace(
                "InitialValue: 17",
                "InitialValue: 23\n        StartValue: 23",
            ),
            BEFORE.replace(
                "InitialValue: 17",
                "InitialValue: 23\n        Comment: {en: test}",
            ),
            BEFORE.replace("Omit:", "KEEP:"),
            BEFORE.replace("SimpleTags:", "ArrayTags:"),
        ] {
            let local = edit(&project, TABLE, &edited)?;
            assert!(collect(&local, &ws, DEVICE).is_err(), "{edited}");
        }
        let empty_binding =
            BEFORE.replace("InitialValue: 17", "InitialValue: 17\n        Address: ''");
        assert!(collect(&edit(&project, TABLE, &empty_binding)?, &ws, DEVICE)?.is_empty());
        let alias = BEFORE.replace("InitialValue: 17", "StartValue: 23");
        assert_eq!(
            collect(&edit(&project, TABLE, &alias)?, &ws, DEVICE)?.len(),
            1
        );
        let other = BEFORE.replace("Test:", "Other:");
        write(
            ws.readiness_root(),
            "Plant/Display/HMI tags/Other.hmi.yml",
            &other,
        )?;
        assert!(
            collect(
                &edit(&project, TABLE, &alias)?,
                &Workspace::read(ws.readiness_root())?,
                DEVICE
            )
            .is_err()
        );
        Ok(())
    }

    #[test]
    fn scripts_require_both_exact_files_and_a_matching_fresh_capture() -> Result<()> {
        let (_dir, project, ws) = fixture(true)?;
        let changed = ORIGINAL.replace("17", "23");
        let local = edit(&project, MODULE, &changed)?;
        let packages = collect(&local, &ws, DEVICE)?;
        assert_eq!(packages.len(), 1);
        let item = &packages[0];
        assert_eq!((item.kind, item.action), ("script", "replace"));
        assert_eq!(item.approved.len(), 2);
        assert_eq!(item.approved[META], DECLARATION.as_bytes());
        assert_eq!(item.approved[MODULE], changed.as_bytes());
        assert_eq!(item.backup[MODULE], ORIGINAL.as_bytes());
        assert!(collect(&edit(&project, MODULE, "export function (")?, &ws, DEVICE).is_err());
        assert!(
            collect(
                &edit(
                    &project,
                    META,
                    &DECLARATION.replace("Probe.hmi.js", "Other.hmi.js")
                )?,
                &ws,
                DEVICE
            )
            .is_err()
        );
        write(ws.readiness_root(), MODULE, &format!("{ORIGINAL}// drift"))?;
        assert!(collect(&local, &Workspace::read(ws.readiness_root())?, DEVICE).is_err());
        fs::remove_file(ws.readiness_root().join(MODULE))?;
        assert!(collect(&local, &Workspace::read(ws.readiness_root())?, DEVICE).is_err());
        Ok(())
    }

    #[test]
    fn new_unassigned_assets_are_scoped_to_the_chosen_device_and_never_overwrite() -> Result<()> {
        let (_dir, project, ws) = fixture(false)?;
        let mut manifest = project.manifest().clone();
        let mut changes = Changes::new();
        let mut files = vec![];
        for (path, text) in [
            ("HMI tags/Test.tagtable.hmi.yml", BEFORE),
            ("Scripts/Probe.hmi.yml", DECLARATION),
            ("Scripts/Probe.hmi.js", ORIGINAL),
        ] {
            let source = format!("source/{path}");
            files.push(source.clone());
            changes.insert(source, Some(text.as_bytes().to_vec()));
        }
        manifest["contents"]["resources"] = json!(files);
        changes.insert(MANIFEST.into(), Some(serde_json::to_vec(&manifest)?));
        let local = project.stage(changes)?;
        let packages = collect(&local, &ws, DEVICE)?;
        assert_eq!(packages.len(), 2);
        assert!(
            packages
                .iter()
                .all(|p| p.action == "create" && p.backup.is_empty())
        );
        assert_eq!(table(TABLE, &packages[0].approved[TABLE])?.rows.len(), 2);
        assert!(
            packages[1].approved.contains_key(META) && packages[1].approved.contains_key(MODULE)
        );
        write(ws.readiness_root(), META, DECLARATION)?;
        write(ws.readiness_root(), MODULE, ORIGINAL)?;
        assert!(collect(&local, &Workspace::read(ws.readiness_root())?, DEVICE).is_err());
        Ok(())
    }
    #[test]
    fn asset_only_review_checks_baselines_and_returns_separate_approval_rows() -> Result<()> {
        let (_dir, project, ws) = fixture(true)?;
        let saved = project.save(Changes::from([
            (
                format!("source/{TABLE}"),
                Some(BEFORE.replace("17", "23").into_bytes()),
            ),
            (
                format!("source/{MODULE}"),
                Some(ORIGINAL.replace("17", "23").into_bytes()),
            ),
        ]))?;
        let handoff = Handoff::review(&saved, &ws, DEVICE)?;
        let rows = handoff.plan()["items"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["action"], "merge");
        assert_eq!(rows[1]["action"], "replace");
        assert_eq!(handoff.review_text(0, TABLE, true).as_deref(), Some(BEFORE));
        assert_eq!(
            handoff.review_text(1, MODULE, true).as_deref(),
            Some(ORIGINAL)
        );
        let baseline = saved.root().join(format!("{BASELINE}source/{MODULE}"));
        fs::write(baseline, "export function read() {}")?;
        assert!(collect(&saved, &ws, DEVICE).is_err());
        Ok(())
    }
}
