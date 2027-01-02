use super::*;
use crate::{batch, bundle::Document, registry::Registry, vci::Workspace};
use std::fs;

fn definition() -> Value {
    json!({
        "type":"Drive","version":"1.0","compiledName":"Drive_V_1_0",
        "interface":[{"$type":"VCS20FaceplateTagProperty","name":"Cell",
            "tagType":"ChromDataType_Struct","tagPropertyType":"ComplexTag",
            "supportedStructerdTagType":{"flags":0},"localTag":10,"localTagName":"Internal"}],
        "localTags":[{"$type":"VCS20LocalStructureTag","name":"Internal","objectId":10,
            "dataType":"ChromDataType_Struct","isPublic":true,"member":[
                {"$type":"VCS20LocalSimpleTagMember","name":".Run","elementId":2,"dataType":"ChromDataType_Bool","flags":0},
                {"$type":"VCS20LocalStructureTagMember","name":"State","elementId":3,"dataType":"ChromDataType_Struct","member":[
                    {"$type":"VCS20LocalSimpleTagMember","name":"Code","elementId":4,"dataType":"ChromDataType_Int","flags":0}
                ]}
            ]}]
    })
}

const SCREEN: &str = "A/Screens/Scene.screen.hmi.yml";
const TAGS: &str = "source/A/HMI tags/Signals.hmi.yml";
const TYPES: &str = "source/A/HMI types/Drive.def.hmi.yml";

fn libraries() -> BTreeMap<String, Value> {
    BTreeMap::from([
        (
            TAGS.to_string(),
            json!({"TagTables":{"Signals":{"StructureTags":{
                "Inline":{"ObjectType":"HmiStructureTag",".Run":{"DataType":"Bool"},".State":{".Code":{"DataType":"Int"}}},
                "Named":{"ObjectType":"HmiStructureTag","DataType":"StructRef","StructureType":"Drive"},
                "Wrong":{"Members":{"Run":{"DataType":"Bool"},"State":{"Members":{"Code":{"DataType":"DInt"}}}}},
                "Other":{"DataType":"StructRef","StructureType":"Absent"}
            }}}}),
        ),
        (
            TYPES.to_string(),
            json!({"StructureTagTypes":{"Drive":{"Members":{
            "Run":{"DataType":"Bool"},"State":{"StructureType":"StateType"}
        }},"StateType":{"Members":{"Code":{"DataType":"Int"}}}}}),
        ),
        (
            "source/B/Types/Other.hmi.yml".to_string(),
            json!({"StructureTagTypes":{"Drive":{"Members":{}},"Absent":{"Members":{"Run":{"DataType":"Bool"}}}}}),
        ),
    ])
}

#[test]
fn only_complete_unambiguous_structures_are_assignable() {
    let def = definition();
    let choices = StructureTags::read(SCREEN, &libraries());
    assert_eq!(choices.options(&def, "Cell").unwrap(), ["Inline", "Named"]);
    for (path, value) in [
        ("/interface/0/tagPropertyType", json!("SimpleTag")),
        ("/localTags/0/$type", json!("VCS20LocalSimpleTag")),
        ("/localTags/0/dataType", json!("ChromDataType_Int")),
        ("/interface/0/localTag", json!(11)),
        ("/interface/0/supportedStructerdTagType/flags", json!(7)),
        ("/localTags/0/isPublic", json!(false)),
        ("/localTags/0/member/1/member/0/elementId", json!(2)),
        ("/localTags/0/member/1/member/0/flags", json!(128)),
        (
            "/localTags/0/member/1/member/0/dataType",
            json!("ChromDataType_IntArray"),
        ),
        ("/localTags/0/member/1/member", json!([])),
    ] {
        let mut bad = def.clone();
        *bad.pointer_mut(path).unwrap() = value;
        assert!(choices.options(&bad, "Cell").is_none(), "path {path}");
    }
    let mut bad = def.clone();
    bad["interface"]
        .as_array_mut()
        .unwrap()
        .push(json!({"name":"cell"}));
    assert!(choices.options(&bad, "Cell").is_none());
    let mut cases = libraries();
    cases.get_mut(TAGS).unwrap()["TagTables"]["Signals"]["SimpleTags"] =
        json!({"inline.Run":{"DataType":"Bool"}});
    assert_eq!(
        StructureTags::read(SCREEN, &cases)
            .options(&def, "Cell")
            .unwrap(),
        ["Named"]
    );
    let mut cases = libraries();
    cases.insert(
        "source/A/Types/Duplicate.hmi.yml".into(),
        json!({"StructureTagTypes":{"drive":{"Members":{}}}}),
    );
    cases.get_mut(TAGS).unwrap()["TagTables"]["Signals"]["ArrayTags"] = json!({"INLINE":{}});
    assert!(
        StructureTags::read(SCREEN, &cases)
            .options(&def, "Cell")
            .unwrap()
            .is_empty()
    );
    let mut cases = libraries();
    cases.get_mut(TYPES).unwrap()["StructureTagTypes"]["StateType"]["Members"]["Code"] =
        json!({"StructureType":"Drive"});
    cases.get_mut(TAGS).unwrap()["TagTables"]["Signals"]["StructureTags"]["Inline"][".Run"]["ReadOnly"] =
        json!(true);
    assert!(
        StructureTags::read(SCREEN, &cases)
            .options(&def, "Cell")
            .unwrap()
            .is_empty()
    );
}

