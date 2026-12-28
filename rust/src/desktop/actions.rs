use super::*;
use anyhow::ensure;
use deifinu::{batch, bundle::write_new, editor, registry::Registry, vci};
use rfd::FileDialog;
use serde_json::json;

#[derive(Clone, Copy, PartialEq)]
pub enum Purpose {
    Open,
    Archive,
    Vci,
    Registry,
    Bundle,
    Project,
    Import,
    Scenario,
    Png,
}
impl Purpose {
    fn title(self) -> &'static str {
        match self {
            Self::Open => "Open bundle or project folder",
            Self::Archive => "Open ZIP bundle",
            Self::Vci => "Open VCI workspace",
            Self::Registry => "Use faceplate registry",
            Self::Bundle => "Export ZIP bundle",
            Self::Project => "Create project folder",
            Self::Import => "Select a VCI or bundle folder to copy",
            Self::Scenario => "Save scenario",
            Self::Png => "Export PNG",
        }
    }
}

pub struct Picker {
    purpose: Purpose,
    path: String,
    from: Option<PathBuf>,
}

pub struct WorkspaceSelection {
    workspace: vci::Workspace,
    catalog: Value,
    screens: Vec<String>,
    excluded: Vec<String>,
    dependencies: Vec<String>,
    registry: Option<Registry>,
}

pub struct Edit {
    input: String,
    preview: Option<batch::Plan>,
}

impl Desk {
    pub fn file_actions(&mut self, ui: &mut egui::Ui) {
        if primary(ui, "Open folder") {
            self.choose(Purpose::Open);
        }
        if ui.button("Open ZIP").clicked() {
            self.choose(Purpose::Archive);
        }
        if ui.button("VCI workspace").clicked() {
            self.choose(Purpose::Vci);
        }
        ui.menu_button("Project", |ui| {
            if ui.button("Create empty project…").clicked() {
                self.choose(Purpose::Project);
                ui.close();
            }
            if ui.button("Create from VCI or bundle…").clicked() {
                self.choose(Purpose::Import);
                ui.close();
            }
            ui.separator();
            ui.add_enabled_ui(self.project.is_some(), |ui| self.project_actions(ui));
        });
        if ui.button("Example").clicked() {
            let result = self.example();
            self.report(result);
        }
        if ui.button("System check").clicked() {
            self.report_details("System check", Ok(deifinu::doctor::doctor()));
        }
    }

    fn project_actions(&mut self, ui: &mut egui::Ui) {
        if ui.button("New screen…").clicked() {
            self.new_screen();
            ui.close();
        }
        if let Some(s) = self.doc.screens.get(self.screen) {
            if ui.button("Add object…").clicked() {
                let items = nodes(s);
                let names: std::collections::HashSet<_> = items
                    .iter()
                    .map(|item| text(&item["name"]).to_lowercase())
                    .collect();
                let mut index = 1;
                while names.contains(&format!("object_{index}")) {
                    index += 1;
                }
                self.edit_screen(json!({
                    "op": "addItem", "type": "HmiRectangle", "name": format!("Object_{index}")
                }));
                ui.close();
            } else if ui.button("Copy screen…").clicked() {
                let name = format!("{}Copy", text(&s["name"]));
                let op = json!({"op":"copyScreen","screen":s["sourcePath"],"name":name});
                self.start_edit(json!({"operations":[op]}));
                ui.close();
            } else if ui.button("Rename screen…").clicked() {
                let op = json!({"op":"renameScreen","screen":s["sourcePath"],"name":s["name"]});
                self.start_edit(json!({"operations":[op]}));
                ui.close();
            } else if ui.button("Screen size or batch…").clicked() {
                self.edit_screen(
                    json!({"op":"setScreenProperties","width":s["width"],"height":s["height"]}),
                );
                ui.close();
            }
        }
        if ui.button("Undo last save").clicked() {
            let result = self.undo();
            self.report(result);
            ui.close();
        }
        for label in ["Check project", "View changes"] {
            if ui.button(label).clicked() {
                if let Some(project) = &self.project {
                    let report = if label == "Check project" {
                        project.check(None)
                    } else {
                        project.diff(None)
                    };
                    self.report_details(label, report.map(Value::Array));
                }
                ui.close();
            }
        }
    }

    fn report_details(&mut self, title: &str, result: Result<Value>) {
        match result {
            Ok(data) => {
                self.details = Some((
                    title.to_owned(),
                    serde_json::to_string_pretty(&data).unwrap(),
                ))
            }
            Err(e) => self.error = Some(e.to_string()),
        }
    }

