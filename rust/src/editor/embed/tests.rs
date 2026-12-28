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
