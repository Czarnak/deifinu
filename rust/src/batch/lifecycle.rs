use super::*;

const METADATA: &str = ".editor/project.json";

fn inventory(project: &Project, metadata: &Value) -> Result<Value> {
    let screens: Vec<_> = project
        .screens()
        .iter()
        .map(|s| json!({"name":s.name,"sourcePath":s.source_path,"viewPath":s.view_path}))
        .collect();
    let contents = &project.manifest()["contents"];
    // EditorProject.SourceFiles includes retained resources under source/.
    // Preserve the first occurrence, including when both lists name a file.
    let mut seen = BTreeSet::new();
    let sources: Vec<_> = array(&contents["sources"])
        .iter()
        .chain(array(&contents["resources"]))
        .filter_map(Value::as_str)
        .filter(|path| path.starts_with("source/") && seen.insert(ordinal_path_key(path)))
        .collect();
    let mut occupied: Vec<_> = project.files().keys().cloned().collect();
    let views = project.resolve("screens")?;
    if views.is_dir() {
        for entry in fs::read_dir(views)? {
            let entry = entry?;
            // Files are already pinned by the project. A directory can also
            // occupy the next numbered view path.
            if entry.file_type()?.is_dir() {
                occupied.push(format!("screens/{}", entry.file_name().to_string_lossy()));
            }
        }
    }
    Ok(json!({
        "screens":screens, "sources":sources, "resources":array(&contents["resources"]),
        "drafts":array(&metadata["drafts"]), "occupied":occupied,
        "baseline": array(&metadata["baseline"]).iter().map(|b|&b["path"]).collect::<Vec<_>>()
    }))
}