    pub fn choose(&mut self, purpose: Purpose) {
        self.path = Some(Picker {
            purpose,
            path: String::new(),
            from: None,
        });
    }

    fn execute(&mut self, picker: &Picker) -> Result<()> {
        let path = Path::new(&picker.path);
        ensure!(!picker.path.trim().is_empty(), "Select a path");
        match picker.purpose {
            Purpose::Open | Purpose::Archive => self.open(path)?,
            Purpose::Project => {
                editor::create(path, picker.from.as_deref())?;
                self.open(path)?;
            }
            Purpose::Import => {
                ensure!(path.is_dir(), "Choose a source folder");
                self.path = Some(Picker {
                    purpose: Purpose::Project,
                    path: String::new(),
                    from: Some(path.into()),
                });
            }
            Purpose::Png => {
                let screen = self
                    .doc
                    .screens
                    .get(self.screen)
                    .context("Choose a screen first")?;
                write_new(path, &self.simulation().render(screen)?.encode_png()?)?;
                self.status = "PNG exported".into();
            }
            Purpose::Scenario => {
                let name = path
                    .file_stem()
                    .and_then(|v| v.to_str())
                    .context("Choose a scenario name")?;
                self.doc.save_scenario(path, name, &self.inputs)?;
                self.status = "Scenario saved".into();
            }
            Purpose::Vci => {
                let workspace = vci::Workspace::read(path)?;
                let catalog = workspace.catalog();
                let screens = array(&catalog["screens"])
                    .iter()
                    .map(|s| text(&s["path"]).to_owned())
                    .collect();
                self.workspace = Some(WorkspaceSelection {
                    workspace,
                    catalog,
                    screens,
                    dependencies: vec![],
                    excluded: vec![],
                    registry: None,
                });
            }
            Purpose::Registry => {
                let selection = self.workspace.as_mut().context("Open a workspace")?;
                selection.registry = Some(Registry::open(path)?);
            }
            Purpose::Bundle => {
                let selection = self.workspace.as_ref().context("Open a workspace")?;
                selection.build()?.publish(path, true)?;
                self.status = "Bundle exported".into();
                self.workspace = None;
            }
        }
        Ok(())
    }

    pub fn new_screen(&mut self) {
        self.start_edit(
            json!({"operations":[{"op":"createScreen","name":"Main","width":800,"height":480}]}),
        );
    }
    pub fn edit_screen(&mut self, op: Value) {
        if let Some(screen) = self.doc.screens.get(self.screen) {
            self.start_edit(json!({"screen":screen["sourcePath"],"operations":[op]}));
        } else {
            self.new_screen();
        }
    }
    fn start_edit(&mut self, value: Value) {
        self.edit = Some(Edit {
            input: serde_json::to_string_pretty(&value).unwrap(),
            preview: None,
        });
    }

    fn save(&mut self, plan: batch::Plan) -> Result<()> {
        let project = self.project.as_ref().context("Open an editable project")?;
        let index = self.screen;
        let count = project.screens().len();
        let language = self.language.clone();
        let saved = project.save(plan.changes)?;
        let document = Document::from_project(&saved)
            .context("Changes saved. Reopen the project to refresh the preview")?;
        self.install(document, Some(saved));
        if array(&self.doc.manifest["languages"])
            .iter()
            .any(|lang| lang == &language)
        {
            self.language = language;
        }
        let last = self.doc.screens.len().saturating_sub(1);
        self.switch_screen(if self.doc.screens.len() > count {
            last
        } else {
            index.min(last)
        });
        self.status = "Project saved".into();
        Ok(())
    }

    fn undo(&mut self) -> Result<()> {
        let project = self.project.as_ref().context("Open an editable project")?;
        let root = project.root().to_path_buf();
        editor::undo(&root)?;
        self.open(&root)?;
        self.status = "Last save undone".into();
        Ok(())
    }

