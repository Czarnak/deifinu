use super::*;
use std::fs;

const PARENT: &str = "Pump_V_1_0";
const CHILD: &str = "Lamp_V_1_0";
const SCREEN: &str = "screens/0001.json";
const SOURCE: &str = "Device/Screens/Main.screen.hmi.yml";

fn capture(base: &Path, family: &str, items: Value) -> Result<PathBuf> {
    let dir = base.join("capture").join(family).join("v1.0");
    fs::create_dir_all(&dir)?;
    let data = json!({"type":family,"version":"1.0","compiledName":format!("{family}_V_1_0"),
        "faceplate":{"properties":{"Width":80,"Height":60}},"screenItems":items});
    fs::write(
        dir.join(format!("{family}.json")),
        serde_json::to_vec_pretty(&data)?,
    )?;
    Ok(dir)
}

fn instance(id: u32, token: &str) -> Value {
    json!({"type":"HmiFaceplateContainer","elementId":id,"properties":{"ContainedType":token}})
}

fn setup() -> Result<(tempfile::TempDir, Project, Registry)> {
    let temp = tempfile::tempdir()?;
    let base = temp.path().canonicalize()?;
    let project = base.join("Demo.deifinu");
    create(&project, None)?;
    let project = Project::open(&project)?;
    let screen = json!({"Screens":{"Main":{"ObjectType":"HmiScreen","Width":320,"Height":240,
    "Layers":{"Layer_1":{"ObjectType":"HmiLayerPart","Items":{
        "Instance":{"ObjectType":"HmiFaceplateContainer","ContainedType":PARENT,"Width":80,"Height":60}
    }}}}}});
    let mut view = crate::projection::project(SOURCE, &screen)?;
    view["root"]["children"][0]["children"][0]["faceplate"] =
        json!({"status":"missing","path":null,"contentHash":null});
    let mut manifest = project.manifest().clone();
    manifest["contents"]["sources"] = json!([format!("source/{SOURCE}")]);
    manifest["contents"]["screens"] = json!([SCREEN]);
    let project = project.save(Changes::from([
        (MANIFEST.into(), Some(serde_json::to_vec(&manifest)?)),
        (SCREEN.into(), Some(serde_json::to_vec(&view)?)),
        (
            format!("source/{SOURCE}"),
            Some(serde_json::to_vec(&screen)?),
        ),
    ]))?;
    capture(
        &base,
        "Pump",
        json!([instance(4, CHILD), instance(7, CHILD)]),
    )?;
    let child = capture(
        &base,
        "Lamp",
        json!([{"properties":{"Graphic":{"graphic":"graphics/lamp.png"}}}]),
    )?;
    fs::create_dir(child.join("graphics"))?;
    fs::write(child.join("graphics/lamp.png"), b"image")?;
    fs::write(child.join("Lamp.xml"), b"unused")?;
    let mut registry = Registry::open(&base.join("registry"))?;
    assert_eq!(registry.add(&base.join("capture"))?["added"], 2);
    Ok((temp, project, registry))
}

