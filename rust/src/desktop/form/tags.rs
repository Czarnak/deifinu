//! Use the same scalar-preserving YAML parser and table selection as the
//! edit engine. Coercing IEC values or 64-bit integers to f64 loses data.
use super::*;
use anyhow::ensure;
use deifinu::edits::read_source;
use std::collections::BTreeSet;

const GROUPS: [&str; 3] = ["SimpleTags", "ArrayTags", "StructureTags"];

fn rows(path: &str, bytes: &[u8]) -> Result<Vec<Value>> {
    let doc = read_source(std::str::from_utf8(bytes)?)?;
    let table = if let Some(tables) = doc["TagTables"].as_object() {
        let stem = path
            .rsplit('/')
            .next()
            .unwrap_or("")
            .trim_end_matches(".hmi.yml");
        if tables.len() == 1 {
            tables.values().next().unwrap()
        } else {
            tables
                .get(stem)
                .context("No unique table matches the selected filename.")?
        }
    } else {
        ensure!(
            GROUPS.iter().any(|g| doc.get(*g).is_some()),
            "No tag table found in this file."
        );
        &doc
    };
    let mut result = Vec::new();
    for group in GROUPS {
        for (name, row) in table[group].as_object().into_iter().flatten() {
            let internal = group == "SimpleTags"
                && row["ObjectType"] == "HmiSimpleTag"
                && ["Connection", "Address", "SymbolicAddress", "PlcTag"]
                    .iter()
                    .all(|k| row.get(*k).is_none_or(|v| v == ""));
            result.push(json!({"name":name,"readOnly":!internal,
                "dataType":row.get("DataType").or_else(||row.get("StructureType")),
                "startValue":row.get("InitialValue").or_else(||row.get("StartValue")),
                "comment":row.get("Comment").and_then(Value::as_str)
            }));
        }
    }
    Ok(result)
}

pub(super) fn load(project: &Project, path: &str) -> Result<TagTable> {
    ensure!(
        path.starts_with("source/") && path.to_ascii_lowercase().contains("/hmi tags/"),
        "Expected a project tag table."
    );
    let mut tags = rows(path, &project.read(path)?)?;
    let baseline = format!(".editor/baseline/{path}");
    if project.files().contains_key(&baseline) {
        let names = rows(path, &project.read(&baseline)?)?
            .iter()
            .map(|t| text(&t["name"]).to_lowercase())
            .collect::<BTreeSet<_>>();
        for row in &mut tags {
            row["captured"] = json!(names.contains(&text(&row["name"]).to_lowercase()));
        }
    }
    Ok(TagTable {
        path: path.to_owned(),
        tags,
        selected: None,
        conflict: false,
        query: String::new(),
        paste: None,
    })
}

pub(super) fn choose(ui: &mut egui::Ui, table: &mut TagTable, op: &mut Value) {
    let mut selected = table.selected;
    ui.horizontal_wrapped(|ui| {
        ui.add(
            egui::TextEdit::singleline(&mut table.query)
                .desired_width(168.)
                .hint_text("Filter name or type…"),
        );
        let query = table.query.to_lowercase();
        let name = selected
            .map(|i| text(&table.tags[i]["name"]))
            .unwrap_or("New tag");
        egui::ComboBox::from_id_salt("internal tags")
            .selected_text(name)
            .width(300.)
            .show_ui(ui, |ui| {
                ui.selectable_value(&mut selected, None, "New tag");
                for (i, t) in table.tags.iter().enumerate() {
                    let name = text(&t["name"]);
                    let kind = text(&t["dataType"]);
                    if !(name.to_lowercase().contains(&query)
                        || kind.to_lowercase().contains(&query))
                    {
                        continue;
                    }
                    let status = if t["readOnly"] == true {
                        " · Read only"
                    } else if t["captured"] == true {
                        " · TIA"
                    } else {
                        ""
                    };
                    ui.add_enabled_ui(t["readOnly"] != true, |ui| {
                        ui.selectable_value(
                            &mut selected,
                            Some(i),
                            format!("{name} · {kind}{status}"),
                        )
                        .on_hover_text(text(&t["comment"]));
                    });
                }
            });
    });
    if table.selected != selected {
        table.selected = selected;
        *op = tag_op(
            &table.path,
            selected.map(|i| &table.tags[i]),
            "upsertInternalTags",
        );
    }
}

pub(super) fn scalar(
    ui: &mut egui::Ui,
    row: &mut Value,
    tag: Option<&Value>,
    field: &str,
    label: &str,
) {
    ui.label(label);
    let source = if field == "initialValue" {
        "startValue"
    } else {
        field
    };
    let prior = tag.and_then(|t| t[source].as_str()).unwrap_or_default();
    let mut value = row.get(field).map(text).unwrap_or(prior).to_owned();
    if ui
        .add(
            egui::TextEdit::multiline(&mut value)
                .desired_rows(1)
                .desired_width(320.),
        )
        .changed()
    {
        if value == prior {
            row.as_object_mut().unwrap().shift_remove(field);
        } else if value.is_empty() {
            row[field] = Value::Null;
        } else {
            row[field] = json!(value);
        }
    }
    ui.end_row();
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn retained_spelling_and_connection_metadata_control_tag_editor() -> Result<()> {
        let source=b"#Version: 2.0\nTagTables:\n  States:\n    SimpleTags:\n      Local:\n        ObjectType: HmiSimpleTag\n        DataType: WString\n        StartValue: True\n        Comment: 001\n        Connection: ''\n      Remote:\n        ObjectType: HmiSimpleTag\n        PlcTag: In\n    ArrayTags:\n      Items: {}\n";
        let tags = rows("States.hmi.yml", source)?;
        assert_eq!(tags[0]["comment"], "001");
        assert_eq!(tags[0]["startValue"], "True");
        assert_eq!(tags[0]["readOnly"], false);
        assert!(tags[1..].iter().all(|t| t["readOnly"] == true));
        Ok(())
    }
}
