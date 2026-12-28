use super::*;
use serde_json::json;

fn field(ui: &mut egui::Ui, name: &str, value: &mut Value) {
    ui.label(name);
    if value.is_string() {
        let mut input = text(value).to_owned();
        if ui.text_edit_singleline(&mut input).changed() {
            *value = json!(input);
        }
    } else {
        let mut n = number(value).unwrap_or_default() as i64;
        if ui.add(egui::DragValue::new(&mut n)).changed() {
            *value = json!(n);
        }
    }
    ui.end_row();
}

// Forms and the advanced JSON view both edit the same operation. The
// dry-run result is invalidated on every change in either view.
pub fn form(
    ui: &mut egui::Ui,
    input: &mut String,
    language: &str,
    doc: &Document,
    mut table: Option<&mut TagTable>,
) -> bool {
    if let Some(table) = table.as_mut() {
        table.conflict = false;
    }
    let Ok(mut value) = serde_json::from_str::<Value>(input) else {
        return false;
    };
    if array(&value["operations"]).len() != 1 {
        return false;
    }
    let original = value.clone();
    let op = &mut value["operations"][0];
    if op["op"] == "createTagTable" {
        section(ui, "New HMI tag table");
        ui.label("The filename sets the table name. Keep the .hmi.yml extension.");
        if let Some(Value::String(path)) = op.get_mut("path") {
            ui.add(egui::TextEdit::singleline(path).desired_width(f32::INFINITY));
        }
    } else if let Some(table) = table
        && op["path"] == table.path
        && matches!(
            text(&op["op"]),
            "upsertInternalTags" | "deleteInternalTag" | "renameInternalTag"
        )
    {
        table.fields(ui, op);
    } else if matches!(
        text(&op["op"]),
        "setEvent"
            | "setPropertyScript"
            | "setItemBinding"
            | "bindTag"
            | "createGlobalScript"
            | "setGlobalScript"
    ) {
        let screen = doc
            .screens
            .iter()
            .find(|s| s["sourcePath"] == original["screen"]);
        script_edit::fields(ui, op, doc, screen);
    } else {
        fields(ui, op, language);
    }
    if original != value {
        *input = serde_json::to_string_pretty(&value).unwrap();
        return true;
    }
    false
}