#[test]
fn desktop_undo_restores_packages_screen_resources_and_name_together() -> Result<()> {
    let (_temp, project, registry) = setup()?;
    let plan = project.prepare_embed(&registry, PARENT)?;
    let mut full: Value = serde_json::from_slice(plan.changes[MANIFEST].as_deref().unwrap())?;
    let resources = [
        (
            "source/Device/HMI tags/Controls.hmi.yml",
            "#Version: 2.0\nTagTables: { Controls: { SimpleTags: { Motor: { DataType: Bool } } } }",
        ),
        (
            "source/Device/Scripts/Motor.hmi.yml",
            "#Version: 2.0\nScriptModules: { Motor: { ScriptFile: Motor.hmi.js } }",
        ),
        (
            "source/Device/Scripts/Motor.hmi.js",
            "export function read() {}",
        ),
    ];
    full["name"] = json!("Renamed project");
    full["contents"]["resources"] = json!(resources.map(|(path, _)| path));
    full["registry"] = json!("Desktop registry");
    full["producer"] = json!({"name":"Deifinu","version":"0.1.0"});
    let mut view = serde_json::from_slice::<Value>(plan.changes[SCREEN].as_deref().unwrap())?;
    view["width"] = json!(480);
    let source = format!("source/{SOURCE}");
    let mut document = project.json(&source)?;
    document["Screens"]["Main"]["Width"] = json!(480);

    // The desktop places each file, manifest link and screen pin beneath
    // faceplates/<sequence>/<hash> rather than the library's registry folder.
    let mut manifest = full.to_string();
    let mut screen = view.to_string();
    let mut files = vec![];
    for (path, text) in resources {
        files.push(journal::Change {
            path: path.into(),
            before: None,
            after: Some(text.as_bytes().to_vec()),
        });
    }
    for (i, entry) in entries(&full)?.iter().enumerate() {
        let hash = field(entry, "contentHash")?;
        let old = format!("{PREFIX}{hash}/");
        let folder = format!("faceplates/{:04}/{hash}/", i + 1);
        manifest = manifest.replace(&old, &folder);
        screen = screen.replace(&old, &folder);
        for path in plan.assets.iter().filter(|path| path.starts_with(&old)) {
            files.push(journal::Change {
                path: path.replace(&old, &folder),
                before: None,
                after: plan.changes[path].clone(),
            });
        }
    }
    for (path, data) in [
        (MANIFEST, manifest.into_bytes()),
        (SCREEN, screen.into_bytes()),
        (&source, serde_json::to_vec(&document)?),
    ] {
        files.push(journal::Change {
            path: path.into(),
            before: Some(project.read(path)?),
            after: Some(data),
        });
    }
    let history = history::record(&project, &files, None)?;
    let mut inverse = Changes::new();
    for file in &files {
        let path = project.root().join(&file.path);
        fs::create_dir_all(path.parent().unwrap())?;
        fs::write(path, file.after.as_ref().unwrap())?;
        inverse.insert(file.path.clone(), file.before.clone());
    }
    fs::write(project.root().join(HISTORY), history.change.after.unwrap())?;
    let saved = Project::open(project.root())?;
    let assets = undo_assets(&saved, &inverse)?;
    assert_eq!(assets.len(), 3);
    let graphic = assets.iter().find(|p| p.ends_with(".png")).unwrap();
    let mut incomplete = inverse.clone();
    incomplete.remove(graphic);
    assert!(undo_assets(&saved, &incomplete).is_err());
    incomplete.retain(|path, _| !reserved(path));
    assert!(undo_assets(&saved, &incomplete).is_err());
    let mut ordinary = Changes::from([(MANIFEST.to_owned(), Some(saved.read(MANIFEST)?))]);
    assert!(undo_assets(&saved, &ordinary)?.is_empty());
    ordinary.insert(graphic.clone(), None);
    assert!(undo_assets(&saved, &ordinary).is_err());
    let mut modified = inverse.clone();
    modified.insert(graphic.clone(), Some(b"replacement".to_vec()));
    assert!(undo_assets(&saved, &modified).is_err());
    for path in [
        "screens/unrelated.json",
        "source/Other.screen.hmi.yml",
        "source/Device/HMI tags/Unlisted.hmi.yml",
        "source/Device/Scripts/Unlisted.hmi.js",
        "faceplates/0003/foreign.png",
    ] {
        let mut forged = inverse.clone();
        forged.insert(path.into(), None);
        assert!(undo_assets(&saved, &forged).is_err(), "{path}");
    }
    fs::write(saved.root().join(graphic), b"changed")?;
    let changed = Project::open(project.root())?;
    assert!(undo_assets(&changed, &inverse).is_err());
    fs::write(saved.root().join(graphic), b"image")?;
    saved.undo_reviewed()?;
    let restored = Project::open(project.root())?;
    assert_eq!(restored.manifest()["name"], project.manifest()["name"]);
    assert_eq!(restored.files(), project.files());
    Ok(())
}

