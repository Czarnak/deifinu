//! Draft a single interface assignment for the regular batch review dialog.
//! The compiled definition and nested placements are always read-only.
use super::*;
use deifinu::editor::StructureTags;

struct Port<'a> {
    name: &'a str,
    data_type: &'a str,
    tag: bool,
    structured: bool,
    default: &'a Value,
}

fn pinned<'a>(doc: &'a Document, node: &Value) -> Option<&'a Value> {
    let pin = &node["faceplate"];
    let token = node["faceplateType"].as_str()?;
    if pin["status"] != "resolved" || node["properties"]["ContainedType"] != token {
        return None;
    }
    let mut candidates = array(&doc.manifest["contents"]["faceplates"])
        .iter()
        .filter(|entry| entry["containedType"] == token);
    let entry = candidates.next()?;
    let hash = entry["contentHash"].as_str()?;
    if candidates.next().is_some()
        || entry["path"] != pin["path"]
        || hash.len() != 64
        || !hash.bytes().all(|b| b.is_ascii_hexdigit())
        || !hash.eq_ignore_ascii_case(pin["contentHash"].as_str()?)
    {
        return None;
    }
    let def = doc.definitions.get(entry["path"].as_str()?)?;
    let compiled = format!(
        "{}_V_{}",
        def["type"].as_str()?,
        def["version"].as_str()?.replace('.', "_")
    );
    (token == compiled
        && def["compiledName"] == token
        && entry["type"] == def["type"]
        && entry["version"] == def["version"])
        .then_some(def)
}

fn ports(def: &Value) -> Vec<Port<'_>> {
    let entries = array(&def["interface"]);
    let mut names = BTreeMap::new();
    for member in entries {
        *names
            .entry(text(&member["name"]).to_ascii_lowercase())
            .or_insert(0) += 1;
    }
    entries
        .iter()
        .filter_map(|m| {
            let name = m["name"].as_str()?;
            if name.trim().is_empty()
                || names[&name.to_ascii_lowercase()] != 1
                || m.get("isArray").is_some_and(|v| v != false)
            {
                return None;
            }
            let structured = m["tagPropertyType"] == "ComplexTag";
            let tag = match text(&m["$type"]) {
                "VCS20FaceplateTagProperty"
                    if m["tagPropertyType"] == "SimpleTag" || structured =>
                {
                    true
                }
                "VCS20FaceplateProperty" if m["tagPropertyType"].is_null() => false,
                _ => return None,
            };
            let ty = if tag {
                m["tagType"].as_str()?
            } else {
                m["typeSpecifier"]
                    .as_str()
                    .or_else(|| m["dataType"].as_str())?
            };
            let data_type = ty
                .split(',')
                .next()?
                .trim()
                .trim_start_matches("ChromDataType_");
            let supported = if structured {
                data_type == "Struct"
            } else if tag {
                matches!(
                    data_type.to_ascii_uppercase().as_str(),
                    "BOOL"
                        | "SINT"
                        | "USINT"
                        | "BYTE"
                        | "INT"
                        | "UINT"
                        | "WORD"
                        | "DINT"
                        | "UDINT"
                        | "DWORD"
                        | "LINT"
                        | "ULINT"
                        | "LWORD"
                        | "REAL"
                        | "LREAL"
                        | "CHAR"
                        | "WCHAR"
                        | "STRING"
                        | "WSTRING"
                        | "COLOR"
                )
            } else {
                matches!(data_type, "Bool" | "Int" | "Color")
            };
            supported.then_some(Port {
                name,
                data_type,
                tag,
                structured,
                default: &m["defaultValue"],
            })
        })
        .collect()
}

fn device(path: &str, section: &str) -> Option<String> {
    let mut parts = vec![];
    for part in path.strip_prefix("source/").unwrap_or(path).split('/') {
        if part.eq_ignore_ascii_case(section) {
            return Some(parts.join("/").to_lowercase());
        }
        parts.push(part);
    }
    None
}

