//! Review faceplate captures, choose a preferred variant, and copy a resolved
//! definition into an editable project. Each write has a separate review.
use super::*;
use anyhow::ensure;
use deifinu::{
    editor::EmbedPlan,
    registry::{CaptureReview, Registry},
};
use rfd::FileDialog;

#[derive(Default)]
pub(super) struct Manager {
    visible: bool,
    folder: String,
    capture: String,
    registry: Option<Registry>,
    rows: Vec<Variant>,
    selected: usize,
    query: String,
    review: Option<Review>,
    status: String,
    error: Option<String>,
}

enum Review {
    Capture(CaptureReview),
    Preference { token: String, hash: String },
    Embed { name: String, plan: Box<EmbedPlan> },
}

enum Action {
    Open,
    Change,
    Reload,
    Inspect,
    Prefer,
    Prepare,
    Confirm,
    Back,
    Close,
}

struct Variant {
    token: String,
    hash: String,
    entry: Value,
    count: usize,
    preferred: bool,
}
impl Variant {
    fn active(&self) -> bool {
        self.count == 1 || self.preferred
    }
}

impl Desk {
    pub(super) fn registry_menu(&mut self, ui: &mut egui::Ui) {
        if ui
            .add_enabled(
                !self.workspace_modal() && self.edit.is_none(),
                egui::Button::new("Faceplate registry…"),
            )
            .clicked()
        {
            ui.close();
            self.stop_scripts();
            self.registry_ui.visible = true;
        }
    }

    pub(super) fn registry_dialog(&mut self, ctx: &egui::Context) {
        if !self.registry_ui.open() {
            return;
        }
        let mut manager = std::mem::take(&mut self.registry_ui);
        let modal = egui::Modal::new(egui::Id::unique("local registry")).show(ctx, |ui| {
            ui.set_width((ctx.content_rect().width() - 70.).clamp(360., 720.));
            manager.view(ui, self)
        });
        let close = modal.should_close().then_some(Action::Close);
        if let Some(action) = modal.inner.or(close) {
            manager.error = None;
            if let Err(e) = manager.act(action, self) {
                manager.error = Some(format!("{e:#}"));
            }
        }
        self.registry_ui = manager;
    }
}

fn choose_folder(ui: &mut egui::Ui, path: &mut String, title: &str) {
    ui.horizontal(|ui| {
        ui.add(
            egui::TextEdit::singleline(path)
                .desired_width(ui.available_width() - 112.)
                .hint_text("Enter a folder path or browse"),
        );
        if ui.button("Browse…").clicked()
            && let Some(chosen) = FileDialog::new().set_title(title).pick_folder()
        {
            *path = chosen.to_string_lossy().into_owned();
        }
    });
}

fn clean_project(desk: &Desk) -> Result<&Project> {
    let project = desk
        .project
        .as_ref()
        .context("Open an editable project to embed a definition.")?;
    ensure!(desk.editing(), "Return to Edit to embed a definition.");
    desk.ensure_can_replace()?;
    Ok(project)
}

impl Manager {
    pub(super) fn open(&self) -> bool {
        self.visible
    }

    fn registry(&self) -> Result<&Registry> {
        self.registry.as_ref().context("Choose a registry first.")
    }

    fn refresh(&mut self, focus: Option<&str>) {
        let Some(registry) = self.registry.as_ref() else {
            return;
        };
        let report = registry.list();
        let entries = array(&report["entries"]);
        let mut counts = BTreeMap::new();
        for entry in entries {
            *counts.entry(text(&entry["containedType"])).or_insert(0) += 1;
        }
        self.rows = entries
            .iter()
            .map(|entry| {
                let token = text(&entry["containedType"]);
                let hash = text(&entry["contentHash"]);
                Variant {
                    token: token.into(),
                    hash: hash.into(),
                    entry: entry.clone(),
                    count: counts[token],
                    preferred: registry.preference(token) == Some(hash),
                }
            })
            .collect();
        self.rows.sort_by(|a, b| a.token.cmp(&b.token));
        self.selected = self
            .rows
            .iter()
            .position(|row| Some(row.hash.as_str()) == focus)
            .unwrap_or_default();
        self.query.clear();
    }