    fn edit_window(&mut self, ctx: &egui::Context) {
        let Some(mut edit) = self.edit.take() else {
            return;
        };
        let mut open = true;
        let mut saved = false;
        egui::Modal::new(egui::Id::new("screen editor")).show(ctx, |ui| {
            ui.set_width(500.);
            ui.heading("Screen editor");
            if form::form(ui, &mut edit.input, &self.language) {
                edit.preview = None;
            }
            ui.collapsing("Advanced batch (JSON)", |ui| {
                egui::ScrollArea::vertical()
                    .max_height(240.)
                    .show(ui, |ui| {
                        if ui
                            .add(
                                egui::TextEdit::multiline(&mut edit.input)
                                    .code_editor()
                                    .desired_rows(9)
                                    .desired_width(f32::INFINITY),
                            )
                            .changed()
                        {
                            edit.preview = None;
                        }
                    });
            });
            ui.separator();
            if let Some(plan) = &edit.preview {
                for d in &plan.diagnostics {
                    ui.label(text(&d["message"]));
                }
                for path in plan.paths() {
                    ui.monospace(path);
                }
                if plan.success() && plan.changes.is_empty() {
                    ui.label("No files would change.");
                }
            }
            ui.horizontal(|ui| {
                if ui.button("Cancel").clicked() {
                    open = false;
                }
                if ui.button("Check changes").clicked() {
                    let result = (|| {
                        batch::apply(
                            self.project.as_ref().context("Open a project")?,
                            &serde_json::from_str(&edit.input)?,
                        )
                    })();
                    match result {
                        Ok(plan) => edit.preview = Some(plan),
                        Err(e) => self.error = Some(format!("{e:#}")),
                    }
                }
                if edit
                    .preview
                    .as_ref()
                    .is_some_and(|p| p.success() && !p.changes.is_empty())
                    && primary(ui, "Save changes")
                {
                    let result = self.save(edit.preview.take().unwrap());
                    saved = result.is_ok();
                    self.report(result);
                }
            });
        });
        if open && !saved {
            self.edit = Some(edit);
        }
    }

    fn picker(&mut self, ctx: &egui::Context) {
        let Some(mut picker) = self.path.take() else {
            return;
        };
        let mut open = true;
        let mut accept = false;
        let purpose = picker.purpose;
        egui::Window::new(purpose.title())
            .open(&mut open)
            .default_width(490.)
            .show(ctx, |ui| {
                if let Some(from) = &picker.from {
                    ui.label(format!("Copy from {}", from.display()));
                }
                if purpose == Purpose::Project {
                    ui.label("Choose a new folder name ending in .deifinu.");
                }
                ui.horizontal(|ui| {
                    let input = ui.add(
                        egui::TextEdit::singleline(&mut picker.path)
                            .desired_width(375.)
                            .hint_text("Enter a path or browse"),
                    );
                    if input.lost_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter)) {
                        accept = true;
                    }
                    if ui.button("Browse…").clicked() {
                        let dialog = FileDialog::new().set_title(purpose.title());
                        let result = match purpose {
                            Purpose::Open | Purpose::Vci | Purpose::Registry | Purpose::Import => {
                                dialog.pick_folder()
                            }
                            Purpose::Archive => {
                                dialog.add_filter("Bundle", &["deifinu", "zip"]).pick_file()
                            }
                            Purpose::Bundle | Purpose::Project => {
                                dialog.set_file_name("Project.deifinu").save_file()
                            }
                            Purpose::Png => dialog.set_file_name("Screen.png").save_file(),
                            Purpose::Scenario => dialog.set_file_name("Scenario.json").save_file(),
                        };
                        if let Some(path) = result {
                            picker.path = path.to_string_lossy().into_owned();
                        }
                    }
                });
                accept |= primary(ui, "Continue");
            });
        if accept {
            let result = self.execute(&picker);
            if result.is_err() {
                self.path = Some(picker);
            }
            self.report(result);
        } else if open {
            self.path = Some(picker);
        }
    }

    fn vci_window(&mut self, ctx: &egui::Context) {
        let Some(mut ws) = self.workspace.take() else {
            return;
        };
        let mut open = true;
        let mut opened = false;
        egui::Window::new("VCI workspace")
            .open(&mut open)
            .default_width(560.)
            .show(ctx, |ui| {
                ui.label("Select screens to preview or export with their dependencies.");
                if let Err(error) = ws.select_screens(ui) {
                    self.error = Some(error.to_string());
                }
                ui.separator();
                ui.horizontal(|ui| {
                    if ui.button("Registry…").clicked() {
                        self.choose(Purpose::Registry);
                    }
                    if let Some(registry) = &ws.registry {
                        ui.label(registry.name());
                    }
                });
                ui.horizontal(|ui| {
                    if primary(ui, "Preview") {
                        match ws
                            .build()
                            .and_then(|bundle| Document::from_files(bundle.files))
                        {
                            Ok(doc) => {
                                self.install(doc, None);
                                opened = true;
                            }
                            Err(e) => self.error = Some(format!("{e:#}")),
                        }
                    }
                    if ui.button("Export ZIP bundle").clicked() {
                        self.choose(Purpose::Bundle);
                    }
                });
            });
        if open && !opened {
            self.workspace = Some(ws);
        }
    }

    pub fn dialogs(&mut self, ctx: &egui::Context) {
        self.vci_window(ctx);
        self.edit_window(ctx);
        self.picker(ctx);
        let mut open = true;
        if let Some((title, content)) = &self.details {
            egui::Window::new(title)
                .open(&mut open)
                .default_size([560., 420.])
                .vscroll(true)
                .show(ctx, |ui| {
                    ui.monospace(if content.is_empty() {
                        "No entries."
                    } else {
                        content.as_str()
                    });
                });
        }
        if !open {
            self.details = None;
        }
        if let Some(message) = &self.error {
            let mut open = true;
            egui::Modal::new(egui::Id::new("error")).show(ctx, |ui| {
                ui.set_width(440.);
                ui.heading("Could not complete the operation");
                ui.label(message);
                if ui.button("Close").clicked() {
                    open = false;
                }
            });
            if !open {
                self.error = None;
            }
        }
    }
}

