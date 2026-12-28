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
pub fn form(ui: &mut egui::Ui, input: &mut String, language: &str) -> bool {
    let Ok(mut value) = serde_json::from_str::<Value>(input) else {
        return false;
    };
    if array(&value["operations"]).len() != 1 {
        return false;
    }
    let original = value.clone();
    let op = &mut value["operations"][0];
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
            _ => return false,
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
    if original != value {
        *input = serde_json::to_string_pretty(&value).unwrap();
        return true;
    }
    false
}