    fn clear(&mut self, visible: bool) {
        *self = Self {
            folder: std::mem::take(&mut self.folder),
            capture: std::mem::take(&mut self.capture),
            visible,
            ..Default::default()
        };
    }

    fn act(&mut self, action: Action, desk: &mut Desk) -> Result<()> {
        self.status.clear();
        match action {
            Action::Open | Action::Reload => {
                let focus = self.rows.get(self.selected).map(|r| r.hash.clone());
                self.clear(true);
                self.registry = Some(Registry::open_external(Path::new(self.folder.trim()))?);
                self.refresh(focus.as_deref());
            }
            Action::Close => self.clear(false),
            Action::Change => self.clear(true),
            Action::Back => self.review = None,
            Action::Inspect => {
                let folder = Path::new(self.capture.trim());
                let review = if folder
                    .file_name()
                    .is_some_and(|s| s.eq_ignore_ascii_case("Saved"))
                {
                    self.registry()?.review_saved(folder, &[])?
                } else {
                    self.registry()?.review_capture(folder)?
                };
                self.review = Some(Review::Capture(review));
            }
            Action::Prefer => {
                let row = self.selected_row()?;
                ensure!(
                    row.count > 1 && !row.preferred,
                    "Choose a different variant."
                );
                self.review = Some(Review::Preference {
                    token: row.token.clone(),
                    hash: row.hash.clone(),
                });
            }
            Action::Prepare => {
                let row = self.selected_row()?;
                ensure!(row.active(), "Choose the preferred variant first.");
                let project = clean_project(desk)?;
                let plan = project.prepare_embed(self.registry()?, &row.token)?;
                ensure!(
                    plan.content_hash() == row.hash,
                    "The definition changed. Reload the registry."
                );
                self.review = Some(Review::Embed {
                    name: row.token.clone(),
                    plan: Box::new(plan),
                });
            }
            Action::Confirm => self.confirm(desk)?,
        }
        Ok(())
    }

    fn selected_row(&self) -> Result<&Variant> {
        self.rows
            .get(self.selected)
            .context("Select a faceplate first.")
    }

    fn confirm(&mut self, desk: &mut Desk) -> Result<()> {
        let registry = self.registry.as_mut().context("Choose a registry first.")?;
        let review = self.review.as_ref().context("Review the changes first.")?;
        let focus = match review {
            Review::Capture(review) => {
                let result = registry.add_reviewed(review)?;
                self.status = format!(
                    "{} added  ·  {} already registered  ·  {} types with variants",
                    result["added"], result["existing"], result["conflicts"]
                );
                review
                    .candidates()
                    .iter()
                    .find(|e| e["existing"] == false)
                    .map(|e| text(&e["contentHash"]).to_owned())
            }
            Review::Preference { token, hash } => {
                registry.select_reviewed(token, hash)?;
                self.status = format!("Preferred variant saved for {token}");
                Some(hash.clone())
            }
            Review::Embed { plan, .. } => {
                let project = clean_project(desk)?;
                let saved = registry.with_current(|| plan.save(project))?;
                // Never offer to repeat an already committed save. Installing a
                // new document also clears any approval for running scripts.
                self.clear(false);
                desk.stop_scripts();
                match Document::from_project(&saved) {
                    Ok(doc) => {
                        let screen = desk
                            .doc
                            .screens
                            .get(desk.screen)
                            .and_then(|s| s["sourcePath"].as_str())
                            .and_then(|path| {
                                doc.screens.iter().position(|s| s["sourcePath"] == path)
                            });
                        desk.install(doc, Some(saved));
                        if let Some(i) = screen {
                            desk.switch_screen(i);
                        }
                        desk.status = "Faceplate embedded · Project saved".into();
                    }
                    Err(e) => {
                        desk.install(Document::default(), None);
                        desk.error = Some(format!(
                            "Project saved. Reopen {} to refresh the preview. {e:#}",
                            saved.root().display()
                        ));
                        desk.status = "Project saved · Reopen to refresh".into();
                    }
                }
                return Ok(());
            }
        };
        self.review = None;
        self.refresh(focus.as_deref());
        Ok(())
    }