fn compatible<'a>(doc: &'a Document, screen: &Value, kind: &str) -> Vec<&'a str> {
    let Some(owner) = device(text(&screen["sourcePath"]), "screens") else {
        return vec![];
    };
    let mut choices = BTreeMap::new();
    for (path, lib) in &doc.libraries {
        if device(path, "hmi tags").as_ref() != Some(&owner) {
            continue;
        }
        for table in lib["TagTables"]
            .as_object()
            .into_iter()
            .flat_map(|m| m.values())
        {
            for (name, tag) in table["SimpleTags"].as_object().into_iter().flatten() {
                let valid = !name.is_empty() && text(&tag["DataType"]).eq_ignore_ascii_case(kind);
                choices
                    .entry(name.to_ascii_lowercase())
                    .and_modify(|v| *v = None)
                    .or_insert(valid.then_some(name.as_str()));
            }
        }
    }
    choices.into_values().flatten().collect()
}

#[derive(Clone)]
struct Draft {
    value: Value,
    tag: String,
}

impl Port<'_> {
    fn initial(&self, node: &Value) -> Draft {
        let current = &node["properties"][".CustomProperties"][format!(".{}", self.name)];
        let value = current
            .get("Value")
            .or_else(|| {
                current
                    .as_object()?
                    .iter()
                    .find(|(k, _)| k.starts_with("Value AS "))
                    .map(|(_, v)| v)
            })
            .unwrap_or(self.default);
        let value = match self.data_type {
            "Bool" => {
                json!(*value == true || text(value).eq_ignore_ascii_case("true") || *value == 1)
            }
            "Int" => json!(number(value).unwrap_or_default() as i16),
            "Color" => json!(if value.is_null() {
                "0xFF000000".into()
            } else {
                display(value)
            }),
            _ => Value::Null,
        };
        let tag = if self.tag { text(&current["Tag"]) } else { "" };
        Draft {
            value,
            tag: tag.to_owned(),
        }
    }

    fn op(&self, node: &Value, draft: &Draft) -> Value {
        let mut assignment = if self.structured {
            json!({"kind":"structureTag"})
        } else if self.tag {
            json!({"kind":"tag"})
        } else {
            json!({"kind":"simple","dataType":self.data_type,"value":draft.value})
        };
        if !draft.tag.is_empty() {
            assignment["tag"] = json!(draft.tag);
        }
        json!({"op":"setFaceplateInterface","item":node["name"],"interfaceName":self.name,
            "assignment":assignment})
    }

    fn form(
        &self,
        ui: &mut egui::Ui,
        doc: &Document,
        screen: &Value,
        node: &Value,
        structures: Option<&[String]>,
    ) -> Option<Value> {
        let id = ui.scope_id().with((
            "port",
            self.name,
            text(&screen["sourcePath"]),
            text(&node["id"]),
            text(&node["name"]),
            display(&node["faceplate"]["contentHash"]),
            display(&node["properties"][".CustomProperties"][format!(".{}", self.name)]),
        ));
        let mut draft = ui
            .data(|d| d.get_temp::<Draft>(id))
            .unwrap_or_else(|| self.initial(node));
        let mut valid = true;
        if !self.tag {
            ui.horizontal(|ui| {
                ui.label("Value");
                if let Value::Number(n) = &mut draft.value {
                    let mut i = n.as_i64().unwrap_or_default();
                    if ui
                        .add(egui::DragValue::new(&mut i).range(-32768..=32767))
                        .changed()
                    {
                        draft.value = json!(i);
                    }
                } else {
                    tag_input(ui, &mut draft.value);
                }
            });
            if self.data_type == "Color" {
                ui.small("Use #RRGGBB or 0xAARRGGBB.");
            }
        }
        if self.tag || self.data_type != "Color" {
            let options = if self.structured {
                let Some(tags) = structures else {
                    ui.small("The captured member tree is missing, protected or unsupported.");
                    return None;
                };
                ui.small("Offline assignment only. Structure inputs are unavailable for simulator writes.");
                tags.iter().map(String::as_str).collect()
            } else {
                compatible(doc, screen, self.data_type)
            };
            let name = &draft.tag;
            let placeholder = if self.tag {
                "Choose a tag"
            } else {
                "Keep current binding"
            };
            egui::ComboBox::from_id_salt(id)
                .width(ui.available_width())
                .selected_text(if name.is_empty() { placeholder } else { name })
                .show_ui(ui, |ui| {
                    if !self.tag {
                        ui.selectable_value(&mut draft.tag, String::new(), placeholder);
                    }
                    for tag in &options {
                        ui.selectable_value(&mut draft.tag, (*tag).to_owned(), *tag);
                    }
                });
            valid = (!self.tag && draft.tag.is_empty()) || options.contains(&draft.tag.as_str());
            if !valid && options.is_empty() {
                ui.small("No compatible tag on this device.");
            }
        }
        let review = ui
            .add_enabled(valid, egui::Button::new("Review assignment…"))
            .clicked();
        let op = review.then(|| self.op(node, &draft));
        ui.data_mut(|d| d.insert_temp(id, draft));
        op
    }
}

