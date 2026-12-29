use super::*;
use anyhow::ensure;
use deifinu::{batch, bundle::write_new, editor, registry::Registry, vci};
use rfd::FileDialog;
use serde_json::json;

#[derive(Clone, Copy, PartialEq)]
pub enum Purpose {
    Open,
    Archive,
    OpenProjectZip,
    ExtractProject,
    Vci,
    Registry,
    Bundle,
    Project,
    EditableCopy,
    ExportProject,
    Import,
    Scenario,
    Png,
}
impl Purpose {
    fn title(self) -> &'static str {
        match self {
            Self::Open => "Open bundle or project folder",
            Self::Archive => "Inspect ZIP bundle or project",
            Self::OpenProjectZip => "Open editable project ZIP",
            Self::ExtractProject => "Extract editable project",
            Self::Vci => "Open VCI workspace",
            Self::Registry => "Use faceplate registry",
            Self::Bundle => "Export ZIP bundle",
            Self::Project => "Create project folder",
            Self::EditableCopy => "Create editable copy",
            Self::ExportProject => "Export editable project ZIP",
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
    comparison: readiness::Comparison,
    catalog: Value,
    screens: Vec<String>,
    excluded: Vec<String>,
    dependencies: Vec<String>,
    registry: Option<Registry>,
    compiled: Compiled,
}

pub struct Edit {
    pub(super) id: egui::Id,
    pub(super) input: String,
    pub(super) preview: Option<batch::Plan>,
    pub(super) script: Option<script_drafts::Session>,
    table: Option<form::TagTable>,
}

// Single-object forms can validate and stage in one click. Keep explicit
// preview for scripts, wiring, destructive edits and advanced batches.
fn routine_form(request: &Value) -> bool {
    let [op] = array(&request["operations"]) else {
        return false;
    };
    match text(&op["op"]) {
        "moveItem" | "moveItemBy" | "resizeItem" | "setText" | "setItemTexts" | "setItemFonts"
        | "addItem" | "copyItem" | "renameItem" | "groupItems" => true,
        "setTypedProperty" => op["path"][0] != "ContainedType",
        _ => false,
    }
}

impl Desk {
    pub fn file_actions(&mut self, ui: &mut egui::Ui) {
        if primary(ui, "Open folder") {
            self.choose(Purpose::Open);
        }
        if ui
            .button("Open ZIP")
            .on_hover_text("Inspect a bundle or project ZIP read-only. Use Project to edit a copy.")
            .clicked()
        {
            self.choose(Purpose::Archive);
        }
        if ui.button("VCI workspace").clicked() {
            self.choose(Purpose::Vci);
        }
        ui.menu_button("Project", |ui| {
            if ui.button("Open project ZIP…").clicked() {
                self.choose(Purpose::OpenProjectZip);
                ui.close();
            }
            if self.project.is_none() && Project::archive_metadata(&self.doc) {
                if ui.button("Edit opened project ZIP…").clicked() {
                    self.choose(Purpose::ExtractProject);
                    ui.close();
                }
            } else {
                let can_copy = self.project.is_none()
                    && self.doc.manifest["source"]["tiaVersion"] == "V21.1"
                    && self.doc.manifest["contents"]["sources"].is_array();
                if ui
                    .add_enabled(can_copy, egui::Button::new("Create editable copy…"))
                    .on_disabled_hover_text(
                        "Open a V21.1 bundle with retained sources to make a copy.",
                    )
                    .clicked()
                {
                    self.choose(Purpose::EditableCopy);
                    ui.close();
                }
            }
            if ui.button("Create empty project…").clicked() {
                self.choose(Purpose::Project);
                ui.close();
            }
            if ui.button("Create from VCI or bundle…").clicked() {
                self.choose(Purpose::Import);
                ui.close();
            }
            if ui
                .add_enabled(
                    self.project.is_some(),
                    egui::Button::new("Export project ZIP…"),
                )
                .clicked()
            {
                self.choose(Purpose::ExportProject);
                ui.close();
            }
            ui.separator();
            if ui
                .add_enabled(
                    !self.script_drafts.is_empty(),
                    egui::Button::new(format!("Script drafts ({})…", self.script_drafts.count())),
                )
                .clicked()
            {
                self.show_script_drafts(false);
                ui.close();
            }
            self.usage_menu(ui);
            self.registry_menu(ui);
            self.live_menu(ui);
            ui.add_enabled_ui(self.editing(), |ui| self.project_actions(ui));
        });
        if ui.button("Example").clicked() {
            let result = self.example();
            self.report(result);
        }
        if ui.button("System check").clicked() {
            self.open_system_check();
        }
    }