    fn view(&mut self, ui: &mut egui::Ui, desk: &Desk) -> Option<Action> {
        let mut action = None;
        ui.horizontal(|ui| {
            ui.heading("Faceplate registry");
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                if ui.button("Close").clicked() {
                    action = Some(Action::Close);
                }
            });
        });
        if let Some(error) = &self.error {
            egui::ScrollArea::vertical()
                .id_salt("error")
                .max_height(52.)
                .show(ui, |ui| {
                    ui.colored_label(Color::DARK_RED, error);
                });
        } else if !self.status.is_empty() {
            ui.colored_label(ACCENT, &self.status);
        }
        let Some(registry) = &self.registry else {
            section(ui, "Registry folder");
            ui.label("Use a dedicated registry or an empty folder outside the project. Reviewing a capture leaves the folder unchanged.");
            choose_folder(ui, &mut self.folder, "Choose a faceplate registry");
            if primary(ui, "Open registry") {
                action = Some(Action::Open);
            }
            return action;
        };
        ui.add(egui::Label::new(registry.root().display().to_string()).truncate())
            .on_hover_text(registry.root().display().to_string());
        ui.separator();
        if let Some(review) = &self.review {
            return review.show(ui, registry, desk).or(action);
        }
        ui.horizontal(|ui| {
            ui.add(
                egui::TextEdit::singleline(&mut self.query)
                    .desired_width(ui.available_width() - 335.)
                    .hint_text("Filter by type or hash"),
            );
            ui.small(format!("{} definitions", self.rows.len()));
            if ui.button("Reload").clicked() {
                action = Some(Action::Reload);
            }
            if ui.button("Change folder…").clicked() {
                action = Some(Action::Change);
            }
        });
        let query = self.query.trim().to_lowercase();
        let rows: Vec<_> = self
            .rows
            .iter()
            .enumerate()
            .filter(|(_, r)| {
                query.is_empty()
                    || r.token.to_lowercase().contains(&query)
                    || r.hash.contains(&query)
            })
            .collect();
        if !rows.iter().any(|(i, _)| *i == self.selected)
            && let Some((i, _)) = rows.first()
        {
            self.selected = *i;
        }
        if rows.is_empty() {
            ui.label(if self.rows.is_empty() {
                "No definitions yet. Review a decoded capture below."
            } else {
                "No matching definitions."
            });
        } else {
            let height = (ui.ctx().content_rect().height() - 466.).clamp(78., 245.);
            egui::ScrollArea::vertical()
                .id_salt("definitions")
                .max_height(height)
                .show_rows(ui, 26., rows.len(), |ui, range| {
                    for &(i, row) in &rows[range] {
                        let state = if row.preferred {
                            "Preferred"
                        } else if row.count > 1 {
                            "Variant"
                        } else {
                            "Ready"
                        };
                        ui.push_id(i, |ui| {
                            ui.horizontal(|ui| {
                                let name = egui::Button::selectable(i == self.selected, &row.token)
                                    .truncate();
                                if ui
                                    .add_sized([ui.available_width() - 260., 26.], name)
                                    .on_hover_text(&row.token)
                                    .clicked()
                                {
                                    self.selected = i;
                                }
                                ui.monospace(&row.hash[..12]);
                                ui.colored_label(if row.active() { ACCENT } else { MUTED }, state);
                                if !array(&row.entry["missingGraphics"]).is_empty()
                                    || !array(&row.entry["warnings"]).is_empty()
                                {
                                    ui.colored_label(Color::DARK_RED, "Issues");
                                }
                            });
                        });
                    }
                });
            let row = &self.rows[self.selected];
            egui::ScrollArea::vertical()
                .id_salt(("detail", self.selected))
                .max_height(75.)
                .show(ui, |ui| {
                    details(ui, &row.entry);
                    if row.count > 1 && registry.preference(&row.token).is_none() {
                        ui.label("Choose a preferred variant before embedding this type.");
                    }
                });
            ui.horizontal_wrapped(|ui| {
                if ui
                    .add_enabled(
                        row.count > 1 && !row.preferred,
                        egui::Button::new("Set preference…"),
                    )
                    .clicked()
                {
                    action = Some(Action::Prefer);
                }
                let project = clean_project(desk);
                if ui
                    .add_enabled(
                        row.active() && project.is_ok(),
                        egui::Button::new("Embed in project…"),
                    )
                    .clicked()
                {
                    action = Some(Action::Prepare);
                }
                if let Err(e) = project {
                    ui.small(e.to_string());
                }
            });
        }
        ui.separator();
        section(ui, "Faceplate capture");
        ui.small("Choose a compiled I/<id>/Saved folder or a decoded capture with versioned JSON and graphics.");
        choose_folder(ui, &mut self.capture, "Choose a capture or Saved folder");
        if primary(ui, "Review capture") {
            action = Some(Action::Inspect);
        }
        action
    }
}

