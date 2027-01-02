//! Offline, advisory comparison of a saved editor project with one already
//! captured VCI device. This deliberately has no approval or publication path.
use super::*;
use crate::{bundle::array, vci::Workspace};
use unicode_normalization::UnicodeNormalization;

const SUFFIXES: [&str; 5] = [
    SCREEN_SUFFIX,
    ".screen.TextLibrary.hmi.yml",
    ".screen.FontLibrary.hmi.yml",
    ".screen.VirtualEventModule.hmi.js",
    ".screen.VirtualTriggerModule.hmi.js",
];

fn key(name: &str) -> String {
    name.nfc().collect::<String>().to_lowercase()
}

pub(super) fn package_paths(path: &str) -> [String; 5] {
    // All callers select files by the ASCII suffix, including malformed
    // case variants which must appear in the report instead of disappearing.
    let stem = &path[..path.len() - SCREEN_SUFFIX.len()];
    SUFFIXES.map(|suffix| format!("{stem}{suffix}"))
}

fn issue(code: &str, message: &str, source: &str) -> Value {
    json!({"code":code,"message":message,"sourcePath":source})
}

fn exact_device(path: &str, device: &str) -> bool {
    let relative = if device == "." {
        Some(path)
    } else {
        path.strip_prefix(device).and_then(|s| s.strip_prefix('/'))
    };
    relative.is_some_and(|s| s.starts_with("Screens/"))
        && path
            .split('/')
            .filter(|p| p.eq_ignore_ascii_case("Screens"))
            .count()
            == 1
}

fn valid_name(name: &str, path: &str) -> bool {
    !name.trim().is_empty()
        && !name.ends_with(' ')
        && !name
            .chars()
            .any(|c| c.is_control() || r#"|/\.,;:"'<>~#$*?"#.contains(c))
        && paths::validate(path).is_ok()
        && path
            .rsplit('/')
            .next()
            .is_some_and(|file| file.strip_suffix(SCREEN_SUFFIX) == Some(name))
}

struct Stream<'a> {
    path: &'a str,
    bytes: &'a [u8],
    document: &'a Value,
}

struct Index<'a> {
    files: BTreeMap<String, Stream<'a>>,
    issues: BTreeMap<String, Vec<Value>>,
}

impl<'a> Index<'a> {
    fn new(snapshot: &'a Workspace) -> Self {
        let mut files = BTreeMap::new();
        let mut issues = BTreeMap::<String, Vec<Value>>::new();
        for (path, bytes, document) in snapshot.readiness_streams() {
            let identity = key(path);
            if files
                .insert(
                    identity.clone(),
                    Stream {
                        path,
                        bytes,
                        document,
                    },
                )
                .is_some()
            {
                issues.entry(identity).or_default().push(issue(
                    "duplicate_path",
                    "Two workspace paths have the same normalized spelling.",
                    path,
                ));
            }
        }
        for (path, code, message) in snapshot.readiness_issues() {
            issues
                .entry(key(path))
                .or_default()
                .push(issue(code, message, path));
        }
        Self { files, issues }
    }

    fn inspect(&self, path: &str, device: &str) -> Package {
        let names = package_paths(path);
        let mut diagnostics = Vec::new();
        let streams = names.each_ref().map(|name| {
            let identity = key(name);
            if let Some(issues) = self.issues.get(&identity) {
                diagnostics.extend(issues.iter().cloned());
            }
            let file = self.files.get(&identity)?;
            if file.path != name {
                diagnostics.push(issue(
                    "package_path_mismatch",
                    "The filename does not exactly match the screen package.",
                    file.path,
                ));
            }
            Some(file)
        });
        let (name, root) = streams[0]
            .and_then(|s| s.document["Screens"].as_object())
            .filter(|m| m.len() == 1)
            .and_then(|m| m.iter().next())
            .map_or(("", &Value::Null), |(n, r)| (n.as_str(), r));
        if !exact_device(path, device)
            || !valid_name(name, path)
            || root["ObjectType"] != "HmiScreen"
        {
            diagnostics.push(issue(
                "invalid_screen_package",
                "Expected a named HmiScreen with the exact device, folder and filename.",
                path,
            ));
        }
        if let Some(modules) = root.get("ScriptModules") {
            if let Some(modules) = modules.as_object() {
                for (module, entry) in modules {
                    let stream = match module.as_str() {
                        "VirtualEventModule" => streams[3],
                        "VirtualTriggerModule" => streams[4],
                        _ => None,
                    };
                    if stream
                        .is_none_or(|s| entry["ScriptFile"].as_str() != s.path.rsplit('/').next())
                    {
                        diagnostics.push(issue("invalid_script_companion","The screen declares a script file that does not match its packaged module.",path));
                    }
                }
            } else {
                diagnostics.push(issue(
                    "invalid_script_modules",
                    "The screen's ScriptModules must be a mapping.",
                    path,
                ));
            }
        }
        let (grid, nested) = content_flags(root);
        Package {
            name: name.to_owned(),
            path: path.into(),
            streams: streams.map(|s| s.map(|s| hash(s.bytes))),
            grid,
            nested,
            diagnostics,
        }
    }
}