    fn project_actions(&mut self, ui: &mut egui::Ui) {
        if ui.button("Project name…").clicked() {
            self.start_edit(
                json!({"operations":[{"op":"setProjectName","name":self.doc.manifest["name"]}]}),
            );
            ui.close();
        }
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
            } else if self
                .project
                .as_ref()
                .and_then(|p| p.screens().get(self.screen))
                .is_some_and(|s| s.draft)
                && ui.button("Delete draft screen…").clicked()
            {
                self.start_edit(
                    json!({"operations":[{"op":"deleteScreen","screen":s["sourcePath"]}]}),
                );
                ui.close();
            } else if ui.button("Screen size or batch…").clicked() {
                self.edit_screen(
                    json!({"op":"setScreenProperties","width":s["width"],"height":s["height"]}),
                );
                ui.close();
            }
        }
        if let Some(op) = form::tag_actions(ui, &self.doc, self.doc.screens.get(self.screen)) {
            self.start_edit(json!({"operations":[op]}));
            ui.close();
        }
        if let Some(project) = &self.project
            && let Some(op) = script_edit::global_actions(
                ui,
                &self.doc,
                self.doc.screens.get(self.screen),
                project,
                self.script_drafts.is_empty(),
            )
        {
            self.start_edit(json!({"operations":[op]}));
            ui.close();
        }
        if ui
            .add_enabled(!self.dirty(), egui::Button::new("Undo last save"))
            .clicked()
        {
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
        if matches!(
            picker.purpose,
            Purpose::Project
                | Purpose::EditableCopy
                | Purpose::OpenProjectZip
                | Purpose::ExtractProject
                | Purpose::Import
                | Purpose::Vci
        ) {
            self.ensure_can_replace()?;
        }
        match picker.purpose {
            Purpose::Open | Purpose::Archive => {
                if picker.purpose == Purpose::Archive {
                    ensure!(path.is_file(), "Choose a ZIP file.");
                }
                self.open(path)?;
                if self.project.is_none() && Project::archive_metadata(&self.doc) {
                    self.status =
                        "Project ZIP opened read-only · Project → Edit opened project ZIP…".into();
                }
            }
            Purpose::OpenProjectZip => {
                ensure!(path.is_file(), "Choose an editable project ZIP.");
                let doc = Document::open(path)?;
                ensure!(
                    Project::archive_metadata(&doc),
                    "This bundle has no project metadata. Use Open ZIP, then Project → Create editable copy…"
                );
                Project::check_archive(&doc)?;
                self.install(doc, None);
                self.status =
                    "Project ZIP opened read-only · Project → Edit opened project ZIP…".into();
                self.choose(Purpose::ExtractProject);
            }
            Purpose::ExtractProject => {
                ensure!(
                    self.project.is_none()
                        && self.bundle_root.is_none()
                        && Project::archive_metadata(&self.doc),
                    "Open an editable project ZIP first."
                );
                self.stop_scripts();
                Project::restore_archive(path, &self.doc)?;
                self.open_copy(path, "Editable project extracted")?;
            }
            Purpose::EditableCopy => self.editable_copy(path)?,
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
            Purpose::ExportProject => {
                let project = self.project.as_ref().context("Open an editable project")?;
                project.export_zip(&self.doc, path)?;
                self.status = if self.dirty() {
                    "ZIP exported · Draft still unsaved"
                } else {
                    "Editable project ZIP exported"
                }
                .into();
            }
            Purpose::Png => {
                let screen = self
                    .scripts
                    .preview
                    .as_ref()
                    .or_else(|| self.doc.screens.get(self.screen))
                    .context("Choose a screen first")?;
                write_new(
                    path,
                    &self
                        .simulation()
                        .render_scene_at(&self.displayed_scene(screen)?, self.scripts.clock())?
                        .encode_png()?,
                )?;
                self.status = "PNG exported".into();
            }
            Purpose::Scenario => {
                let name = path
                    .file_stem()
                    .and_then(|v| v.to_str())
                    .context("Choose a scenario name")?;
                self.doc.save_simulation(
                    path,
                    name,
                    &self.inputs,
                    self.scripts.scenario_user().as_ref(),
                    self.scripts.scenario_instances(),
                )?;
                self.status = "Scenario saved".into();
            }
            Purpose::Vci => {
                self.select_workspace(vci::Workspace::read(path)?)?;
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

    fn editable_copy(&mut self, path: &Path) -> Result<()> {
        ensure!(self.project.is_none(), "Open a source bundle first.");
        self.stop_scripts();
        editor::create_from_document(path, &self.doc, self.bundle_root.as_deref())?;
        self.open_copy(path, "Editable copy created")
    }

    fn open_copy(&mut self, path: &Path, status: &str) -> Result<()> {
        // Keep the user's scenario inputs and language in memory. The copy
        // starts from the retained files, never simulated script output.
        let (screen, scenario, language) = (self.screen, self.scenario, self.language.clone());
        let inputs = self.inputs.clone();
        let user = self.scripts.scenario_user();
        let placements = self.scripts.scenario_instances().to_vec();
        self.open(path)?;
        self.language = language;
        self.scenario = scenario.filter(|i| *i < self.doc.scenarios.len());
        self.screen = screen.min(self.doc.screens.len().saturating_sub(1));
        self.apply_scenario();
        self.scripts
            .restore_instances(&self.doc, self.screen, placements)?;
        self.scripts.scenario(Some(&json!({"user":user})));
        for (name, value) in &inputs {
            if self.inputs.get(name) != Some(value) {
                self.tags.insert(name.clone(), value.clone());
            }
        }
        self.inputs = inputs;
        self.switch_screen(self.screen);
        self.status = status.into();
        Ok(())
    }

    pub fn new_screen(&mut self) {
        self.start_edit(
            json!({"operations":[{"op":"createScreen","name":"Main","width":800,"height":480}]}),
        );
    }
    pub fn edit_screen(&mut self, op: Value) {
        self.edit_operations(vec![op]);
    }

    pub fn edit_operations(&mut self, ops: Vec<Value>) {
        if ops.is_empty() {
            return;
        }
        if let Some(screen) = self.doc.screens.get(self.screen) {
            self.start_edit(json!({"screen":screen["sourcePath"],"operations":ops}));
        } else {
            self.new_screen();
        }
    }

    // These controls already supplied all fields. Reuse the form's validation
    // and leave it open to show any diagnostic instead of losing the input.
    pub(super) fn draft_operations(&mut self, ops: Vec<Value>) {
        if self.edit.is_some() || self.doc.screens.get(self.screen).is_none() {
            return;
        }
        let points = self.arrange.points && ops.iter().any(|op| op["op"] == "setItemPoints");
        self.edit_operations(ops);
        if let Some(mut edit) = self.edit.take() {
            if edit.script.is_some() || edit.table.is_some() || !self.apply_edit(&mut edit) {
                self.edit = Some(edit);
            } else if points {
                self.arrange.points = true;
            }
        }
    }

    fn apply_edit(&mut self, edit: &mut Edit) -> bool {
        let result = self.checked_request(edit).and_then(|request| {
            let plan = if let Some(plan) = edit.preview.take() {
                plan
            } else {
                let plan =
                    batch::apply(self.project.as_ref().context("Open a project")?, &request)?;
                if !plan.diagnostics.is_empty() || plan.changes.is_empty() {
                    edit.preview = Some(plan);
                    return Ok(false);
                }
                plan
            };
            self.apply_checked(request, plan)?;
            Ok(true)
        });
        match result {
            Ok(applied) => applied,
            Err(error) => {
                self.error = Some(format!("{error:#}"));
                false
            }
        }
    }

    fn start_edit(&mut self, value: Value) {
        if !self.editing() || self.edit.is_some() || self.workspace_modal() {
            return;
        }
        self.stop_scripts();
        let Some(project) = &self.project else { return };
        if let Some(edit) = self.script_drafts.resume(project, &value) {
            self.edit = Some(edit);
            return;
        }
        let input = serde_json::to_string_pretty(&value).unwrap();
        let script = script_drafts::Session::new(project, &value, &input);
        let op = &value["operations"][0];
        let table = if array(&value["operations"]).len() == 1
            && op["op"] == "upsertInternalTags"
            && let Some(project) = &self.project
        {
            match form::TagTable::load(project, text(&op["path"])) {
                Ok(table) => Some(table),
                Err(e) => {
                    self.error = Some(format!("{e:#}"));
                    return;
                }
            }
        } else {
            None
        };
        self.edit = Some(Edit {
            // TextEdit remembers undo history by widget ID. Keep each draft
            // separate, even when two projects have identical object names.
            id: egui::Id::unique(uuid::Uuid::new_v4()),
            input,
            script,
            preview: None,
            table,
        });
    }

    fn save(&mut self, plan: batch::Plan) -> Result<()> {
        ensure!(
            plan.success() && !self.dirty(),
            "Review the full draft before saving"
        );
        self.publish(plan.changes, plan.source_path.as_deref())
    }

    fn undo(&mut self) -> Result<()> {
        self.ensure_can_replace()?;
        self.stop_scripts();
        let project = self.project.as_ref().context("Open an editable project")?;
        let root = project.root().to_path_buf();
        project.undo_reviewed()?;
        self.open(&root)?;
        self.status = "Last save undone".into();
        Ok(())
    }

    fn checked_request(&self, edit: &Edit) -> Result<Value> {
        let request = serde_json::from_str(&edit.input)?;
        self.script_drafts.guard_module_actions(&request)?;
        if let Some(script) = &edit.script {
            script.validate(
                self.project.as_ref().context("Open a project")?,
                &request,
                &self.script_drafts,
            )?;
        }
        Ok(request)
    }

    pub(super) fn check_edit(&self, edit: &Edit) -> Result<batch::Plan> {
        batch::apply(
            self.project.as_ref().context("Open a project")?,
            &self.checked_request(edit)?,
        )
    }

    fn edit_window(&mut self, ctx: &egui::Context) {
        let Some(mut edit) = self.edit.take() else {
            return;
        };
        let mut open = true;
        let mut saved = false;
        let mut keep = false;
        egui::Modal::new(edit.id).show(ctx, |ui| {
            ui.set_width(580.);
            ui.heading("Project editor");
            let mut routine = false;
            egui::ScrollArea::vertical()
                .id_salt("edit details")
                .max_height((ctx.content_rect().height() - 155.).max(200.))
                .show(ui, |ui| {
                    if let Some(script) = &mut edit.script
                        && let Some(project) = &self.project
                    {
                        script.review(ui, &self.doc, project);
                    }
                    if form::form(
                        ui,
                        &mut edit.input,
                        &self.language,
                        &self.doc,
                        edit.table.as_mut(),
                        &self.script_drafts,
                    ) {
                        edit.preview = None;
                    }
                    if let Ok(request) = serde_json::from_str::<Value>(&edit.input) {
                        routine =
                            edit.script.is_none() && edit.table.is_none() && routine_form(&request);
                        workspace::describe_batch(ui, &request);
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
                                    routine = false;
                                }
                            });
                    });
                    ui.separator();
                    if let Some(plan) = &edit.preview {
                        for d in &plan.diagnostics {
                            ui.label(text(&d["message"]));
                        }
                        if plan.success()
                            && let Some(series) = &plan.series_preview
                        {
                            arrange::series::preview(ui, series);
                            ui.collapsing("Series details (JSON)", |ui| {
                                ui.monospace(serde_json::to_string_pretty(series).unwrap());
                            });
                        }
                        for path in plan.paths() {
                            ui.monospace(path);
                        }
                        if plan.success() && plan.changes.is_empty() {
                            ui.label("No files would change.");
                        }
                    }
                });
            ui.horizontal_wrapped(|ui| {
                if let Some(script) = &mut edit.script {
                    if script.discarding {
                        ui.label("Discard this script draft?");
                        if ui.button("Confirm discard").clicked() {
                            open = false;
                        }
                        if ui.button("Return to editing").clicked() {
                            script.discarding = false;
                        }
                        return;
                    }
                    if ui.button("Keep for later").clicked() {
                        keep = true;
                    }
                    if script.edited(&edit.input) {
                        if ui.button("Discard…").clicked() {
                            script.discarding = true;
                        }
                    } else if ui.button("Cancel").clicked() {
                        open = false;
                    }
                } else if ui.button("Cancel").clicked() {
                    open = false;
                }
                let ready = edit.table.as_ref().is_none_or(|t| !t.conflict)
                    && edit.script.as_ref().is_none_or(|s| s.ready());
                if ui
                    .add_enabled(ready, egui::Button::new("Check changes"))
                    .clicked()
                {
                    edit.preview = None;
                    let result = self.check_edit(&edit);
                    match result {
                        Ok(plan) => edit.preview = Some(plan),
                        Err(e) => self.error = Some(format!("{e:#}")),
                    }
                }
                let checked = edit
                    .preview
                    .as_ref()
                    .is_some_and(|p| p.success() && !p.changes.is_empty());
                if ready && (checked || routine && edit.preview.is_none()) {
                    if primary(ui, "Apply to draft") {
                        saved = self.apply_edit(&mut edit);
                    } else if checked
                        && edit.script.is_none()
                        && self.script_drafts.is_empty()
                        && !self.dirty()
                        && ui.button("Save changes").clicked()
                    {
                        let result = self.save(edit.preview.take().unwrap());
                        saved = result.is_ok();
                        self.report(result);
                    }
                }
            });
        });
        if keep {
            self.script_drafts.keep(edit);
            self.status = "Script draft kept in memory".into();
        } else if open && !saved {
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
                if purpose == Purpose::Archive {
                    ui.label("The ZIP opens read-only. Use Project to edit a copy.");
                }
                if purpose == Purpose::OpenProjectZip {
                    ui.label("Choose a ZIP saved with Project → Export project ZIP…");
                    ui.label("Next, choose a new folder for editing.");
                }
                if purpose == Purpose::ExtractProject {
                    ui.label(format!("Extract {} with the original sources and draft screens.", text(&self.doc.manifest["name"])));
                    ui.label("The ZIP stays unchanged. The new project starts with an empty undo history.");
                }
                if purpose == Purpose::EditableCopy {
                    ui.label(format!(
                        "Copy the opened bundle {}",
                        text(&self.doc.manifest["name"])
                    ));
                }
                if purpose == Purpose::ExportProject {
                    self.script_drafts.warning(ui);
                    ui.label("The ZIP includes applied edits and original sources. It leaves the open project and its save history unchanged.");
                    ui.label("Choose a new .zip or .deifinu file outside the project folder.");
                }
                if matches!(purpose, Purpose::Project | Purpose::EditableCopy | Purpose::ExtractProject) {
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
                            Purpose::Archive | Purpose::OpenProjectZip => {
                                dialog.add_filter("ZIP archive", &["deifinu", "zip"]).pick_file()
                            }
                            Purpose::Bundle | Purpose::Project | Purpose::EditableCopy | Purpose::ExtractProject => {
                                dialog.set_file_name("Project.deifinu").save_file()
                            }
                            Purpose::ExportProject => dialog.set_file_name("Project.zip").save_file(),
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

    pub(super) fn select_workspace(&mut self, workspace: vci::Workspace) -> Result<()> {
        ensure!(
            self.workspace.is_none(),
            "Close the current workspace before opening another."
        );
        let catalog = workspace.catalog();
        let screens = array(&catalog["screens"])
            .iter()
            .map(|s| text(&s["path"]).to_owned())
            .collect();
        self.workspace = Some(WorkspaceSelection {
            workspace,
            catalog,
            screens,
            comparison: Default::default(),
            excluded: Vec::new(),
            dependencies: Vec::new(),
            registry: None,
            compiled: Default::default(),
        });
        Ok(())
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
                let ready = self.editing()
                    && !self.dirty()
                    && self.script_drafts.is_empty()
                    && self.edit.is_none()
                    && self.path.is_none()
                    && !self.workspace_modal();
                if ws.comparison.reviewing() {
                    if let Some(project) = &self.project {
                        let result = ws.comparison.show(ui, project, &ws.workspace, ready);
                        self.report(result);
                    }
                    return;
                }
                ui.label("Select screens to preview or export with their dependencies.");
                let previous=ws.screens.clone();
                if let Err(error) = ws.select_screens(ui) {
                    self.error = Some(error.to_string());
                }
                if ws.screens!=previous{ws.compiled.confirmed=false;}
                if ws.workspace.from_folder(){
                    ui.collapsing("Include Saved resources",|ui|ws.compiled.show(ui));
                    if ws.compiled.selected(){
                        ui.weak("Saved selected. Confirm the pair or clear the selection to build without it.");
                    }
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
                        match self
                            .ensure_can_replace()
                            .and_then(|()| ws.build())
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
                if let Some(project) = &self.project
                    && !opened
                    && let Err(error) = ws.comparison.show(ui, project, &ws.workspace, ready)
                {
                    self.error = Some(format!("{error:#}"));
                }
            });
        if open && !opened {
            self.workspace = Some(ws);
        }
    }

    pub fn dialogs(&mut self, ctx: &egui::Context) {
        self.vci_window(ctx);
        self.edit_window(ctx);
        self.script_drafts_dialog(ctx);
        self.picker(ctx);
        self.workspace_dialog(ctx);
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
            egui::Modal::new(egui::Id::unique("error")).show(ctx, |ui| {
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

#[derive(Default)]
struct Compiled {
    input: String,
    saved: Option<deifinu::rdf::Saved>,
    error: Option<String>,
    confirmed: bool,
    requested: bool,
}

impl Compiled {
    fn selected(&self) -> bool {
        self.requested
    }
    fn inspect(&mut self) {
        self.requested = true;
        self.confirmed = false;
        self.saved = None;
        self.error = None;
        match deifinu::rdf::Saved::open(Path::new(&self.input)) {
            Ok(data) => self.saved = Some(data),
            Err(e) => self.error = Some(format!("{e:#}")),
        }
    }

    fn show(&mut self, ui: &mut egui::Ui) {
        ui.weak("Select I/<id>/Saved for one device. The compile may be stale.");
        ui.horizontal(|ui| {
            if ui.text_edit_singleline(&mut self.input).changed() {
                self.requested = true;
                self.saved = None;
                self.confirmed = false;
                self.error = None;
            }
            if ui.button("Browse…").clicked()
                && let Some(path) = FileDialog::new().pick_folder()
            {
                self.input = path.display().to_string();
                self.inspect();
            }
            if ui.button("Inspect folder").clicked() {
                self.inspect();
            }
            if ui.button("Clear").clicked() {
                *self = Default::default();
            }
        });
        if let Some(e) = &self.error {
            ui.colored_label(ui.visuals().error_fg_color, e);
        }
        if let Some(saved) = &self.saved {
            let report = saved.report();
            ui.monospace(saved.path().display().to_string());
            ui.label(format!(
                "{} · {} · {} graphics · {} skipped",
                saved.software().unwrap_or(&report.device),
                report
                    .compiled_at
                    .as_deref()
                    .unwrap_or("Unknown compile date"),
                report.images,
                report.skipped
            ));
            for warning in report.warnings.iter().take(6) {
                ui.label(warning);
            }
            ui.checkbox(
                &mut self.confirmed,
                "I confirm this exact workspace and Saved folder belong together.",
            );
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
        let bundle = self.workspace.build_with_registry(
            &self.screens,
            &self.excluded,
            self.registry.as_ref().map(|r| r as &dyn vci::Registry),
        )?;
        if self.compiled.selected() {
            let saved = self
                .compiled
                .saved
                .as_ref()
                .context("Inspect the Saved folder again or clear the selection.")?;
            ensure!(
                self.compiled.confirmed,
                "Confirm this exact compile and device first."
            );
            return Ok(saved.pair(&self.workspace, bundle, true)?.0);
        }
        Ok(bundle)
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
    fn editable_copy_of_a_zip_preserves_the_archive_and_explicit_scenario_inputs() -> Result<()> {
        use std::{fs, io::Write};
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let archive = root.join("Opened.deifinu");
        let mut desk = Desk::default();
        desk.example()?;
        let mut writer = zip::ZipWriter::new(fs::File::create_new(&archive)?);
        for (path, bytes) in &desk.doc.files {
            writer.start_file(
                format!("Example/{path}"),
                zip::write::SimpleFileOptions::default(),
            )?;
            writer.write_all(bytes)?;
        }
        writer.start_file(
            "Example/extra.bin",
            zip::write::SimpleFileOptions::default(),
        )?;
        writer.write_all(b"unlisted")?;
        drop(writer.finish()?);
        let original = fs::read(&archive)?;
        desk.open(&archive)?;
        desk.switch_screen(1);
        desk.scenario = Some(1);
        desk.apply_scenario();
        desk.set_tag("DemoSpeed".into(), json!(99));
        desk.language = "pl-PL".into();
        let path = root.join("Copy.deifinu");
        desk.execute(&Picker {
            purpose: Purpose::EditableCopy,
            path: path.to_string_lossy().to_string(),
            from: None,
        })?;
        assert_eq!(desk.project.as_ref().unwrap().root(), path);
        assert_eq!(desk.screen, 1);
        assert_eq!(desk.scenario, Some(1));
        assert_eq!(desk.inputs["DemoSpeed"], 99);
        assert_eq!(desk.tags["DemoSpeed"], 99);
        assert_eq!(desk.language, "pl-PL");
        assert!(!path.join("extra.bin").exists());
        assert_eq!(fs::read(&archive)?, original);
        desk.script_demo()?;
        desk.editable_copy(&root.join("Scripts.deifinu"))?;
        assert!(desk.project.is_some());
        assert!(!desk.scripts.running());
        Ok(())
    }

    #[test]
    fn exporting_a_draft_keeps_it_open_and_does_not_save_to_disk() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let path = root.join("Source.deifinu");
        editor::create(&path, None)?;
        let mut desk = Desk::default();
        desk.open(&path)?;
        desk.new_screen();
        let request = serde_json::from_str(&desk.edit.take().unwrap().input)?;
        let plan = batch::apply(desk.project.as_ref().unwrap(), &request)?;
        desk.apply_checked(request, plan)?;
        let zip = root.join("Draft.zip");
        desk.execute(&Picker {
            purpose: Purpose::ExportProject,
            path: zip.to_string_lossy().to_string(),
            from: None,
        })?;
        let (snapshot, _) = Document::open_with_project(&zip)?;
        assert_eq!(snapshot.screens[0]["name"], "Main");
        assert!(desk.dirty() && desk.editing());
        let disk = Project::open(&path)?;
        assert!(disk.screens().is_empty() && disk.read_recovery()?.is_some());
        Ok(())
    }

    #[test]
    fn read_only_zip_and_two_step_project_open_keep_archive_edits_and_original_draft() -> Result<()>
    {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let source = root.join("Source.deifinu");
        editor::create(&source, None)?;
        let mut desk = Desk::default();
        desk.open(&source)?;
        desk.new_screen();
        let request = serde_json::from_str(&desk.edit.take().unwrap().input)?;
        let plan = batch::apply(desk.project.as_ref().unwrap(), &request)?;
        desk.apply_checked(request, plan)?;
        let zip = root.join("Draft.zip");
        let archive = |purpose| Picker {
            purpose,
            path: zip.to_string_lossy().to_string(),
            from: None,
        };
        desk.execute(&archive(Purpose::ExportProject))?;
        let bytes = std::fs::read(&zip)?;
        assert!(desk.execute(&archive(Purpose::OpenProjectZip)).is_err());
        assert!(desk.dirty());
        let mut other = Desk::default();
        other.execute(&archive(Purpose::Archive))?;
        assert!(
            other.project.is_none()
                && other.path.is_none()
                && Project::archive_metadata(&other.doc)
        );
        other.execute(&archive(Purpose::OpenProjectZip))?;
        let mut picker = other.path.take().unwrap();
        assert!(picker.purpose == Purpose::ExtractProject && other.project.is_none());
        let copy = root.join("Restored.deifinu");
        picker.path = copy.to_string_lossy().to_string();
        other.execute(&picker)?;
        assert!(other.editing() && !other.dirty() && !other.scripts.running());
        let project = other.project.as_ref().unwrap();
        assert!(project.screen("Main")?.draft);
        assert_eq!(project.root(), copy);
        other.edit_screen(json!({"op":"addItem","type":"HmiRectangle","name":"Panel"}));
        save_form(&mut other)?;
        assert_eq!(nodes(&other.doc.screens[0])[0]["name"], "Panel");
        other.undo()?;
        assert!(nodes(&other.doc.screens[0]).is_empty());
        assert_eq!(std::fs::read(&zip)?, bytes);
        assert!(Project::open(&source)?.screens().is_empty());
        Ok(())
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