fn details(ui: &mut egui::Ui, entry: &Value) {
    ui.monospace(text(&entry["contentHash"]));
    if let Some(guid) = entry["versionGuid"].as_str() {
        ui.small(format!("Version GUID  {guid}"));
    }
    for file in array(&entry["missingGraphics"]) {
        ui.colored_label(Color::DARK_RED, format!("Missing graphic  {}", text(file)));
    }
    for warning in array(&entry["warnings"]) {
        ui.colored_label(
            Color::DARK_RED,
            format!(
                "{}  ·  {}",
                text(&warning["code"]),
                text(&warning["message"])
            ),
        );
    }
}

impl Review {
    fn show(&self, ui: &mut egui::Ui, registry: &Registry, desk: &Desk) -> Option<Action> {
        let mut confirm = None;
        egui::ScrollArea::vertical().id_salt("review").max_height((ui.ctx().content_rect().height()-264.).max(120.)).show(ui,|ui|{
            match self {
                Review::Capture(review)=>{
                    section(ui,"Review faceplate capture");
                    ui.label(review.source().display().to_string());
                    let count=review.candidates().iter().filter(|e|e["existing"]==false).count();
                    ui.label(format!("{count} new definitions  ·  {} issues",review.diagnostics().len()));
                    for issue in review.diagnostics() {
                        ui.colored_label(Color::DARK_RED,format!("{}  ·  {}",text(&issue["path"]),text(&issue["message"])));
                    }
                    for entry in review.candidates() {
                        ui.separator();
                        let state=if entry["existing"]==true {"Already registered"}else if entry["conflict"]==true {"New variant"}else{"New"};
                        ui.strong(format!("{}  ·  {state}",text(&entry["containedType"])));
                        ui.small(format!("{} graphics{}",entry["graphics"],if entry["decodedXml"]==true {"  ·  Decoded XML"}else{""}));
                        details(ui,entry);
                    }
                    if count>0 {
                        ui.separator();
                        ui.label("Adds the listed new definitions, including any with missing graphics. Invalid definitions are skipped. Existing preferences stay unchanged.");
                        confirm=Some("Add to registry");
                    }
                }
                Review::Preference{token,hash}=>{
                    section(ui,"Preferred variant");
                    ui.strong(token);
                    if let Some(old)=registry.preference(token) {
                        ui.label("Current choice");
                        ui.monospace(old);
                    }
                    ui.label("New choice");
                    ui.monospace(hash);
                    ui.label("Future resolutions in this registry will use this definition. Existing projects keep their embedded copies.");
                    confirm=Some("Save preference");
                }
                Review::Embed{name,plan}=>{
                    section(ui,"Embed faceplate");
                    ui.strong(name);
                    ui.monospace(plan.content_hash());
                    if let Ok(project)=clean_project(desk) {
                        ui.label(project.root().display().to_string());
                        ui.label(plan.summary());
                        ui.label("Saving updates the project immediately and resets simulation and draft history. Scripts stay off.");
                        confirm=Some("Embed and save");
                    }
                }
            }
        });
        let mut action = None;
        ui.horizontal(|ui| {
            if ui.button("Back").clicked() {
                action = Some(Action::Back);
            }
            if let Some(label) = confirm
                && primary(ui, label)
            {
                action = Some(Action::Confirm);
            }
        });
        action
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use deifinu::editor;
    use std::fs;

    #[test]
    fn reviews_addition_and_preference_before_embedding_in_a_clean_project() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().canonicalize()?;
        let capture = root.join("capture");
        let project = root.join("Panel.deifinu");
        let registry = root.join("registry");
        editor::create(&project, None)?;
        let mut desk = Desk::default();
        desk.open(&project)?;
        let base = desk.project.as_ref().unwrap().revision();
        let mut manager = Manager {
            visible: true,
            folder: registry.to_string_lossy().into(),
            capture: capture.to_string_lossy().into(),
            ..Default::default()
        };
        manager.act(Action::Open, &mut desk)?;
        let version = capture.join("Motor/v1.0");
        fs::create_dir_all(&version)?;
        for width in [24, 48] {
            let definition = serde_json::json!({"type":"Motor","compiledName":"Motor_V_1_0","version":"1.0",
                "faceplate":{"properties":{"Width":width,"Height":48}},"screenItems":[]});
            fs::write(version.join("Motor.json"), definition.to_string())?;
            manager.act(Action::Inspect, &mut desk)?;
            if width == 24 {
                assert!(!registry.exists());
                manager.act(Action::Back, &mut desk)?;
                assert!(manager.act(Action::Confirm, &mut desk).is_err());
                manager.act(Action::Inspect, &mut desk)?;
            }
            manager.act(Action::Confirm, &mut desk)?;
        }
        assert_eq!(manager.rows.len(), 2);
        assert!(manager.act(Action::Prepare, &mut desk).is_err());
        let hash = manager.selected_row()?.hash.clone();
        manager.act(Action::Prefer, &mut desk)?;
        assert!(
            Registry::open(&registry)?
                .preference("Motor_V_1_0")
                .is_none()
        );
        manager.act(Action::Confirm, &mut desk)?;
        assert_eq!(
            Registry::open(&registry)?.preference("Motor_V_1_0"),
            Some(hash.as_str())
        );

        desk.set_simulation(true);
        assert!(manager.act(Action::Prepare, &mut desk).is_err());
        desk.set_simulation(false);
        manager.act(Action::Prepare, &mut desk)?;
        assert_eq!(Project::open(&project)?.revision(), base);
        let other = &manager.rows[1 - manager.selected];
        Registry::open(&registry)?.select(&other.token, &other.hash)?;
        assert!(manager.act(Action::Confirm, &mut desk).is_err());
        assert_eq!(Project::open(&project)?.revision(), base);
        manager.act(Action::Back, &mut desk)?;
        manager.act(Action::Reload, &mut desk)?;
        manager.selected = manager.rows.iter().position(Variant::active).unwrap();
        manager.act(Action::Prepare, &mut desk)?;
        manager.act(Action::Confirm, &mut desk)?;
        assert!(!manager.open() && desk.editing() && !desk.dirty() && !desk.scripts.running());
        assert_eq!(desk.doc.definitions.len(), 1);
        assert_eq!(
            desk.project.as_ref().unwrap().revision(),
            Project::open(&project)?.revision()
        );
        editor::undo(&project)?;
        assert_eq!(Project::open(&project)?.revision(), base);
        Ok(())
    }
}