#[test]
fn desktop_resource_edits_are_limited_to_declared_editable_sources() -> Result<()> {
    let table = "source/Device/HMI tags/Panel/Controls.hmi.yml";
    let old = "source/Device/Scripts/Old.hmi.js";
    let new = "source/Device/Scripts/New.hmi.js";
    let caller = "source/Device/Other/Caller.hmi.js";
    let index = "reports/inventory.json";
    let base = json!({"contents":{"screens":[],"sources":[table,old],"resources":[index,caller]}});
    let full = json!({"contents":{"screens":[],"sources":[table],"resources":[index,caller,new]}});
    let allowed = desktop_edits(&base, &full)?;
    for path in [table, old, new, caller] {
        assert!(allowed.contains(path), "{path}");
    }
    assert!(!allowed.contains(index));
    for invalid in [
        "source/Device/HMI tags/Unrelated.hmi.js",
        "source/Device/Scripts/Motor.xml",
        "source/Device/Other/Unexpected.hmi.yml",
        "source/Device/Other/Unlisted.hmi.js",
        "other/Device/Scripts/Motor.hmi.js",
        "faceplates/0001/graphics/icon.hmi.js",
    ] {
        let mut forged = full.clone();
        forged["contents"]["resources"][2] = json!(invalid);
        assert!(desktop_edits(&base, &forged).is_err(), "{invalid}");
    }
    Ok(())
}

#[test]
fn numbered_packages_cannot_claim_old_or_unrelated_paths() -> Result<()> {
    let hash = "a".repeat(64);
    let folder = format!("faceplates/0002/{hash}");
    let path = format!("{folder}/definition.json");
    let base = json!({"schemaVersion":"0.4","registry":null,"contents":{
        "faceplates":[{"path":"faceplates/0001/old/definition.json","containedType":"Old_V_1"}],
        "screens":[],"sources":[]
    }});
    let mut full = base.clone();
    full["registry"] = json!("Plant");
    full["contents"]["faceplates"]
        .as_array_mut()
        .unwrap()
        .push(json!({
            "type":"Lamp","version":"1.0","containedType":"Lamp_V_1_0","contentHash":hash,
            "path":path,"files":[format!("{folder}/graphics/lamp.png")]
        }));
    assert_eq!(added_paths(&base, &full)?.len(), 2);
    for invalid in ["0001", "00002", "2", "0000", "registry", "../0002"] {
        let forged =
            serde_json::from_str(&full.to_string().replace("/0002/", &format!("/{invalid}/")))?;
        assert!(added_paths(&base, &forged).is_err(), "{invalid}");
    }
    let mut forged = full.clone();
    forged["contents"]["faceplates"][1]["files"][0] =
        json!("faceplates/0001/old/graphics/lamp.png");
    assert!(added_paths(&base, &forged).is_err());
    let mut forged = full.clone();
    forged["contents"]["sources"] = json!(["source/Unrelated.hmi.yml"]);
    assert!(added_paths(&base, &forged).is_err());
    let mut existing = base.clone();
    existing["registry"] = json!("Existing");
    assert!(added_paths(&existing, &full).is_err());
    let mut renamed = full.clone();
    renamed["name"] = json!("   ");
    assert!(added_paths(&base, &renamed).is_err());
    renamed["name"] = json!("Renamed");
    assert_eq!(added_paths(&base, &renamed)?.len(), 2);
    renamed["source"] = json!({"tiaVersion":"V21.1","project":"Other"});
    assert!(added_paths(&base, &renamed).is_err());
    let mut draft = full.clone();
    draft["contents"]["sources"] = json!(["source/Device/Screens/Draft.screen.hmi.yml"]);
    draft["contents"]["screens"] = json!(["screens/draft.json"]);
    assert_eq!(added_paths(&base, &draft)?.len(), 2);
    Ok(())
}