fn fields(ui: &mut egui::Ui, op: &mut Value, language: &str) {
    let operation = text(&op["op"]).to_owned();
    section(
        ui,
        match operation.as_str() {
            "addItem" => "Add object",
            "deleteItem" => "Delete object",
            "createScreen" => "Create screen",
            "moveItem" => "Move object",
            "moveItemBy" => "Move by offset",
            "resizeItem" => "Resize object",
            "setScreenProperties" => "Screen size",
            "setText" => "Edit text",
            "copyScreen" => "Copy screen",
            "renameScreen" => "Rename screen",
            "setFaceplateInterface" => "Review faceplate assignment",
            _ => return,
        },
    );
    egui::Grid::new("edit fields")
        .spacing([18., 8.])
        .show(ui, |ui| {
            if let Some(name) = op["item"].as_str() {
                ui.label("Object");
                ui.strong(name);
                ui.end_row();
            }
            if operation == "setFaceplateInterface" {
                let assignment = &op["assignment"];
                for (label, value) in [
                    ("Layer", &op["layer"]),
                    ("Interface", &op["interfaceName"]),
                    ("Type", &assignment["dataType"]),
                    ("Value", &assignment["value"]),
                    ("Tag", &assignment["tag"]),
                ] {
                    if !value.is_null() {
                        ui.label(label);
                        ui.monospace(deifinu::render::display(value));
                        ui.end_row();
                    }
                }
                if assignment["kind"] == "simple" && assignment["tag"].is_null() {
                    ui.label("Binding");
                    ui.label("Keep current binding");
                    ui.end_row();
                }
                return;
            }
            if operation == "addItem" {
                ui.label("Type");
                let mut selected = text(&op["type"]).to_owned();
                egui::ComboBox::from_id_salt("type")
                    .selected_text(&selected)
                    .show_ui(ui, |ui| {
                        for kind in [
                            "HmiRectangle",
                            "HmiCircle",
                            "HmiLine",
                            "HmiButton",
                            "HmiTextItem",
                            "HmiTextBox",
                            "HmiIOField",
                            "HmiSymbolicIOField",
                            "HmiGraphicView",
                            "HmiScreenWindow",
                            "HmiToggleSwitch",
                            "HmiBar",
                            "HmiSlider",
                            "HmiClock",
                        ] {
                            ui.selectable_value(&mut selected, kind.to_owned(), kind);
                        }
                    });
                if op["type"] != selected {
                    if matches!(
                        selected.as_str(),
                        "HmiButton" | "HmiTextItem" | "HmiTextBox"
                    ) {
                        if op["text"].is_null() {
                            op["text"] = json!({ (language): "Text" });
                        }
                    } else if let Some(fields) = op.as_object_mut() {
                        fields.remove("text");
                    }
                    op["type"] = json!(selected);
                }
                ui.end_row();
            }
            for (key, label) in [
                ("name", "Name"),
                ("width", "Width"),
                ("height", "Height"),
                ("left", "Left"),
                ("top", "Top"),
                ("dx", "Horizontal offset"),
                ("dy", "Vertical offset"),
                ("language", "Language"),
                ("text", "Text"),
            ] {
                if op.get(key).is_some_and(|v| v.is_number() || v.is_string()) {
                    field(ui, label, &mut op[key]);
                }
            }
            if let Some(translations) = op.get_mut("text").and_then(Value::as_object_mut) {
                for (language, value) in translations {
                    if value.is_string() {
                        field(ui, &format!("Text ({language})"), value);
                    }
                }
            }
        });
}

fn new_table(screen: Option<&Value>) -> Value {
    let dir = script_edit::device_dir(screen, "HMI tags");
    json!({"op":"createTagTable","path":format!("{dir}/Internal.hmi.yml")})
}

pub(super) fn tag_actions(
    ui: &mut egui::Ui,
    doc: &Document,
    screen: Option<&Value>,
) -> Option<Value> {
    let mut op = None;
    ui.menu_button("Internal tags", |ui| {
        if ui.button("New table…").clicked() {
            op = Some(new_table(screen));
            ui.close();
        }
        egui::ScrollArea::vertical()
            .max_height(280.)
            .show(ui, |ui| {
                for path in array(&doc.manifest["contents"]["resources"])
                    .iter()
                    .filter_map(Value::as_str)
                {
                    let key = path.to_lowercase();
                    if key.starts_with("source/")
                        && key.contains("/hmi tags/")
                        && key.ends_with(".hmi.yml")
                        && ui
                            .button(
                                path.trim_start_matches("source/")
                                    .trim_end_matches(".hmi.yml"),
                            )
                            .clicked()
                    {
                        op = Some(tag_op(path, None, "upsertInternalTags"));
                        ui.close();
                    }
                }
            });
    });
    op
}

pub(super) struct TagTable {
    path: String,
    tags: Vec<Value>,
    selected: Option<usize>,
    pub conflict: bool,
}

fn tag_op(path: &str, tag: Option<&Value>, action: &str) -> Value {
    let name = tag.map(|t| text(&t["name"])).unwrap_or_default();
    match action {
        "renameInternalTag" => json!({"op":action,"path":path,"name":name,"newName":name}),
        "deleteInternalTag" => json!({"op":action,"path":path,"name":name}),
        _ => {
            let row = if tag.is_some() {
                // Leave retained values out of the operation until edited. They may use
                // precise 64-bit literals, IEC notation or legacy StartValue fields.
                json!({"name":name})
            } else {
                json!({"name":"","dataType":"Bool"})
            };
            json!({"op":"upsertInternalTags","path":path,"rows":[row]})
        }
    }
}