pub(super) fn show(
    ui: &mut egui::Ui,
    doc: &Document,
    screen: &Value,
    node: &Value,
) -> Option<Value> {
    if node["objectType"] != "HmiFaceplateContainer" {
        return None;
    }
    let Some(def) = pinned(doc, node) else {
        ui.small("Interface editing needs a unique pinned definition.");
        return None;
    };
    let mut edit = None;
    ui.collapsing("Edit interface", |ui| {
        let ports = ports(def);
        if ports.is_empty() {
            ui.small("This interface has no editable members.");
        }
        let mut structures = None;
        for port in ports {
            ui.collapsing(format!("{} · {}", port.name, port.data_type), |ui| {
                let options = if port.structured {
                    let tags = structures.get_or_insert_with(|| {
                        StructureTags::read(text(&screen["sourcePath"]), &doc.libraries)
                    });
                    tags.options(def, port.name)
                } else {
                    None
                };
                if let Some(op) = port.form(ui, doc, screen, node, options) {
                    edit = Some(op);
                }
            });
        }
    });
    edit
}

#[cfg(test)]
mod tests {
    use super::*;
    use deifinu::{batch, editor};
    use std::fs;

    #[test]
    fn only_unique_scalar_ports_and_same_device_tags_are_selectable() {
        let def = json!({"interface":[
            {"$type":"VCS20FaceplateProperty","name":"Array","dataType":"Int","isArray":true},
            {"$type":"VCS20FaceplateProperty","name":"Color","typeSpecifier":"ChromDataType_Color, 0x7"},
            {"$type":"VCS20FaceplateProperty","name":"Twice","dataType":"Int"},
            {"$type":"VCS20FaceplateProperty","name":"Twice","dataType":"Int"},
            {"$type":"VCS20FaceplateTagProperty","name":"Bits","tagType":"Word","tagPropertyType":"SimpleTag"},
            {"$type":"VCS20FaceplateTagProperty","name":"Struct","tagType":"Int","tagPropertyType":"StructureTag"},
            {"$type":"VCS20FaceplateProperty","name":"Enabled","dataType":"Bool","defaultValue":true}
        ]});
        let members = ports(&def);
        assert_eq!(
            members.iter().map(|m| m.name).collect::<Vec<_>>(),
            ["Color", "Bits", "Enabled"]
        );
        let node =
            json!({"name":"Placed","properties":{".CustomProperties":{".Bits":{"Tag":"Actual"}}}});
        let op = |i: usize| members[i].op(&node, &members[i].initial(&node));
        assert_eq!(
            op(0)["assignment"],
            json!({"kind":"simple","dataType":"Color","value":"0xFF000000"})
        );
        assert_eq!(op(1)["assignment"], json!({"kind":"tag","tag":"Actual"}));
        assert_eq!(
            op(2)["assignment"],
            json!({"kind":"simple","dataType":"Bool","value":true})
        );
        let mut doc = Document::default();
        for (path, name) in [
            ("A/HMI tags/table.hmi.yml", "Actual"),
            ("B/HMI tags/t.hmi.yml", "Wrong"),
        ] {
            doc.libraries.insert(
                format!("source/{path}"),
                json!({"TagTables":{"T":{"SimpleTags":{
                    name:{"DataType":"Word"},"Other":{"DataType":"Int"}
                }}}}),
            );
        }
        let screen = json!({"sourcePath":"A/Screens/Scene.screen.hmi.yml"});
        assert_eq!(compatible(&doc, &screen, "Word"), ["Actual"]);
        doc.libraries.insert(
            "source/A/HMI tags/second.hmi.yml".into(),
            json!({"TagTables":{"T":{"SimpleTags":{"ACTUAL":{"DataType":"Word"}}}}}),
        );
        assert!(compatible(&doc, &screen, "Word").is_empty());
    }