fn content_flags(root: &Value) -> (bool, bool) {
    let mut grid = false;
    let mut nested = false;
    let mut stack = vec![(root, false)];
    while let Some((v, in_group)) = stack.pop() {
        let group = v["ObjectType"] == "HmiGroup";
        grid |= v["ObjectType"] == "HmiGridContainer";
        nested |= group && in_group;
        if let Some(fields) = v.as_object() {
            stack.extend(fields.values().map(|value| (value, in_group || group)));
        }
        stack.extend(array(v).iter().map(|value| (value, in_group)));
    }
    (grid, nested)
}

struct Package {
    name: String,
    path: String,
    streams: [Option<String>; 5],
    grid: bool,
    nested: bool,
    diagnostics: Vec<Value>,
}

impl Package {
    fn changed(&self, before: Option<&Self>) -> Vec<String> {
        package_paths(&self.path)
            .into_iter()
            .enumerate()
            .filter_map(|(i, name)| {
                (self.streams[i].as_ref() != before.and_then(|b| b.streams[i].as_ref()))
                    .then_some(name)
            })
            .collect()
    }
}

struct Target {
    names: BTreeMap<String, Vec<Package>>,
    diagnostics: Vec<Value>,
}

impl Target {
    fn new(snapshot: &Workspace, device: &str) -> Self {
        let mut names = BTreeMap::<String, Vec<Package>>::new();
        let mut diagnostics = Vec::new();
        let target = key(device);
        let index = Index::new(snapshot);
        for stream in index.files.values() {
            let path = stream.path;
            if !path.to_ascii_lowercase().ends_with(SCREEN_SUFFIX)
                || inventory::device(path, "Screens").is_none_or(|d| key(d) != target)
            {
                continue;
            }
            let package = index.inspect(path, device);
            if !package.diagnostics.is_empty() {
                diagnostics.push(issue(
                    "invalid_target_snapshot",
                    "The selected export contains an invalid or ambiguous screen package.",
                    path,
                ));
                diagnostics.extend(package.diagnostics.iter().cloned());
            }
            names.entry(key(&package.name)).or_default().push(package);
        }
        for (path, code, message) in snapshot.readiness_issues() {
            if code == "orphan-companion"
                && inventory::device(path, "Screens").is_some_and(|d| key(d) == target)
            {
                diagnostics.push(issue("invalid_target_snapshot", message, path));
            }
        }
        Self { names, diagnostics }
    }
}

struct Candidate<'a> {
    screen: &'a Screen,
    edited: Package,
    baseline: Option<Package>,
    target_path: String,
    diagnostics: Vec<Value>,
}