impl TagTable {
    pub fn load(project: &Project, path: &str) -> Result<Self> {
        let catalog = project.inspect(None, Some("tags"))?;
        let source = path
            .strip_prefix("source/")
            .context("Expected a project tag table.")?;
        let tables = array(&catalog["tagTables"])
            .iter()
            .filter(|t| t["sourcePath"] == source)
            .collect::<Vec<_>>();
        let name = source
            .rsplit('/')
            .next()
            .unwrap_or("")
            .trim_end_matches(".hmi.yml");
        let table = if let [only] = &tables[..] {
            *only
        } else {
            tables
                .into_iter()
                .find(|t| t["name"] == name)
                .context("No unique table matches the selected filename.")?
        };
        let tags = array(&table["tags"])
            .iter()
            .filter(|t| {
                t["objectType"] == "HmiSimpleTag"
                    && ["address", "symbolicAddress", "plcTag", "connection"]
                        .iter()
                        .all(|k| t[*k].is_null())
            })
            .cloned()
            .collect();
        Ok(Self {
            path: path.to_owned(),
            tags,
            selected: None,
            conflict: false,
        })
    }

    fn fields(&mut self, ui: &mut egui::Ui, op: &mut Value) {
        section(ui, "Internal tags");
        ui.monospace(&self.path);
        let mut selected = self.selected;
        egui::ComboBox::from_id_salt("internal tags")
            .selected_text(
                selected
                    .map(|i| text(&self.tags[i]["name"]))
                    .unwrap_or("New tag"),
            )
            .width(260.)
            .show_ui(ui, |ui| {
                ui.selectable_value(&mut selected, None, "New tag");
                for (i, t) in self.tags.iter().enumerate() {
                    ui.selectable_value(&mut selected, Some(i), text(&t["name"]));
                }
            });
        let tag = selected.map(|i| &self.tags[i]);
        if self.selected != selected {
            self.selected = selected;
            *op = tag_op(&self.path, tag, "upsertInternalTags");
        }
        if tag.is_some() {
            ui.horizontal(|ui| {
                for (key, label) in [
                    ("upsertInternalTags", "Edit"),
                    ("renameInternalTag", "Rename"),
                    ("deleteInternalTag", "Delete"),
                ] {
                    if ui.selectable_label(op["op"] == key, label).clicked() && op["op"] != key {
                        *op = tag_op(&self.path, tag, key);
                    }
                }
            });
        }
        if op["op"] == "renameInternalTag" || op["op"] == "deleteInternalTag" {
            ui.strong(format!("Selected tag · {}", text(&op["name"])));
            if let Some(Value::String(name)) = op.get_mut("newName") {
                ui.horizontal(|ui| {
                    ui.label("New name");
                    ui.text_edit_singleline(name);
                });
            }
            ui.label("Only project-created tags can be renamed or deleted. Update existing references separately.");
            return;
        }
        let Some([row]) = op
            .get_mut("rows")
            .and_then(Value::as_array_mut)
            .map(Vec::as_mut_slice)
        else {
            ui.label("Edit multiple rows in the advanced batch.");
            return;
        };
        if !row.is_object() {
            return;
        }
        egui::Grid::new("tag fields").show(ui, |ui| {
            if tag.is_none() && row["name"].is_string() {
                field(ui, "Name", &mut row["name"]);
            }
            ui.label("Data type");
            let previous = tag.map(|t| text(&t["dataType"])).unwrap_or_default();
            egui::ComboBox::from_id_salt("data type")
                .selected_text(row["dataType"].as_str().unwrap_or(previous))
                .show_ui(ui, |ui| {
                    for kind in [
                        "Bool", "Byte", "SInt", "USInt", "Word", "Int", "UInt", "DWord", "DInt",
                        "UDInt", "LWord", "LInt", "ULInt", "Real", "LReal", "Char", "WChar",
                        "String", "WString",
                    ] {
                        if ui
                            .selectable_label(
                                row["dataType"].as_str().unwrap_or(previous) == kind,
                                kind,
                            )
                            .clicked()
                        {
                            row["dataType"] = json!(kind);
                        }
                    }
                });
            ui.end_row();
            ui.label("Initial value");
            let before = tag.map(|t| text(&t["startValue"])).unwrap_or_default();
            let mut initial = row
                .get("initialValue")
                .map(text)
                .unwrap_or(before)
                .to_owned();
            if ui.text_edit_singleline(&mut initial).changed() {
                row["initialValue"] = if initial.is_empty() {
                    Value::Null
                } else {
                    json!(initial)
                };
            }
            ui.end_row();
        });
        if let Some(tag) = tag {
            self.conflict = row["name"] != tag["name"];
        } else {
            let name = text(&row["name"]).to_lowercase();
            self.conflict = self
                .tags
                .iter()
                .any(|t| text(&t["name"]).to_lowercase() == name);
        }
        if self.conflict {
            ui.label("Select the existing tag from the list to edit it, or use a unique new name.");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use deifinu::{batch, editor};

    fn save(project: &Project, op: Value) -> Result<Project> {
        let preview = batch::apply(project, &json!({"screen":"Main","operations":[op]}))?;
        assert!(preview.success(), "{:?}", preview.diagnostics);
        project.save(preview.changes)
    }

    #[test]
    fn internal_tag_created_by_the_form_can_be_bound_to_an_event() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?.join("Form.deifinu");
        editor::create(&root, None)?;
        let project = Project::open(&root)?;
        let project = save(
            &project,
            json!({"op":"createScreen","name":"Main","width":800,"height":480}),
        )?;
        let project = save(
            &project,
            json!({"op":"addItem","type":"HmiRectangle","name":"Box"}),
        )?;
        let doc = Document::from_project(&project)?;
        let table = new_table(doc.screens.first());
        let path = text(&table["path"]);
        let project = save(&project, table.clone())?;
        assert!(TagTable::load(&project, path)?.tags.is_empty());
        let mut op = tag_op(path, None, "upsertInternalTags");
        op["rows"][0]["name"] = json!("Running");
        op["rows"][0]["initialValue"] = json!("False");
        let project = save(&project, op)?;
        let doc = Document::from_project(&project)?;
        assert_eq!(doc.start["Running"], false);
        let tag = &TagTable::load(&project, path)?.tags[0];
        let mut update = tag_op(path, Some(tag), "upsertInternalTags");
        update["rows"][0]["initialValue"] = json!("True");
        let project = save(&project, update)?;
        assert_eq!(Document::from_project(&project)?.start["Running"], true);
        let event = json!({"op":"setEvent","item":"Box","event":"Tapped",
            "action":{"kind":"setTag","tag":"Running","value":false}});
        let project = save(&project, event)?;
        let doc = Document::from_project(&project)?;
        assert!(
            doc.files
                .iter()
                .any(|(path, data)| path.ends_with("VirtualEventModule.hmi.js")
                    && String::from_utf8_lossy(data).contains(r#"SetTagValue("Running", false)"#))
        );
        // Undo the event before removing its tag.
        editor::undo(&root)?;
        let project = Project::open(&root)?;
        let mut rename = tag_op(path, Some(tag), "renameInternalTag");
        rename["newName"] = json!("Switched");
        let project = save(&project, rename)?;
        let renamed = &TagTable::load(&project, path)?.tags[0];
        assert_eq!(renamed["name"], "Switched");
        let project = save(&project, tag_op(path, Some(renamed), "deleteInternalTag"))?;
        assert!(TagTable::load(&project, path)?.tags.is_empty());
        Ok(())
    }
}