#[test]
fn saves_a_pinned_graph_relinks_once_and_undo_restores_exact_files() -> Result<()> {
    let (_temp, project, registry) = setup()?;
    let before = project.files().clone();
    let plan = project.prepare_embed(&registry, PARENT)?;
    assert!(plan.summary().contains(SOURCE));
    assert!(plan.summary().contains(CHILD));
    assert_eq!(plan.content_hash().len(), 64);
    assert_eq!(Project::open(project.root())?.files(), &before);
    assert!(project.stage(plan.changes.clone()).is_err());
    let saved = plan.save(&project)?;
    assert_eq!(saved.manifest()["schemaVersion"], "0.6");
    let refs = entries(saved.manifest())?;
    assert_eq!(refs.len(), 2);
    let lamp = &refs[0];
    let pump = &refs[1];
    let graphic = lamp["files"][0].as_str().unwrap();
    assert_eq!(saved.read(graphic)?, b"image");
    assert!(!saved.files().keys().any(|p| p.ends_with(".xml")));
    assert_eq!(pump["children"][0]["path"], lamp["path"]);
    assert_eq!(pump["children"][1]["contentHash"], lamp["contentHash"]);
    assert_eq!(pump["children"][1]["itemId"], "7");
    assert_eq!(pump["contentHash"], plan.content_hash());
    let view = saved.json(SCREEN)?;
    let pin = &view["root"]["children"][0]["children"][0]["faceplate"];
    assert_eq!(pin["status"], "resolved");
    assert_eq!(pin["path"], pump["path"]);
    assert!(saved.prepare_embed(&registry, PARENT).is_err());
    assert!(plan.save(&project).is_err());
    assert_eq!(Document::from_project(&saved)?.definitions.len(), 2);
    Project::open(saved.root())?.undo_reviewed()?;
    let restored = Project::open(saved.root())?;
    assert_eq!(restored.files(), &before);
    assert!(!saved.root().join(graphic).exists());
    // Reusing a prior package location after undo must remain possible.
    restored.prepare_embed(&registry, PARENT)?.save(&restored)?;
    Ok(())
}

#[test]
fn reuses_exact_dependencies_but_refuses_a_competing_variant() -> Result<()> {
    let (temp, project, mut registry) = setup()?;
    let child = project.prepare_embed(&registry, CHILD)?.save(&project)?;
    let plan = child.prepare_embed(&registry, PARENT)?;
    assert_eq!(plan.assets.len(), 1);
    let base = temp.path().canonicalize()?;
    fs::write(
        base.join("capture/Lamp/v1.0/graphics/lamp.png"),
        b"different",
    )?;
    registry.add(&base.join("capture"))?;
    assert!(child.prepare_embed(&registry, PARENT).is_err());
    let old = &entries(child.manifest())?[0]["contentHash"];
    let catalog = registry.list();
    let hash = array(&catalog["entries"])
        .iter()
        .find(|r| r["containedType"] == CHILD && &r["contentHash"] != old)
        .unwrap();
    registry.select(CHILD, field(hash, "contentHash")?)?;
    assert!(child.prepare_embed(&registry, PARENT).is_err());
    let saved = plan.save(&child)?;
    assert_eq!(entries(saved.manifest())?.len(), 2);
    saved.undo_reviewed()?;
    assert_eq!(Project::open(child.root())?.files(), child.files());
    Ok(())
}

#[test]
fn dirty_projects_missing_assets_cycles_and_duplicate_ids_never_publish() -> Result<()> {
    let (temp, project, mut registry) = setup()?;
    let base = temp.path().canonicalize()?;
    let draft = project.stage(Changes::from([(
        format!("source/{SOURCE}"),
        Some(b"draft".to_vec()),
    )]))?;
    let plan = project.prepare_embed(&registry, PARENT)?;
    assert!(draft.prepare_embed(&registry, PARENT).is_err());
    assert!(plan.save(&draft).is_err());
    project.update_recovery(None, Some(b"uncommitted"))?;
    assert!(project.prepare_embed(&registry, PARENT).is_err());
    assert!(plan.save(&project).is_err());
    project.update_recovery(Some(b"uncommitted"), None)?;
    capture(&base, "Cycle", json!([instance(2, "Cycle_V_1_0")]))?;
    capture(
        &base,
        "Duplicate",
        json!([instance(1, CHILD), instance(1, CHILD)]),
    )?;
    capture(&base, "Lost", json!([{"graphic":"graphics/lost.png"}]))?;
    capture(&base, "Missing", json!([instance(1, "Nowhere_V_2")]))?;
    registry.add(&base.join("capture"))?;
    for token in [
        "Cycle_V_1_0",
        "Duplicate_V_1_0",
        "Lost_V_1_0",
        "Missing_V_1_0",
        "Unknown",
    ] {
        assert!(project.prepare_embed(&registry, token).is_err(), "{token}");
    }
    assert_eq!(Project::open(project.root())?.files(), project.files());
    Ok(())
}

