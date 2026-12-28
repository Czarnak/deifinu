//! Screen and tag table destinations are project-relative identifiers only.
//! The existing batch validator owns path rules, source checks and writes.
use super::*;
use deifinu::{edits::file_stem, render::argb};
use std::collections::BTreeSet;

fn dirs(doc: &Document, tags: bool, copy: Option<&str>) -> BTreeSet<String> {
    let mut dirs = BTreeSet::new();
    let roots = doc
        .screens
        .iter()
        .filter_map(|s| s["sourcePath"].as_str())
        .chain(
            array(&doc.manifest["contents"]["resources"])
                .iter()
                .filter_map(|v| v.as_str()?.strip_prefix("source/")),
        );
    for path in roots {
        let mut parts = Vec::new();
        for part in path.split('/') {
            if ["Screens", "Scripts", "HMI tags"]
                .iter()
                .any(|key| key.eq_ignore_ascii_case(part))
            {
                let section = if tags { "HMI tags" } else { "Screens" };
                parts.push(if part.eq_ignore_ascii_case(section) {
                    part
                } else {
                    section
                });
                let prefix = if tags { "source/" } else { "" };
                let root = format!("{prefix}{}", parts.join("/"));
                if copy.is_some_and(|source| {
                    !source
                        .to_lowercase()
                        .starts_with(&format!("{}/", root.to_lowercase()))
                }) {
                    break;
                }
                dirs.insert(root);
                if part.eq_ignore_ascii_case(section)
                    && let Some((folder, _)) = path.rsplit_once('/')
                {
                    dirs.insert(format!("{prefix}{folder}"));
                }
                break;
            }
            parts.push(part);
        }
    }
    dirs
}

fn directory(
    ui: &mut egui::Ui,
    choices: BTreeSet<String>,
    value: &mut String,
    automatic: &str,
) -> bool {
    let mut changed = false;
    ui.horizontal_wrapped(|ui| {
        ui.label("Project directory");
        if !choices.is_empty() {
            egui::ComboBox::from_id_salt("destinations")
                .selected_text("Choose…")
                .show_ui(ui, |ui| {
                    for choice in choices {
                        changed |= ui.selectable_value(value, choice.clone(), choice).changed();
                    }
                });
        }
        changed |= ui
            .add(
                egui::TextEdit::singleline(value)
                    .hint_text(automatic)
                    .desired_width(270.),
            )
            .changed();
    });
    changed
}

fn table(ui: &mut egui::Ui, doc: &Document, op: &mut Value) {
    section(ui, "New HMI tag table");
    let Some(path) = op.get_mut("path").and_then(|v| match v {
        Value::String(p) => Some(p),
        _ => None,
    }) else {
        return;
    };
    let Some((folder, stem)) = path
        .strip_suffix(".hmi.yml")
        .and_then(|s| s.rsplit_once('/'))
    else {
        ui.label("Enter the project path including the .hmi.yml extension.");
        ui.text_edit_singleline(path);
        return;
    };
    let (mut folder, mut stem) = (folder.to_string(), stem.to_string());
    let name_changed = ui
        .horizontal(|ui| {
            ui.label("Table name");
            ui.text_edit_singleline(&mut stem).changed()
        })
        .inner;
    let folder_changed = directory(
        ui,
        dirs(doc, true, None),
        &mut folder,
        "source/Device/HMI tags",
    );
    if (name_changed || folder_changed) && !stem.contains(['/', '\\']) {
        *path = format!("{folder}/{stem}.hmi.yml");
    }
    if let Some(message) = file_stem(&stem) {
        ui.colored_label(ui.visuals().warn_fg_color, message);
    }
    ui.monospace(path.as_str());
}

fn dimensions(ui: &mut egui::Ui, op: &mut Value, screen: Option<&Value>) {
    let mut size = [0i64; 2];
    ui.horizontal_wrapped(|ui| {
        for (i, key, label) in [(0, "width", "Width"), (1, "height", "Height")] {
            let current = screen.and_then(|s| number(&s[key]));
            let mut px = number(&op[key]).or(current).unwrap_or_default() as i64;
            ui.label(label);
            if ui
                .add(
                    egui::DragValue::new(&mut px)
                        .range(1..=i32::MAX as i64)
                        .clamp_existing_to_range(false)
                        .suffix(" px"),
                )
                .changed()
            {
                op[key] = json!(px);
            }
            size[i] = px;
        }
    });
    if size.iter().any(|&v| v > 16384) || size[0].saturating_mul(size[1]) > 16_777_216 {
        ui.colored_label(
            ui.visuals().warn_fg_color,
            "This size exceeds the desktop preview limit.",
        );
    }
}

fn background(ui: &mut egui::Ui, op: &mut Value, screen: &Value) {
    let source = &screen["root"]["properties"]["BackColor"];
    let mut value = op.get("background").cloned().unwrap_or_else(|| {
        json!(format!(
            "#{:08X}",
            argb(source).unwrap_or(0xffffffff).rotate_left(8)
        ))
    });
    let prior = value.clone();
    ui.label("Background");
    properties::color_field(ui, &mut value);
    if value != prior {
        op["background"] = value;
    }
    if op.get("background").is_some() && ui.small_button("Keep current background").clicked() {
        op.as_object_mut().unwrap().shift_remove("background");
    }
}

