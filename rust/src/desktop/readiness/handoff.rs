//! Make approval an explicit, per-review action in the desktop. This UI has
//! no worker connection. It can only create files in a new directory.
use super::*;
use deifinu::editor::Handoff;
use std::collections::BTreeSet;

pub(super) struct Review {
    handoff: Handoff,
    confirmed: BTreeSet<usize>,
    fresh: bool,
    output: String,
    readback: String,
    results: Option<Vec<String>>,
    preview: Option<(String, String)>,
}

impl Review {
    pub(super) fn start(project: &Project, workspace: &Workspace, device: &str) -> Result<Self> {
        Ok(Self {
            handoff: Handoff::review(project, workspace, device)?,
            confirmed: BTreeSet::new(),
            fresh: false,
            output: String::new(),
            readback: String::new(),
            results: None,
            preview: None,
        })
    }

    fn review_items(&mut self, ui: &mut egui::Ui) -> bool {
        let plan = self.handoff.plan();
        let mut complete = true;
        for warning in array(&plan["warnings"]) {
            ui.colored_label(ui.visuals().warn_fg_color, text(&warning["message"]));
        }
        for (i, p) in array(&plan["items"]).iter().enumerate() {
            let action = text(&p["action"]);
            let name = text(&p["name"]);
            ui.push_id(i, |ui| {
                ui.strong(format!("{}  ·  {}  ·  {name}", text(&p["kind"]), action));
                for (key, label) in [("approved", "Planned files"), ("backup", "Target backup")] {
                    if let Some(files) = p[key].as_object().filter(|o| !o.is_empty()) {
                        ui.weak(label);
                        for (file, digest) in files {
                            if ui.link(file).on_hover_text(text(digest)).clicked()
                                && let Some(data) =
                                    self.handoff.review_text(i, file, key == "backup")
                            {
                                self.preview = Some((format!("{label} · {file}"), data));
                            }
                        }
                    }
                }
                if action != "create" && self.handoff.published().is_none() {
                    let mut allow = self.confirmed.contains(&i);
                    let verb = if action == "merge" {
                        "Merge changes into"
                    } else {
                        "Replace"
                    };
                    if ui.checkbox(&mut allow, format!("{verb} {name}")).changed() {
                        if allow {
                            self.confirmed.insert(i);
                        } else {
                            self.confirmed.remove(&i);
                        }
                    }
                    complete &= allow;
                }
                ui.separator();
            });
        }
        complete
    }

    fn inspect(&mut self, ui: &mut egui::Ui) -> bool {
        let Some((title, source)) = &self.preview else {
            return false;
        };
        if ui.button("Back to review").clicked() {
            self.preview = None;
            return true;
        }
        ui.strong(title);
        ui.weak("Read only. Scripts do not run in this view.");
        egui::ScrollArea::both()
            .id_salt(("handoff-source", title))
            .max_height(380.)
            .show(ui, |ui| {
                let mut view = source.as_str();
                ui.add(
                    egui::TextEdit::multiline(&mut view)
                        .code_editor()
                        .desired_width(680.),
                );
            });
        true
    }

    pub(super) fn show(
        &mut self,
        ui: &mut egui::Ui,
        project: &Project,
        ready: bool,
    ) -> Result<bool> {
        ui.heading("SIMATIC SD handoff");
        if self.inspect(ui) {
            return Ok(false);
        }
        let published = self.handoff.published().is_some();
        let label = if published {
            "End review"
        } else {
            "Cancel review"
        };
        if ui.button(label).clicked() {
            return Ok(true);
        }
        ui.label(format!(
            "{}  →  {}",
            project.name(),
            text(&self.handoff.plan()["device"])
        ));
        ui.monospace(self.handoff.target().display().to_string());
        ui.weak("This creates a private folder for manual import. It cannot change Portal.");
        if !published && (!ready || self.handoff.plan()["projectRevision"] != project.revision()) {
            self.fresh = false;
            self.confirmed.clear();
            ui.label(
                "The project changed or another edit is active. Finish editing and review again.",
            );
            return Ok(false);
        }
        let height = (ui.ctx().content_rect().height() * 0.32).clamp(120., 440.);
        let complete = egui::ScrollArea::vertical()
            .id_salt(self.handoff.digest())
            .max_height(height)
            .show(ui, |ui| self.review_items(ui))
            .inner;
        if let Some(path) = self.handoff.published() {
            ui.strong("Handoff exported");
            ui.monospace(path.display().to_string());
            ui.label("Follow instructions.txt. Keep this review open to compare a fresh export after import.");
            ui.small(format!("Plan SHA-256  {}", self.handoff.digest()));
            ui.horizontal(|ui| {
                if ui.text_edit_singleline(&mut self.readback).changed() {
                    self.results = None;
                }
                if ui.button("Browse…").clicked()
                    && let Some(dir) = rfd::FileDialog::new().pick_folder()
                {
                    self.readback = dir.display().to_string();
                    self.results = None;
                }
            });
            if ui
                .add_enabled(
                    !self.readback.trim().is_empty(),
                    egui::Button::new("Compare fresh export after import"),
                )
                .clicked()
            {
                self.results = None;
                self.results = Some(self.handoff.compare_export(Path::new(&self.readback))?);
            }
            if let Some(differences) = &self.results {
                if differences.is_empty() {
                    ui.label("The checked packages match. Verify the display and behavior in TIA before saving.");
                } else {
                    ui.strong("Differences found. Review before saving in TIA.");
                    egui::ScrollArea::vertical()
                        .max_height(115.)
                        .show(ui, |ui| {
                            for message in differences {
                                ui.label(message);
                            }
                        });
                }
            }
        } else {
            ui.checkbox(
                &mut self.fresh,
                "I confirm this is a complete, fresh export of the intended device.",
            );
            ui.horizontal(|ui| {
                ui.add(
                    egui::TextEdit::singleline(&mut self.output).hint_text("New handoff folder"),
                );
                if ui.button("Browse…").clicked()
                    && let Some(path) = rfd::FileDialog::new()
                        .set_title("Choose a new handoff folder name")
                        .set_file_name("Handoff")
                        .save_file()
                {
                    self.output = path.display().to_string();
                }
            });
            let enable = complete && self.fresh && !self.output.trim().is_empty();
            if ui
                .add_enabled(enable, egui::Button::new("Approve export"))
                .clicked()
            {
                self.handoff.publish(
                    project,
                    Path::new(&self.output),
                    self.fresh,
                    &self.confirmed,
                )?;
            }
        }
        Ok(false)
    }
}