    #[test]
    fn complex_tag_picker_emits_a_direct_assignment_only() {
        let def = json!({"interface":[{"name":"Cell","$type":"VCS20FaceplateTagProperty","tagPropertyType":"ComplexTag","tagType":"ChromDataType_Struct"}]});
        let member = ports(&def).remove(0);
        let node = json!({"name":"Pump","properties":{".CustomProperties":{".Cell":{"ObjectType":"HmiFaceplateStructureTagProperty","Tag":"Previous"}}}});
        let mut draft = member.initial(&node);
        assert!(member.structured);
        assert_eq!(draft.tag, "Previous");
        draft.tag = "Next".into();
        assert_eq!(
            member.op(&node, &draft),
            json!({"op":"setFaceplateInterface","item":"Pump","interfaceName":"Cell","assignment":{"kind":"structureTag","tag":"Next"}})
        );
        assert!(StructureTags::default().options(&def, "Cell").is_none());
    }

    #[test]
    fn assignment_from_a_pinned_placement_round_trips_through_the_batch_editor() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?.join("Test.deifinu");
        editor::create(&root, None)?;
        let path = "faceplates/Motor/definition.json";
        fs::create_dir_all(root.join("faceplates/Motor"))?;
        let def = json!({"type":"Motor","version":"1.0","compiledName":"Motor_V_1_0",
            "interface":[{"$type":"VCS20FaceplateProperty","name":"Speed","dataType":"Int"}],
            "interfaceEvents":[{"name":"Pulse","params":[{"name":"Code","typeSpecifier":"Int, 0x3","isArray":false}]}]});
        fs::write(root.join(path), def.to_string())?;
        let manifest = root.join("bundle.json");
        let mut bundle: Value = serde_json::from_slice(&fs::read(&manifest)?)?;
        bundle["contents"]["faceplates"] = json!([{"type":"Motor","version":"1.0","containedType":"Motor_V_1_0",
            "path":path,"files":[],"contentHash":"a959911802265481c7ec5e83ae68684c4753b1f1cd099e05fa27dfbadc2b3a40"}]);
        fs::write(manifest, bundle.to_string())?;
        let save = |input: Value| -> Result<()> {
            let project = Project::open(&root)?;
            let plan = batch::apply(&project, &input)?;
            assert!(plan.success(), "{:?}", plan.diagnostics);
            project.save(plan.changes)?;
            Ok(())
        };
        save(json!({"operations":[{"op":"createScreen","name":"Test","width":640,"height":360}]}))?;
        save(
            json!({"screen":"Test","operations":[{"op":"addItem","type":"HmiFaceplateContainer","name":"Placed",
            "set":{"ContainedType":"Motor_V_1_0","Width":160,"Height":100}}]}),
        )?;

        let mut desk = Desk::default();
        desk.open(&root)?;
        desk.refresh_scene()?;
        let screen = &desk.doc.screens[0];
        let node = nodes(screen)[0];
        let member = ports(pinned(&desk.doc, node).unwrap()).remove(0);
        let mut draft = member.initial(node);
        draft.value = json!(123);
        let mut op = member.op(node, &draft);
        op["layer"] = selection::layer(screen, node).unwrap()["name"].clone();
        desk.select_address(root_address(node));
        assert!(Inspection::from(&desk).unwrap().editable(&desk));
        save(json!({"screen":"Test","operations":[op]}))?;
        desk.open(&root)?;
        let node = nodes(&desk.doc.screens[0])[0];
        let member = ports(pinned(&desk.doc, node).unwrap()).remove(0);
        assert_eq!(member.initial(node).value, 123);
        let mut stale = node.clone();
        stale["faceplate"]["contentHash"] = json!("0".repeat(64));
        assert!(pinned(&desk.doc, &stale).is_none());
        let refs = desk.doc.manifest["contents"]["faceplates"]
            .as_array_mut()
            .unwrap();
        refs.push(refs[0].clone());
        assert!(pinned(&desk.doc, node).is_none());
        // Change an unrelated declaration. The port type still matches, so
        // only rechecking the captured content can reject this assignment.
        fs::write(
            root.join(path),
            def.to_string().replace("Int, 0x3", "String, 0xE"),
        )?;
        op["assignment"]["value"] = json!(456);
        let project = Project::open(&root)?;
        let error = batch::apply(&project, &json!({"screen":"Test","operations":[op]}))
            .err()
            .unwrap();
        assert_eq!(editor::error_code(&error), "stale_faceplate");
        Ok(())
    }
}