fn exists(project: &Project, path: &str) -> Result<bool> {
    if let Some(data) = project.pending().get(path) {
        return Ok(data.is_some());
    }
    let full = project.resolve(path)?;
    if full.try_exists()? {
        return Ok(true);
    }
    let parent = full.parent().context("Missing screen directory.")?;
    let leaf = path.rsplit('/').next().unwrap_or(path);
    if parent.is_dir() {
        for entry in fs::read_dir(parent)? {
            if entry?
                .file_name()
                .to_str()
                .is_some_and(|p| same_path(p, leaf))
            {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

fn occupied(path: &str) -> Problem {
    Problem(
        "screen_path_exists",
        format!("The screen package path '{path}' is already in use."),
    )
}

fn run(request: &Value, plan: &mut Plan) -> Result<Option<Value>> {
    let mut response = edits::change_screen(request)?;
    if let Some(error) = response.get("error") {
        plan.diagnostics
            .push(json!({"severity":"error","code":error["code"],"message":error["message"]}));
        return Ok(None);
    }
    Ok(Some(
        response
            .get_mut("result")
            .context("Invalid screen lifecycle response.")?
            .take(),
    ))
}

pub(super) fn lifecycle(project: &Project, command: &Value, expected: &Value) -> Result<Plan> {
    let metadata = project.json(METADATA)?;
    let mut request =
        json!({"inventory":inventory(project, &metadata)?,"command":command,"files":{}});
    let mut plan = Plan::default();
    let Some(prepared) = run(&request, &mut plan)? else {
        return Ok(plan);
    };
    let mut inputs = Files::new();
    for member in array(&prepared["packageFiles"]) {
        let path = text(&member["path"]);
        let bytes = project.read(path)?;
        request["files"][path] = json!(decode(&bytes)?);
        inputs.insert(path.to_owned(), bytes);
    }
    let hash = prepared["previous"]["sourcePath"]
        .as_str()
        .map(|path| fingerprint(&inputs, &format!("source/{}", screen_stem(path)?)))
        .transpose()?;
    // A create has no previous hash. Any supplied expectation is stale.
    if !plan.check(expected, hash.as_deref().unwrap_or_default()) {
        plan.hash = hash;
        return Ok(plan);
    }
    for reference in array(&prepared["references"]) {
        let path = text(reference);
        request["files"][path] = json!(decode(&project.read(path)?)?);
    }
    request["prepared"] = prepared;
    let Some(result) = run(&request, &mut plan)? else {
        return Ok(plan);
    };
    plan.original_hash = hash.clone();
    plan.hash = hash;
    plan.source_path = result["sourcePath"].as_str().map(str::to_owned);
    plan.diagnostics = array(&result["diagnostics"]).to_vec();
    if !plan.success() || array(&result["edits"]).is_empty() {
        return Ok(plan);
    }

    let previous = request["prepared"]["previous"]["viewPath"].as_str();
    for guard in array(&result["guards"]) {
        let path = text(guard);
        if request["files"].get(path).is_none() && Some(path) != previous && exists(project, path)?
        {
            let target = result["sourcePath"]
                .as_str()
                .and_then(|p| p.strip_suffix(SUFFIX))
                .is_some_and(|stem| path.starts_with(&format!("source/{stem}.screen.")));
            return Err(if target {
                occupied(path)
            } else {
                Problem(
                    "untracked_screen_companion",
                    format!("The retained screen package does not declare '{path}'."),
                )
            }
            .into());
        }
        plan.guard(project, path)?;
    }

    let mut files = Files::new();
    for change in array(&result["edits"]) {
        let path = text(&change["path"]);
        let original = change["copyFrom"]
            .as_str()
            .map(|from| inputs.get(from).context("Missing original screen member."))
            .transpose()?;
        let data = match change["text"].as_str() {
            Some(value) => Some(encode(original, value)),
            None => original.cloned(),
        };
        if let Some(bytes) = &data {
            ensure!(!exists(project, path)?, occupied(path));
            files.insert(path.to_owned(), bytes.clone());
        }
        plan.stage(project, path, data)?;
    }
    if let Some(source) = result["sourcePath"].as_str() {
        let main = format!("source/{source}");
        let view = text(&result["viewPath"]);
        ensure!(
            Some(view) == previous || !exists(project, view)?,
            occupied(view)
        );
        plan.stage(
            project,
            view,
            Some(project_view(project, previous, source, &files)?),
        )?;
        plan.hash = Some(fingerprint(&files, screen_stem(&main)?)?);
    } else {
        plan.stage(project, previous.context("Missing draft view.")?, None)?;
        plan.hash = None;
    }
    let mut manifest = project.manifest().clone();
    manifest["contents"]["sources"] = result["sources"].clone();
    manifest["contents"]["screens"] = result["views"].clone();
    plan.stage(
        project,
        "bundle.json",
        Some(crate::wire::protocol_bytes(&manifest)?),
    )?;
    let baseline: Vec<_> = array(&metadata["baseline"])
        .iter()
        .map(|row| json!({"path":row["path"],"hash":row["hash"]}))
        .collect();
    let drafts: Vec<_> = array(&result["drafts"])
        .iter()
        .map(|row| json!({"sourcePath":row["sourcePath"],"viewPath":row["viewPath"]}))
        .collect();
    let metadata = json!({"version":2,"baseline":baseline,"drafts":drafts});
    plan.stage(project, METADATA, Some(crate::wire::bytes(&metadata)?))?;
    Ok(plan)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn create() -> Value {
        json!({"op":"createScreen","directory":"Panel/Screens","name":"Café","width":640,"height":360})
    }

    fn project(script: &str) -> Result<(tempfile::TempDir, Project)> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?.join("Lab.deifinu");
        crate::editor::create(&root, None)?;
        let mut manifest = Project::open(&root)?.manifest().clone();
        let shared = "source/Panel/HMI tags/Inputs.hmi.yml";
        let caller = "source/Panel/Scripts/Nav.hmi.js";
        fs::create_dir_all(root.join("source/Panel/HMI tags"))?;
        fs::create_dir_all(root.join("source/Panel/Scripts"))?;
        fs::write(root.join(shared), "#Version: 2.0\nTagTables: {}\n")?;
        fs::write(root.join(caller), script)?;
        manifest["contents"]["sources"] = json!([shared]);
        manifest["contents"]["resources"] = json!([caller, shared]);
        fs::write(
            root.join("bundle.json"),
            crate::wire::protocol_bytes(&manifest)?,
        )?;
        fs::create_dir_all(root.join("screens/0001.json"))?;
        Ok((temp, Project::open(&root)?))
    }

    #[test]
    fn lifecycle_preserves_manifest_order_and_serializes_managed_drafts() -> Result<()> {
        let (_temp, project) = project("export function go() {}")?;
        let created = lifecycle(&project, &create(), &Value::Null)?;
        assert!(created.success(), "{:?}", created.diagnostics);
        let mut manifest = project.manifest().clone();
        manifest["contents"]["screens"] = json!(["screens/0002.json"]);
        manifest["contents"]["sources"] = json!([
            "source/Panel/HMI tags/Inputs.hmi.yml",
            "source/Panel/Scripts/Nav.hmi.js",
            "source/Panel/Screens/Café.screen.hmi.yml"
        ]);
        assert_eq!(
            created.changes["bundle.json"],
            Some(crate::wire::protocol_bytes(&manifest)?)
        );
        assert_eq!(created.changes[".editor/project.json"].as_deref(),
            Some(br#"{"version":2,"baseline":[],"drafts":[{"sourcePath":"Panel/Screens/Caf\u00E9.screen.hmi.yml","viewPath":"screens/0002.json"}]}"#.as_slice()));
        assert_eq!(created.guards.len(), 4);
        let project = project.stage(created.changes)?;
        let rename = json!({"op":"renameScreen","screen":"Café","name":"Zulu"});
        let renamed = lifecycle(
            &project,
            &rename,
            &json!(created.hash.unwrap().to_uppercase()),
        )?;
        assert!(renamed.success(), "{:?}", renamed.diagnostics);
        assert_eq!(
            renamed.paths(),
            [
                "source/Panel/Screens/Zulu.screen.hmi.yml",
                "source/Panel/Screens/Café.screen.hmi.yml"
            ]
        );
        assert!(
            renamed
                .guards
                .iter()
                .any(|p| p == "source/Panel/Scripts/Nav.hmi.js")
        );
        let project = project.stage(renamed.changes)?;
        let copied = lifecycle(
            &project,
            &json!({"op":"copyScreen","screen":"Zulu","name":"A"}),
            &Value::Null,
        )?;
        assert!(copied.success(), "{:?}", copied.diagnostics);
        assert!(copied.guards.iter().any(|p| p == "screens/0002.json"));
        assert!(
            copied
                .guards
                .iter()
                .any(|p| p == "source/Panel/Screens/Zulu.screen.hmi.yml")
        );
        assert!(
            copied
                .guards
                .iter()
                .any(|p| p == "source/Panel/Screens/A.screen.TextLibrary.hmi.yml")
        );
        Ok(())
    }

    #[test]
    fn project_edits_and_copies_require_a_vci_header_but_standalone_edits_do_not() -> Result<()> {
        let (_temp, project) = project("")?;
        let mut created = lifecycle(&project, &create(), &Value::Null)?.changes;
        let path = "source/Panel/Screens/Café.screen.hmi.yml";
        let body = decode(created[path].as_ref().unwrap())?
            .strip_prefix("#Version: 2.0\n")
            .unwrap()
            .to_owned();
        let edit = json!({"screen":"Café","operations":[{"op":"addItem","type":"HmiRectangle","name":"Box"}]});
        for header in ["", "#Version: 1.0\n"] {
            created.insert(path.into(), Some(format!("{header}{body}").into_bytes()));
            let draft = project.stage(created.clone())?;
            let copy = json!({"op":"copyScreen","screen":"Café","name":"Other"});
            let failed = lifecycle(&draft, &copy, &Value::Null).err().unwrap();
            assert_eq!(
                failed.to_string(),
                "Expected one named screen in Panel/Screens/Other.screen.hmi.yml."
            );
            let failed = apply(&draft, &edit).err().unwrap();
            assert_eq!(
                failed.to_string(),
                "Expected one named screen in Panel/Screens/Café.screen.hmi.yml."
            );
            let failure = apply_cli(&draft, &edit).err().unwrap();
            assert_eq!(failure.error.to_string(), failed.to_string());
            assert_eq!(
                failure.original_hash,
                Some(draft.fingerprint(draft.screen("Café")?)?)
            );
        }
        let standalone = project.root().join("Café.screen.hmi.yml");
        fs::write(&standalone, body)?;
        let plan = screen_file(&standalone, &edit, None)?;
        assert!(plan.success(), "{:?}", plan.diagnostics);
        Ok(())
    }

    #[test]
    fn project_view_reads_companions_in_one_vci_workspace() -> Result<()> {
        let (_temp, project) = project("")?;
        let source = "Panel/Screens/Test.SCREEN.HMI.YML";
        let stem = "source/Panel/Screens/Test";
        let mut files = Files::from([
            (
                format!("{stem}{SUFFIX}"),
                b"#Version: 2.0\nScreens: { Test: { ObjectType: HmiScreen } }".to_vec(),
            ),
            // An unsupported companion is a workspace diagnostic. The named
            // main screen is still readable and its original path is retained.
            (
                format!("{stem}{}", PACKAGE[1].1),
                b"TextLibraries: {}".to_vec(),
            ),
        ]);
        let view: Value = serde_json::from_slice(&project_view(&project, None, source, &files)?)?;
        assert_eq!(view["sourcePath"], source);
        for (_, suffix) in &PACKAGE[3..] {
            files.insert(format!("{stem}{suffix}"), vec![0; 32 * 1024 * 1024]);
        }
        let error = project_view(&project, None, source, &files).unwrap_err();
        assert_eq!(
            error.to_string(),
            "SIMATIC SD source exceeds the 32 MiB file or 64 MiB workspace limit."
        );
        Ok(())
    }

    #[test]
    fn lifecycle_rejects_case_insensitive_directory_collisions_after_capture() -> Result<()> {
        let (_temp, project) = project("")?;
        fs::create_dir_all(
            project
                .root()
                .join("source/Panel/Screens/CAFÉ.SCREEN.textlibrary.hmi.YML"),
        )?;
        let error = lifecycle(&project, &create(), &Value::Null).err().unwrap();
        assert_eq!(crate::editor::error_code(&error), "screen_path_exists");
        Ok(())
    }

    #[test]
    fn lifecycle_checks_expectations_before_reading_references() -> Result<()> {
        let (_temp, project) = project("export const screen = 'Café';")?;
        let expected = json!("0".repeat(64));
        let stale = lifecycle(&project, &create(), &expected)?;
        assert_eq!(stale.diagnostics[0]["code"], "stale_hash");
        assert!(stale.changes.is_empty() && stale.hash.is_none());

        let created = lifecycle(&project, &create(), &Value::Null)?;
        let project = project.stage(created.changes)?;
        let delete = json!({"op":"deleteScreen","screen":"Café"});
        let stale = lifecycle(&project, &delete, &expected)?;
        assert_eq!(stale.diagnostics[0]["code"], "stale_hash");
        assert_eq!(stale.hash, created.hash);
        let refused = lifecycle(&project, &delete, &Value::Null)?;
        assert_eq!(refused.diagnostics[0]["code"], "screen_referenced");
        assert!(refused.hash.is_none() && refused.changes.is_empty());
        Ok(())
    }
}
