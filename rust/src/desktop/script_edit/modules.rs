//! Module actions in the reviewed project draft. A path is a manifest key,
//! never a path to open. Only the batch engine can rewrite references.
use super::*;

fn local(project: &Project, path: &str) -> bool {
    let Some(stem) = path.strip_suffix(".hmi.yml") else {
        return false;
    };
    let meta = format!(".editor/baseline/{path}").to_lowercase();
    let script = format!(".editor/baseline/{stem}.hmi.js").to_lowercase();
    !project
        .files()
        .keys()
        .filter(|key| key.starts_with(".editor/baseline/"))
        .any(|key| {
            let key = key.to_lowercase();
            key == meta || key == script
        })
}

fn rename_function(path: &str, source: &str) -> Option<Value> {
    let (from, _) = syntax::exports(source).into_iter().next()?;
    Some(json!({"op":"renameGlobalFunction","path":path,"from":from,"to":""}))
}

fn rename_script(path: &str) -> Value {
    json!({"op":"renameGlobalScript","path":path,"name":""})
}

fn delete_script(path: &str) -> Value {
    json!({"op":"deleteGlobalScript","path":path})
}

pub(super) fn menu(
    ui: &mut egui::Ui,
    doc: &Document,
    project: &Project,
    no_drafts: bool,
) -> Option<Value> {
    let mut op = None;
    let id = ui.scope_id().with("module filter");
    let mut filter = ui.data(|d| d.get_temp::<String>(id)).unwrap_or_default();
    if ui
        .add(egui::TextEdit::singleline(&mut filter).hint_text("Filter modules"))
        .changed()
    {
        ui.data_mut(|d| d.insert_temp(id, filter.clone()));
    }
    let needle = filter.trim().to_lowercase();
    egui::ScrollArea::vertical()
        .max_height(280.)
        .show(ui, |ui| {
            for (path, source) in globals(doc) {
                let name = path
                    .trim_start_matches("source/")
                    .trim_end_matches(".hmi.yml");
                if !name.to_lowercase().contains(&needle) {
                    continue;
                }
                ui.menu_button(name, |ui| {
                    if ui.button("Edit source…").clicked() {
                        op = Some(json!({"op":"setGlobalScript","path":path,"source":source}));
                        ui.close();
                    }
                    if !no_drafts {
                        ui.label("Apply or discard script drafts before renaming or deleting.");
                        return;
                    }
                    if let Some(rename) = rename_function(path, source)
                        && ui.button("Rename function…").clicked()
                    {
                        op = Some(rename);
                        ui.close();
                    }
                    if !local(project, path) {
                        ui.small("Rename or delete this captured module in TIA.");
                        return;
                    }
                    if ui.button("Rename module…").clicked() {
                        op = Some(rename_script(path));
                        ui.close();
                    }
                    ui.menu_button("Delete local module…", |ui| {
                        ui.label(format!("Remove {name} and its source file?"));
                        if ui.button("Review deletion…").clicked() {
                            op = Some(delete_script(path));
                            ui.close();
                        }
                    });
                });
            }
        });
    op
}

pub(super) fn fields(ui: &mut egui::Ui, op: &mut Value, doc: &Document) {
    section(ui, "Global script");
    let Some((path, source)) = globals(doc).find(|(path, _)| op["path"] == *path) else {
        ui.label("The selected module is unavailable.");
        return;
    };
    ui.monospace(path);
    match text(&op["op"]) {
        "renameGlobalFunction" => {
            egui::ComboBox::from_label("Exported function")
                .selected_text(text(&op["from"]))
                .show_ui(ui, |ui| {
                    for (name, signature) in syntax::exports(source) {
                        ui.selectable_value(
                            &mut op["from"],
                            json!(name),
                            format!("{name}{signature}"),
                        );
                    }
                });
            ui.horizontal(|ui| input(ui, &mut op["to"], "New function name"));
        }
        "renameGlobalScript" => {
            ui.horizontal(|ui| input(ui, &mut op["name"], "New module name"));
            if let Some(problem) = deifinu::edits::file_stem(text(&op["name"])) {
                ui.colored_label(ui.visuals().warn_fg_color, problem);
            }
        }
        _ => {
            ui.colored_label(ui.visuals().warn_fg_color,"Applying this change removes the local module and its JavaScript source from the draft.");
            return;
        }
    }
    ui.small("Check changes to review updates to references in other scripts.");
}

#[cfg(test)]
mod tests {
    use super::*;
    use deifinu::{batch, editor};

    #[test]
    fn only_named_exports_of_local_functions_are_offered_for_rename() {
        let source = r#"
          export { start as run, stop };
          function start(speed) {}
          function stop() {}
          export function* steps(n) {}
          export async function direct() {}
          export default function hidden() {}
          export { run as other } from "Elsewhere";
          export const callback = () => {};
        "#;
        let names = syntax::exports(source);
        assert_eq!(
            names.keys().map(String::as_str).collect::<Vec<_>>(),
            ["direct", "run", "steps", "stop"]
        );
        assert_eq!(names["run"], "(speed)");
        assert!(rename_function("path", "export function broken() {").is_none());
    }

    fn save(project: &Project, operations: Value) -> Result<Project> {
        let result = batch::apply(project, &json!({"operations":operations}))?;
        assert!(result.success(), "{:?}", result.diagnostics);
        project.save(result.changes)
    }

    #[test]
    fn local_renames_follow_references_and_captured_packages_are_protected() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        let path = root.join("Panel.deifinu");
        editor::create(&path, None)?;
        let project = save(
            &Project::open(&path)?,
            json!([
                {"op":"createScreen","name":"Main","width":800,"height":480}
            ]),
        )?;
        let project = save(
            &project,
            json!([
                new_global(None),
                {"op":"createGlobalScript","name":"Caller","directory":"source/Scripts","source":"import * as shared from \"Shared\";\nexport function f() { return shared.example(); }\n"}
            ]),
        )?;
        let doc = Document::from_project(&project)?;
        let (path, source) = globals(&doc)
            .find(|(path, _)| path.ends_with("/Shared.hmi.yml"))
            .unwrap();
        assert!(local(&project, path));
        let copy = root.join("Captured.deifinu");
        editor::create_from_document(&copy, &doc, None)?;
        let captured = Project::open(&copy)?;
        assert!(!local(&captured, path));
        let mut rename = rename_function(path, source).unwrap();
        assert_eq!(rename["from"], "example");
        rename["to"] = json!("start");
        let project = save(&project, json!([rename]))?;
        let mut rename = rename_script(path);
        rename["name"] = json!("Core");
        let project = save(&project, json!([rename]))?;
        let doc = Document::from_project(&project)?;
        let (_, caller) = globals(&doc)
            .find(|(p, _)| p.ends_with("/Caller.hmi.yml"))
            .unwrap();
        assert!(
            caller.contains("Core") && caller.contains("shared.start()"),
            "{caller}"
        );
        let remove = delete_script("source/Scripts/Core.hmi.yml");
        let plan = batch::apply(&project, &json!({"operations":[remove]}))?;
        assert!(!plan.success() && plan.changes.is_empty());
        let project = save(
            &project,
            json!([delete_script("source/Scripts/Caller.hmi.yml")]),
        )?;
        let project = save(&project, json!([remove]))?;
        assert_eq!(globals(&Document::from_project(&project)?).count(), 0);
        Ok(())
    }
}