impl Candidate<'_> {
    fn compare(mut self, target: &Target, duplicate: bool) -> Value {
        let path = &self.screen.source_path;
        let matches = target
            .names
            .get(&key(&self.screen.name))
            .map_or(&[][..], Vec::as_slice);
        let current = match matches {
            [entry] => Some(entry),
            _ => None,
        };
        let baseline = self.baseline.as_ref();
        let changed = self.edited.changed(baseline);
        let drift = match (current, baseline) {
            (Some(now), Some(captured)) if now.path == self.target_path => {
                now.changed(Some(captured))
            }
            _ => vec![],
        };
        let mut diagnostic =
            |code: &str, message: &str| self.diagnostics.push(issue(code, message, path));
        if !self.edited.diagnostics.is_empty() || self.edited.name != self.screen.name {
            diagnostic(
                "invalid_candidate_package",
                "The retained screen package or saved viewer name is invalid.",
            );
        }
        if duplicate {
            diagnostic(
                "candidate_name_ambiguous",
                "More than one selected project screen uses this name.",
            );
        }
        if baseline.is_some_and(|b| {
            b.name != self.edited.name || b.path != self.edited.path || !b.diagnostics.is_empty()
        }) {
            diagnostic(
                "screen_identity_changed",
                "The baseline must be valid and match the original screen identity.",
            );
        }
        if matches.len() > 1 {
            diagnostic(
                "target_name_ambiguous",
                "Multiple screens in the export have this name.",
            );
        } else if let Some(now) = current {
            if now.name != self.screen.name || now.path != self.target_path {
                diagnostic(
                    "target_screen_collision",
                    "The exported screen uses a different path or spelling.",
                );
            } else if baseline.is_none() {
                diagnostic(
                    "target_missing_baseline",
                    "A new screen cannot replace an existing target without a captured baseline.",
                );
            } else if !drift.is_empty() {
                diagnostic(
                    "target_screen_changed",
                    "The target screen or a companion changed since capture.",
                );
            }
        } else if !self.screen.draft {
            diagnostic(
                "target_screen_missing",
                "The original screen is missing from this device export.",
            );
        }
        if self.edited.nested {
            diagnostic(
                "screen_nested_groups",
                "TIA drops nested groups and their contents during import.",
            );
        }
        if self.edited.grid || baseline.is_some_and(|b| b.grid) || current.is_some_and(|s| s.grid) {
            diagnostic(
                "screen_content_not_exported",
                "VCI omits responsive grid layout information for this screen.",
            );
        }
        self.diagnostics.extend(self.edited.diagnostics);
        if let Some(before) = self.baseline {
            self.diagnostics.extend(before.diagnostics);
        }
        let status = if !target.diagnostics.is_empty() || !self.diagnostics.is_empty() {
            "blocked"
        } else if self.screen.draft {
            "new"
        } else if changed.is_empty() {
            "unchanged"
        } else {
            self.diagnostics.push(issue(
                "screen_replace_required",
                "An existing screen was edited. Replacing it requires a separate review.",
                path,
            ));
            "review"
        };
        json!({"sourcePath":path,"targetPath":self.target_path,"name":self.screen.name,"draft":self.screen.draft,
            "status":status,"changedFiles":changed,"changedTargetFiles":drift,"diagnostics":self.diagnostics})
    }
}

