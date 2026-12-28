//! Change only a placed container's static type. Project → Faceplate registry
//! owns external capture review. The batch validates the target again on disk.
use super::*;

pub(super) fn field(
    ui: &mut egui::Ui,
    doc: &Document,
    node: &Value,
    value: &mut Value,
    options: &[String],
) {
    let current = text(&node["properties"]["ContainedType"]);
    if !current.is_empty() {
        ui.label(format!("Current type · {current}"));
    }
    egui::ComboBox::from_id_salt("contained faceplate")
        .width(300.)
        .selected_text(if text(value).is_empty() {
            "Choose a captured type"
        } else {
            text(value)
        })
        .show_ui(ui, |ui| {
            for token in options {
                ui.selectable_value(value, json!(token), token);
            }
        });
    if current == text(value) {
        ui.weak("Choose a different type. To add one, close this editor and use Project → Faceplate registry…");
    } else if let Some(def) = target(doc, options, text(value)) {
        ui.label(format!(
            "{} interface members · {} events",
            array(&def["interface"]).len(),
            array(&def["interfaceEvents"]).len()
        ));
        ui.label("The object keeps its name, size and position.");
        ui.colored_label(
            ui.visuals().warn_fg_color,
            "Existing assignments and event handlers stay in place. Check them against the new interface.",
        );
    } else {
        ui.colored_label(
            ui.visuals().error_fg_color,
            "Choose a unique type captured in this project.",
        );
    }
}