pub(super) fn fields(ui: &mut egui::Ui, doc: &Document, source: &Value, op: &mut Value) {
    let action = text(&op["op"]).to_owned();
    section(
        ui,
        match action.as_str() {
            "createTagTable" => return table(ui, doc, op),
            "createScreen" => "Create screen",
            "copyScreen" => "Copy screen",
            "renameScreen" => "Rename screen",
            "deleteScreen" => "Delete draft screen",
            _ => "Screen settings",
        },
    );
    if action == "setScreenProperties" {
        let screen = doc.screens.iter().find(|s| s["sourcePath"] == *source);
        dimensions(ui, op, screen);
        if let Some(screen) = screen {
            background(ui, op, screen);
        }
        return;
    }
    if let Some(path) = op["screen"].as_str() {
        ui.monospace(path);
    }
    if action == "deleteScreen" {
        ui.label("Check the files to remove before applying. Only screens created in this project can be deleted.");
        return;
    }
    if let Some(Value::String(name)) = op.get_mut("name") {
        ui.horizontal(|ui| {
            ui.label("Screen name");
            ui.text_edit_singleline(name);
        });
        if let Some(message) = file_stem(name) {
            ui.colored_label(ui.visuals().warn_fg_color, message);
        }
    }
    if action == "renameScreen" {
        ui.small(
            "Only draft screens can be renamed. Resolve references to the original name first.",
        );
        return;
    }
    if action == "createScreen" {
        dimensions(ui, op, None);
    }
    let copy = op["screen"].as_str();
    let options = dirs(doc, false, copy);
    let mut folder = text(&op["directory"]).to_owned();
    let fallback = copy
        .and_then(|s| s.rsplit_once('/').map(|p| p.0))
        .unwrap_or("Automatic");
    if directory(ui, options, &mut folder, fallback) {
        if folder.is_empty() {
            op.as_object_mut().unwrap().shift_remove("directory");
        } else {
            op["directory"] = json!(folder);
        }
    }
    ui.small(if action == "copyScreen" {
        "Copies stay on the original device."
    } else {
        "Choose a Screens folder when the project has more than one device."
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use deifinu::{batch, editor};

    #[test]
    fn screen_and_tag_paths_distinguish_devices_and_relative_roots() {
        let doc = Document {
            screens: vec![
                json!({"sourcePath":"Line/One/Screens/Nested/Panel.screen.hmi.yml"}),
                json!({"sourcePath":"Line/Two/Screens/Home.screen.hmi.yml"}),
            ],
            manifest: json!({"contents":{"resources":["source/Line/One/HMI tags/Run/States.hmi.yml","source/Line/Three/Scripts/Core.hmi.yml"]}}),
            ..Default::default()
        };
        let choices = dirs(&doc, false, Some("Line/One/Screens/Panel.screen.hmi.yml"));
        assert_eq!(
            choices,
            BTreeSet::from(["Line/One/Screens".into(), "Line/One/Screens/Nested".into()])
        );
        assert!(dirs(&doc, false, None).contains("Line/Three/Screens"));
        let tags = dirs(&doc, true, None);
        assert!(
            tags.contains("source/Line/One/HMI tags/Run")
                && tags.contains("source/Line/Two/HMI tags")
        );
    }

    #[test]
    fn settings_leave_omissions_untouched_and_preserve_color_alpha() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?.join("Form.deifinu");
        editor::create(&root, None)?;
        let p = Project::open(&root)?;
        let create = json!({"operations":[{"op":"createScreen","directory":"Line/Two/Screens","name":"Panel","width":400,"height":200}]});
        let p = p.save(batch::apply(&p, &create)?.changes)?;
        let doc = Document::from_project(&p)?;
        let screen = &doc.screens[0];
        let ctx = egui::Context::default();
        for mut op in [
            json!({"op":"setScreenProperties","width":600}),
            json!({"op":"setScreenProperties","background":"#0a1f2b77"}),
        ] {
            let before = op.clone();
            ctx.run_ui(Default::default(), |ui| {
                egui::CentralPanel::default()
                    .show(ui, |ui| fields(ui, &doc, &screen["sourcePath"], &mut op));
            })
            .drop_without_applying_deltas();
            assert_eq!(op, before);
            let plan = batch::apply(
                &p,
                &json!({"screen":screen["sourcePath"],"operations":[op]}),
            )?;
            assert!(plan.success(), "{:?}", plan.diagnostics);
            let next = Document::from_project(&p.stage(plan.changes)?)?;
            let changed = &next.screens[0];
            if before.get("background").is_some() {
                assert_eq!(
                    argb(&changed["root"]["properties"]["BackColor"]),
                    Some(0x770a1f2b)
                );
                assert_eq!(number(&changed["width"]), Some(400.));
            } else {
                assert_eq!(number(&changed["width"]), Some(600.));
                assert_eq!(
                    changed["root"]["properties"]["BackColor"],
                    screen["root"]["properties"]["BackColor"]
                );
            }
        }
        Ok(())
    }
}