fn project() -> Result<(tempfile::TempDir, Project)> {
    let dir = tempfile::tempdir()?;
    let root = dir.path().canonicalize()?;
    let workspace = root.join("workspace");
    fs::create_dir_all(workspace.join("A/Screens"))?;
    fs::write(
        workspace.join(SCREEN),
        "#Version: 2.0
Screens:
  Scene:
    ObjectType: HmiScreen
    Width: 240
    Height: 120
    Layers:
      Main:
        ObjectType: HmiLayerPart
        Items:
          A:
            ObjectType: HmiFaceplateContainer
            ContainedType: Drive_V_1_0
            Width: 240
            Height: 120
",
    )?;
    for (name, data) in libraries() {
        let path = workspace.join(name.strip_prefix("source/").unwrap());
        fs::create_dir_all(path.parent().unwrap())?;
        fs::write(path, format!("#Version: 2.0\n{data}\n"))?;
    }
    let capture = root.join("capture");
    fs::create_dir_all(capture.join("Drive/v1.0"))?;
    fs::write(
        capture.join("Drive/v1.0/Drive.json"),
        definition().to_string(),
    )?;
    let mut registry = Registry::open_external(&root.join("store"))?;
    registry.add_reviewed(&registry.review_capture(&capture)?)?;
    let bundle = Workspace::read(&workspace)?.build_with_registry(&[], &[], Some(&registry))?;
    let doc = Document::from_files(bundle.files)?;
    let path = root.join("project.deifinu");
    create_from_document(&path, &doc, None)?;
    Ok((dir, Project::open(&path)?))
}

#[test]
fn reviewed_structure_binding_round_trips_and_rejects_stale_or_incompatible_inputs() -> Result<()> {
    let (_dir, project) = project()?;
    let request = |tag: &str| {
        json!({"screen":"Scene","operations":[{
            "op":"setFaceplateInterface","item":"A","layer":"Main","interfaceName":"Cell",
            "assignment":{"kind":"structureTag","tag":tag}
        }]})
    };
    let invalid = |project: &Project, tag: &str| -> Result<()> {
        let plan = batch::apply(project, &request(tag))?;
        assert!(plan.changes.is_empty());
        assert_eq!(
            plan.diagnostics[0]["code"],
            "faceplate_structure_unverified"
        );
        Ok(())
    };
    for tag in ["Wrong", "Other", "Inline.Run", "inline", "Missing"] {
        invalid(&project, tag)?;
    }
    let mut saved = project;
    for tag in ["Named", "Inline"] {
        let plan = batch::apply(&saved, &request(tag))?;
        assert!(plan.success(), "{:?}", plan.diagnostics);
        saved = saved.save(plan.changes)?;
        let screen = saved.screen("Scene")?;
        let view = saved.json(&screen.view_path)?;
        let node = &view["root"]["children"][0]["children"][0];
        assert_eq!(
            node["properties"][".CustomProperties"][".Cell"],
            json!({"ObjectType":"HmiFaceplateStructureTagProperty","Tag":tag})
        );
        let source = String::from_utf8(saved.read(&format!("source/{SCREEN}"))?)?;
        assert!(source.contains("ObjectType: HmiFaceplateInterfacePropertyCollection"));
    }
    let screen = saved.screen("Scene")?;
    let mut view = saved.json(&screen.view_path)?;
    view["root"]["children"][0]["children"][0]["faceplate"]["contentHash"] = json!("0".repeat(64));
    let stale = saved.save(Changes::from([(
        screen.view_path.clone(),
        Some(serde_json::to_vec(&view)?),
    )]))?;
    invalid(&stale, "Named")?;
    Ok(())
}