fn target<'a>(doc: &'a Document, options: &[String], token: &str) -> Option<&'a Value> {
    if !options.iter().any(|t| t == token) {
        return None;
    }
    let entry = array(&doc.manifest["contents"]["faceplates"])
        .iter()
        .find(|e| e["containedType"] == token)?;
    doc.definitions.get(entry["path"].as_str()?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use deifinu::{batch, editor, registry::Registry};
    use std::fs;

    const FIRST: &str = "Drive_V_1_0";
    const SECOND: &str = "Drive_V_2_0";

    fn save(project: &Project, batch: Value) -> Result<Project> {
        let plan = batch::apply(project, &batch)?;
        assert!(plan.success(), "{:?}", plan.diagnostics);
        project.save(plan.changes)
    }

    #[test]
    fn swapping_a_placed_type_rechecks_the_pin_and_keeps_wiring_geometry_and_undo() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let path = root.join("Project.deifinu");
        editor::create(&path, None)?;
        let mut project = Project::open(&path)?;
        let capture = root.join("Capture");
        for (version, token, width) in [("1.0", FIRST, 80), ("2.0", SECOND, 160)] {
            let dir = capture.join("Drive").join(format!("v{version}"));
            fs::create_dir_all(&dir)?;
            let def = json!({"type":"Drive","version":version,"compiledName":token,
                "faceplate":{"properties":{"Width":width,"Height":60}},"screenItems":[],
                "interface":[{"$type":"VCS20FaceplateProperty","name":"Speed","dataType":"Int"}]});
            fs::write(dir.join("Drive.json"), def.to_string())?;
        }
        let mut registry = Registry::open(&root.join("Registry"))?;
        assert_eq!(registry.add(&capture)?["added"], 2);
        for token in [FIRST, SECOND] {
            project = project.prepare_embed(&registry, token)?.save(&project)?;
        }
        let project = save(
            &project,
            json!({"operations":[{"op":"createScreen","name":"Panel","width":640,"height":480}]}),
        )?;
        let project = save(
            &project,
            json!({"screen":"Panel","operations":[
            {"op":"addItem","type":"HmiFaceplateContainer","name":"Drive1","set":{"ContainedType":FIRST,"Width":99,"Height":88,"Left":20,"Top":30}},
            {"op":"setFaceplateInterface","item":"Drive1","interfaceName":"Speed","assignment":{"kind":"simple","dataType":"Int","value":12}}]}),
        )?;
        let doc = Document::from_project(&project)?;
        let screen = &doc.screens[0];
        let node = nodes(screen)[0];
        let spec = catalogue("HmiFaceplateContainer").unwrap();
        let prop = array(&spec["properties"])
            .iter()
            .find(|p| p["name"] == "ContainedType")
            .unwrap();
        assert!(single_editable(prop) && !editable(prop));
        let options = choices(&doc, screen, prop);
        assert_eq!(options, [FIRST, SECOND]);
        assert_eq!(target(&doc, &options, SECOND).unwrap()["version"], "2.0");
        let mut op = typed_operation(&doc, screen, node, spec, prop).unwrap();
        assert_eq!(
            op,
            json!({"op":"setTypedProperty","item":"Drive1","path":["ContainedType"],"value":FIRST})
        );
        op["value"] = json!(SECOND);
        let batch = json!({"screen":"Panel","operations":[op]});
        let plan = batch::apply(&project, &batch)?;
        assert!(plan.success(), "{:?}", plan.diagnostics);
        let before = project.revision();
        let next = project.stage(plan.changes.clone())?;
        let staged = Document::from_project(&next)?;
        let changed = nodes(&staged.screens[0])[0];
        let mut expected = node["properties"].clone();
        expected["ContainedType"] = json!(SECOND);
        assert_eq!(changed["properties"], expected);
        assert_eq!(changed["faceplateType"], SECOND);
        assert_eq!(changed["faceplate"]["status"], "resolved");
        let entry = array(&doc.manifest["contents"]["faceplates"])
            .iter()
            .find(|e| e["containedType"] == SECOND)
            .unwrap();
        assert_eq!(changed["faceplate"]["contentHash"], entry["contentHash"]);
        assert_eq!(changed["faceplate"]["path"], entry["path"]);
        assert_eq!(Project::open(&path)?.revision(), before);
        project.save(plan.changes)?;
        editor::undo(&path)?;
        assert_eq!(Project::open(&path)?.revision(), before);
        let file = path.join(text(&entry["path"]));
        let mut stale: Value = serde_json::from_slice(&fs::read(&file)?)?;
        stale["faceplate"]["properties"]["Width"] = json!(91);
        fs::write(&file, stale.to_string())?;
        let err = batch::apply(&Project::open(&path)?, &batch).err().unwrap();
        assert_eq!(editor::error_code(&err), "stale_faceplate");
        Ok(())
    }

    #[test]
    fn ambiguous_bound_and_explicitly_typed_placements_have_no_default_replacement() {
        let mut doc = Document::default();
        let def = json!({"type":"Drive","version":"2.0","compiledName":SECOND});
        let entry = json!({"type":"Drive","version":"2.0","containedType":SECOND,"path":"test","contentHash":"a".repeat(64)});
        doc.definitions.insert("test".into(), def);
        doc.manifest = json!({"contents":{"faceplates":[entry]}});
        let spec = catalogue("HmiFaceplateContainer").unwrap();
        let prop = array(&spec["properties"])
            .iter()
            .find(|p| p["name"] == "ContainedType")
            .unwrap();
        let op =
            |doc: &Document, node: &Value| typed_operation(doc, &Value::Null, node, spec, prop);
        let mut node = json!({"name":"Pump","properties":{"ContainedType":"Missing_V_1_0"}});
        assert_eq!(op(&doc, &node).unwrap()["value"], "Missing_V_1_0");
        node["properties"]["Dynamics"] = json!({"Binding":{"Property":".ContainedType"}});
        assert!(op(&doc, &node).is_err());
        node["properties"] = json!({"ContainedType AS String":FIRST});
        assert!(op(&doc, &node).is_err());
        node["properties"] = json!({"ContainedType":SECOND});
        assert!(op(&doc, &node).is_err());
        node["properties"] = json!({"ContainedType":FIRST});
        doc.manifest["contents"]["faceplates"] = json!([entry, entry]);
        assert!(op(&doc, &node).is_err());
    }
}