#[test]
fn neither_history_nor_rollback_can_claim_foreign_assets() -> Result<()> {
    let (_temp, project, registry) = setup()?;
    let saved = project.prepare_embed(&registry, PARENT)?.save(&project)?;
    let folder = field(&entries(saved.manifest())?[0], "path")?
        .strip_suffix("definition.json")
        .unwrap();
    let sibling = format!("{folder}graphics/foreign.png");
    let full = saved.root().join(&sibling);
    fs::write(&full, b"keep")?;
    let history = saved.root().join(HISTORY);
    let mut steps: Value = serde_json::from_slice(&fs::read(&history)?)?;
    let step = steps["steps"].as_array_mut().unwrap().last_mut().unwrap();
    step["changes"].as_array_mut().unwrap().push(json!({
        "path":sibling,"before":null,"after":{"length":4,"hash":hash(b"keep")}
    }));
    fs::write(&history, serde_json::to_vec(&steps)?)?;
    assert!(undo(saved.root()).is_err());
    assert_eq!(fs::read(&full)?, b"keep");
    let journal = saved.root().join(".editor/transaction");
    fs::create_dir(&journal)?;
    let pending = json!([{"Path":sibling,"BeforeHash":null,"AfterHash":hash(b"keep")}]);
    fs::write(journal.join("pending.json"), serde_json::to_vec(&pending)?)?;
    assert!(Project::open(saved.root()).is_err());
    assert_eq!(fs::read(&full)?, b"keep");
    Ok(())
}

#[test]
fn interrupted_publication_verifies_exact_staged_and_moved_package_bytes() -> Result<()> {
    let (_temp, project, registry) = setup()?;
    let plan = project.prepare_embed(&registry, PARENT)?;
    let dir = project.root().join(".editor/transaction");
    fs::create_dir(&dir)?;
    let mut items = Vec::new();
    let mut moved = 0;
    for (index, (path, after)) in plan.changes.iter().enumerate() {
        let data = after.as_ref().unwrap();
        let target = project.root().join(path);
        let before = if target.is_file() {
            Some(hash(&fs::read(&target)?))
        } else {
            None
        };
        items.push(json!({"Path":path,"BeforeHash":before,"AfterHash":hash(data)}));
        if path == MANIFEST {
            fs::copy(&target, dir.join("manifest.before"))?;
            fs::write(dir.join("manifest.after"), data)?;
            fs::rename(&target, dir.join(format!("{index}.before")))?;
            fs::write(&target, data)?;
        } else if path.ends_with(".png") {
            moved = index;
            fs::create_dir_all(target.parent().unwrap())?;
            fs::write(&target, data)?;
        } else {
            fs::write(dir.join(format!("{index}.stage")), data)?;
        }
    }
    let pending = dir.join("pending.json");
    let graphic = project.root().join(field(&items[moved], "Path")?);
    fs::write(&graphic, b"forged")?;
    let mut forged = items.clone();
    forged[moved]["AfterHash"] = json!(hash(b"forged"));
    fs::write(&pending, serde_json::to_vec(&forged)?)?;
    assert!(Project::open(project.root()).is_err());
    assert_eq!(fs::read(&graphic)?, b"forged");
    fs::write(&graphic, b"image")?;
    fs::write(&pending, serde_json::to_vec(&items)?)?;
    let recovered = Project::open(project.root())?;
    assert_eq!(recovered.files(), project.files());
    assert!(!graphic.exists());
    assert!(!dir.exists());
    Ok(())
}

#[test]
fn duplicate_container_ids_and_divergent_pins_require_manual_review() -> Result<()> {
    let (_temp, project, registry) = setup()?;
    let entry = project.prepare_embed(&registry, PARENT)?;
    let next: Value = serde_json::from_slice(entry.changes[MANIFEST].as_deref().unwrap())?;
    let refs = entries(&next)?;
    let mut view = project.json(SCREEN)?;
    let mut duplicate = view.clone();
    duplicate["root"]["id"] = view["root"]["children"][0]["children"][0]["id"].clone();
    assert!(relink(&mut duplicate, refs).is_err());
    view["root"]["children"][0]["children"][0]["faceplate"] =
        json!({"status":"resolved","path":"existing","contentHash":"different"});
    assert!(relink(&mut view, refs).is_err());
    Ok(())
}