impl Project {
    /// Compare complete package identities and all five byte streams,
    /// retaining absence as a distinct state. This report is advisory only.
    pub fn readiness(&self, workspace: &Workspace, device_path: &str) -> Result<Value> {
        ensure!(
            self.pending().is_empty(),
            "Save or discard project edits before comparing with an export."
        );
        let _lock = journal::review_lock(self.root())?;
        recovery::verify(self.root(), None)?;
        self.verify_saved()?;
        let root = self.root().canonicalize()?;
        let export = workspace.readiness_root();
        ensure!(
            !export.starts_with(&root) && !root.starts_with(export),
            "Use a separate VCI export outside the editable project."
        );
        let devices = workspace.readiness_devices();
        let device = device_path.replace('\\', "/");
        ensure!(
            device == "." || paths::validate(&device).is_ok(),
            "Choose a valid exported device path."
        );
        ensure!(
            devices.contains(&device),
            "The VCI workspace does not contain that exact device path."
        );
        let mut target = Target::new(workspace, &device);
        let matching = self.screens().iter().filter_map(|screen| {
            let owner = inventory::device(&screen.source_path, "Screens")?;
            (key(owner) == key(&device) || (screen.draft && owner == "."))
                .then_some((screen, owner))
        });
        let recorded = self
            .saved
            .state
            .baseline
            .iter()
            .map(|b| (b.path.as_str(), b.hash.as_str()))
            .collect::<BTreeMap<_, _>>();
        let edited = Workspace::readiness_snapshot(
            self.files()
                .keys()
                .filter_map(|p| p.strip_prefix("source/")),
            |p| self.read(&format!("source/{p}")),
        )?;
        let original = Workspace::readiness_snapshot(
            recorded.keys().filter_map(|p| p.strip_prefix("source/")),
            |p| self.read(&format!("{BASELINE}source/{p}")),
        )?;
        let original = Index::new(&original);
        let edited = Index::new(&edited);
        let mut rows = Vec::new();
        let mut counts = BTreeMap::new();
        for (screen, owner) in matching {
            let path = &screen.source_path;
            let root_draft = screen.draft && owner == "." && device != ".";
            let target_path = if root_draft {
                format!("{device}/{path}")
            } else {
                path.clone()
            };
            let mut diagnostics = Vec::new();
            let current = edited.inspect(path, if root_draft { "." } else { &device });
            let captured = original.inspect(path, owner);
            for (i, file) in package_paths(path).into_iter().enumerate() {
                let source = format!("source/{file}");
                if self.sources().contains(&source) != current.streams[i].is_some() {
                    diagnostics.push(issue(
                        "package_manifest_mismatch",
                        "The retained files and project manifest disagree.",
                        &file,
                    ));
                }
                let base = recorded.get(source.as_str());
                let intact = match (base, captured.streams[i].as_deref()) {
                    (None, None) => {
                        !resolve(self.root(), &format!("{BASELINE}{source}"))?.try_exists()?
                    }
                    (Some(expected), Some(actual)) => {
                        !screen.draft && expected.eq_ignore_ascii_case(actual)
                    }
                    _ => false,
                };
                if !intact {
                    diagnostics.push(issue(
                        "baseline_changed",
                        "The baseline file or its recorded provenance changed.",
                        &file,
                    ));
                }
            }
            if !screen.draft && captured.streams[0].is_none() {
                diagnostics.push(issue(
                    "missing_baseline",
                    "A captured original is required for an existing screen.",
                    path,
                ));
            }
            *counts.entry(key(&screen.name)).or_insert(0usize) += 1;
            rows.push(Candidate {
                screen,
                edited: current,
                baseline: (!screen.draft).then_some(captured),
                target_path,
                diagnostics,
            });
        }
        if rows.is_empty() {
            target.diagnostics.push(issue(
                "no_screens_to_import",
                "The project has no screens for this device.",
                &device,
            ));
        }
        rows.sort_by(|a, b| a.screen.source_path.cmp(&b.screen.source_path));
        let screens = rows
            .into_iter()
            .map(|row| {
                let duplicate = counts[&key(&row.screen.name)] > 1;
                row.compare(&target, duplicate)
            })
            .collect::<Vec<_>>();
        Ok(
            json!({"advisoryOnly":true,"devicePath":device,"devices":devices,
            "projectRevision":self.revision(),"diagnostics":target.diagnostics,"screens":screens}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    const MAIN: &str = "Plant/Display/Screens/Main.screen.hmi.yml";
    const DEVICE: &str = "Plant/Display";

    fn source(name: &str) -> String {
        format!(
            "#Version: 2.0\nScreens:\n  {name}:\n    ObjectType: HmiScreen\n    Width: 640\n    Height: 360\n"
        )
    }

    fn put(root: &Path, path: &str, data: &str) -> Result<()> {
        let file = root.join(path);
        fs::create_dir_all(file.parent().unwrap())?;
        fs::write(file, data)?;
        Ok(())
    }

    fn setup() -> Result<(tempfile::TempDir, Project, PathBuf)> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        let target = root.join("export");
        put(&target, MAIN, &source("Main"))?;
        let files = package_paths(MAIN);
        put(&target, &files[1], "#Version: 2.0\nTextLibraries: {}")?;
        put(&target, &files[2], "#Version: 2.0\nFontDescLibraries: {}")?;
        put(&target, &files[3], "export function Main_Loaded() {}\r\n")?;
        put(
            &target,
            "Other/Screens/Main.screen.hmi.yml",
            &source("Main"),
        )?;
        let project = root.join("Demo.deifinu");
        create(&project, Some(&target))?;
        Ok((dir, Project::open(&project)?, target))
    }

    fn has(report: &Value, code: &str) -> bool {
        array(&report["diagnostics"])
            .iter()
            .any(|d| d["code"] == code)
    }

    #[test]
    fn compares_five_exact_streams_distinguishing_additions_deletions_and_byte_drift() -> Result<()>
    {
        let (_dir, project, target) = setup()?;
        let initial = Workspace::read(&target)?;
        assert_eq!(initial.readiness_devices(), ["Other", DEVICE]);
        assert!(project.readiness(&initial, "plant/display").is_err());
        let report = project.readiness(&initial, DEVICE)?;
        assert_eq!(report["advisoryOnly"], true);
        assert!(report.get("planId").is_none());
        assert_eq!(array(&report["screens"]).len(), 1);
        assert_eq!(report["screens"][0]["status"], "unchanged");
        let files = package_paths(MAIN);
        let event = format!("source/{}", files[3]);
        let edited = project.save(Changes::from([(
            event,
            Some(b"export function Main_Loaded() { }".to_vec()),
        )]))?;
        let report = edited.readiness(&initial, DEVICE)?;
        let row = &report["screens"][0];
        assert_eq!(row["status"], "review");
        assert!(has(row, "screen_replace_required"));
        assert_eq!(row["changedFiles"], json!([files[3]]));
        put(&target, &files[0], &source("Main").replace("640", "800"))?;
        fs::remove_file(target.join(&files[1]))?;
        put(&target, &files[2], "#Version: 2.0\nFontDescLibraries: {}\n")?;
        put(&target, &files[3], "export function Main_Loaded() {}\n")?;
        put(&target, &files[4], "")?;
        // Workspace reads only its captured bytes even if the export changes.
        assert_eq!(edited.readiness(&initial, DEVICE)?, report);
        let report = edited.readiness(&Workspace::read(&target)?, DEVICE)?;
        let row = &report["screens"][0];
        assert_eq!(row["status"], "blocked");
        assert!(has(row, "target_screen_changed"));
        assert_eq!(row["changedTargetFiles"], json!(files));
        assert_eq!(report["projectRevision"], edited.revision());
        Ok(())
    }

    #[test]
    fn nested_groups_responsive_layout_and_inconsistent_script_paths_block_review() -> Result<()> {
        let (_dir, project, target) = setup()?;
        let yaml = source("Main")
            + r#"    ScriptModules:
      VirtualEventModule: {ScriptFile: Wrong.hmi.js}
    Layers:
      Layer_1:
        Items:
          A:
            ObjectType: HmiGroup
            Items:
              B: {ObjectType: HmiGroup}
              Grid: {ObjectType: HmiGridContainer}
"#;
        let edited = project.save(Changes::from([(
            format!("source/{MAIN}"),
            Some(yaml.into_bytes()),
        )]))?;
        let report = edited.readiness(&Workspace::read(&target)?, DEVICE)?;
        let row = &report["screens"][0];
        assert_eq!(row["status"], "blocked");
        for code in [
            "screen_nested_groups",
            "screen_content_not_exported",
            "invalid_script_companion",
        ] {
            assert!(has(row, code), "{row}");
        }
        Ok(())
    }

    #[test]
    fn target_duplicates_moves_missing_screens_and_unrelated_invalid_packages_are_explicit()
    -> Result<()> {
        let (_dir, project, target) = setup()?;
        let moved = "Plant/Display/Screens/Folder/Main.screen.hmi.yml";
        put(&target, moved, &source("Main"))?;
        let report = project.readiness(&Workspace::read(&target)?, DEVICE)?;
        assert!(has(&report["screens"][0], "target_name_ambiguous"));
        for file in &package_paths(MAIN)[..4] {
            fs::remove_file(target.join(file))?;
        }
        let report = project.readiness(&Workspace::read(&target)?, DEVICE)?;
        assert!(has(&report["screens"][0], "target_screen_collision"));
        fs::remove_file(target.join(moved))?;
        let other = "Plant/Display/Screens/Other.screen.hmi.yml";
        put(&target, other, &source("Other"))?;
        let report = project.readiness(&Workspace::read(&target)?, DEVICE)?;
        assert!(has(&report["screens"][0], "target_screen_missing"));
        put(&target, other, "#Version: 2.0\nScreens: [")?;
        let report = project.readiness(&Workspace::read(&target)?, DEVICE)?;
        assert!(has(&report, "invalid_target_snapshot"));
        assert_eq!(report["screens"][0]["status"], "blocked");
        Ok(())
    }

    #[test]
    fn root_drafts_map_only_to_an_exact_device_and_never_adopt_an_existing_name() -> Result<()> {
        let (dir, _, target) = setup()?;
        let root = dir.path().canonicalize()?.join("Draft.deifinu");
        create(&root, None)?;
        let project = Project::open(&root)?;
        let batch = crate::batch::apply(
            &project,
            &json!({"operations":[
                {"op":"createScreen","name":"Panel","width":640,"height":360}
            ]}),
        )?;
        ensure!(batch.success(), "{:?}", batch.diagnostics);
        let draft = project.stage(batch.changes)?;
        let workspace = Workspace::read(&target)?;
        assert!(draft.readiness(&workspace, DEVICE).is_err());
        let saved = draft.save(Changes::new())?;
        let report = saved.readiness(&workspace, DEVICE)?;
        let row = &report["screens"][0];
        assert_eq!(row["status"], "new", "{row}");
        let panel = "Plant/Display/Screens/Panel.screen.hmi.yml";
        assert_eq!(row["targetPath"], panel);
        put(&target, panel, &source("Panel"))?;
        let report = saved.readiness(&Workspace::read(&target)?, DEVICE)?;
        assert!(has(&report["screens"][0], "target_missing_baseline"));
        saved.update_recovery(None, Some(b"pending"))?;
        assert!(saved.readiness(&workspace, DEVICE).is_err());
        assert_eq!(
            saved.read_recovery()?.as_deref(),
            Some(b"pending".as_slice())
        );
        Ok(())
    }

    #[test]
    fn baseline_tampering_and_unlisted_companions_are_never_treated_as_clean() -> Result<()> {
        let (_dir, project, target) = setup()?;
        let workspace = Workspace::read(&target)?;
        let files = package_paths(MAIN);
        put(project.root(), &format!("source/{}", files[4]), "external")?;
        put(
            project.root(),
            &format!("{BASELINE}source/{}", files[1]),
            "#Version: 2.0\nTextLibraries: {}\n",
        )?;
        assert!(project.readiness(&workspace, DEVICE).is_err());
        let reopened = Project::open(project.root())?;
        let report = reopened.readiness(&workspace, DEVICE)?;
        let row = &report["screens"][0];
        assert!(has(row, "baseline_changed"));
        assert!(has(row, "package_manifest_mismatch"));
        assert_eq!(row["status"], "blocked");
        assert!(
            reopened
                .readiness(&Workspace::read(&project.root().join("source"))?, DEVICE)
                .is_err()
        );
        Ok(())
    }
    #[test]
    fn lost_ledger_entry_cannot_turn_an_existing_screen_into_a_new_draft() -> Result<()> {
        let (_dir, project, target) = setup()?;
        let source = format!("source/{MAIN}");
        let mut metadata = project.json(METADATA)?;
        metadata["baseline"]
            .as_array_mut()
            .unwrap()
            .retain(|file| file["path"] != source);
        fs::write(
            project.root().join(METADATA),
            serde_json::to_vec(&metadata)?,
        )?;
        let reopened = Project::open(project.root())?;
        let report = reopened.readiness(&Workspace::read(&target)?, DEVICE)?;
        let row = &report["screens"][0];
        assert_eq!(row["draft"], false);
        assert_eq!(row["status"], "blocked");
        assert!(has(row, "missing_baseline"));
        Ok(())
    }

    #[test]
    fn root_device_and_unicode_name_collisions_use_exact_paths() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        let target = root.join("export");
        let project = root.join("Copy.deifinu");
        put(&target, "Screens/Main.screen.hmi.yml", &source("Main"))?;
        create(&project, Some(&target))?;
        let saved = Project::open(&project)?;
        let report = saved.readiness(&Workspace::read(&target)?, ".")?;
        assert_eq!(report["screens"][0]["status"], "unchanged");
        put(
            &target,
            "Screens/Group/MAIN.screen.hmi.yml",
            &source("MAIN"),
        )?;
        let report = saved.readiness(&Workspace::read(&target)?, ".")?;
        assert!(has(&report["screens"][0], "target_name_ambiguous"));
        assert_eq!(key("Écran"), key("E\u{301}CRAN"));
        Ok(())
    }
}