impl WorkspaceSelection {
    fn refresh(&mut self) -> Result<()> {
        let plan = self.workspace.plan(&self.screens, &self.excluded)?;
        self.dependencies = array(&plan["screens"])
            .iter()
            .filter(|s| s["explicit"] == false)
            .map(|s| text(&s["path"]).to_owned())
            .collect();
        Ok(())
    }

    fn select_screens(&mut self, ui: &mut egui::Ui) -> Result<()> {
        let mut changed = false;
        ui.horizontal(|ui| {
            if ui.button("All").clicked() {
                self.screens = array(&self.catalog["screens"])
                    .iter()
                    .map(|s| text(&s["path"]).to_owned())
                    .collect();
                self.excluded.clear();
                changed = true;
            }
            if ui.button("Clear").clicked() {
                self.screens.clear();
                self.excluded.clear();
                changed = true;
            }
            ui.label(format!(
                "{} selected, {} dependencies",
                self.screens.len(),
                self.dependencies.len()
            ));
        });
        egui::ScrollArea::vertical()
            .max_height(340.)
            .show(ui, |ui| {
                for screen in array(&self.catalog["screens"]) {
                    let path = text(&screen["path"]);
                    let dependency = self.dependencies.iter().any(|v| v == path);
                    let mut selected = dependency || self.screens.iter().any(|v| v == path);
                    ui.horizontal(|ui| {
                        if ui.checkbox(&mut selected, path).changed() {
                            changed = true;
                            if selected {
                                self.excluded.retain(|v| v != path);
                                self.screens.push(path.into());
                            } else {
                                self.screens.retain(|v| v != path);
                                if dependency {
                                    self.excluded.push(path.into());
                                }
                            }
                        }
                        if dependency {
                            ui.colored_label(ACCENT, "Dependency");
                        }
                    });
                }
                for issue in array(&self.catalog["diagnostics"]) {
                    ui.label(text(&issue["message"]));
                }
            });
        if changed {
            self.refresh()?;
        }
        Ok(())
    }

    fn build(&self) -> Result<vci::Bundle> {
        ensure!(!self.screens.is_empty(), "Choose at least one screen");
        self.workspace.build_with_registry(
            &self.screens,
            &self.excluded,
            self.registry.as_ref().map(|r| r as &dyn vci::Registry),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn save_form(desk: &mut Desk) -> Result<()> {
        let input = serde_json::from_str(&desk.edit.take().unwrap().input)?;
        let plan = batch::apply(desk.project.as_ref().unwrap(), &input)?;
        ensure!(plan.success(), "{:?}", plan.diagnostics);
        desk.save(plan)
    }

    #[test]
    fn screen_form_preview_save_and_undo_use_the_same_files_as_the_cli() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().canonicalize().unwrap().join("Demo.deifinu");
        editor::create(&path, None).unwrap();
        let mut desk = Desk::default();
        desk.open(&path).unwrap();
        desk.new_screen();
        save_form(&mut desk).unwrap();
        assert_eq!(desk.doc.screens[0]["name"], "Main");
        desk.edit_screen(serde_json::json!({"op":"addItem","type":"HmiRectangle","name":"Panel"}));
        save_form(&mut desk).unwrap();
        assert_eq!(nodes(&desk.doc.screens[0])[0]["name"], "Panel");
        assert_eq!(desk.project.as_ref().unwrap().screens().len(), 1);
        desk.undo().unwrap();
        assert!(nodes(&desk.doc.screens[0]).is_empty());
    }
}
