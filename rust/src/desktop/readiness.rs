//! Compare two in-memory snapshots. This panel has no Openness client and
//! produces no approval token or executable import plan.
mod handoff;
use super::*;
use deifinu::vci::Workspace;

#[derive(Default)]
pub(super) struct Comparison {
    review: Option<handoff::Review>,
    device: Option<String>,
    result: Option<Value>,
}

impl Comparison {
    pub(super) fn reviewing(&self) -> bool {
        self.review.is_some()
    }

    pub(super) fn show(
        &mut self,
        ui: &mut egui::Ui,
        project: &Project,
        workspace: &Workspace,
        ready: bool,
    ) -> Result<()> {
        if let Some(review) = &mut self.review {
            if review.show(ui, project, ready)? {
                self.review = None;
            }
            return Ok(());
        }
        ui.separator();
        ui.strong("Compare with open project");
        ui.small("Checks all screen packages against this workspace snapshot. This does not authorize or perform an import.");
        let devices = workspace.readiness_devices();
        if devices.is_empty() {
            ui.label("No device with exported screens was found.");
            return Ok(());
        }
        let mut error = None;
        ui.horizontal_wrapped(|ui| {
            egui::ComboBox::from_id_salt("comparison target")
                .selected_text(self.device.as_deref().unwrap_or("Choose a device…"))
                .show_ui(ui, |ui| {
                    for path in &devices {
                        if ui
                            .selectable_value(&mut self.device, Some(path.to_owned()), path)
                            .changed()
                        {
                            self.result = None;
                        }
                    }
                });
            if ui
                .add_enabled(self.device.is_some(), egui::Button::new("Compare screens"))
                .clicked()
                && let Some(device) = self.device.as_deref()
            {
                self.result = None;
                match project.readiness(workspace, device) {
                    Ok(report) => self.result = Some(report),
                    Err(e) => error = Some(e),
                }
            }
        });
        if let Some(e) = error {
            return Err(e);
        }
        if workspace.from_folder()
            && ui
                .add_enabled(
                    ready && self.device.is_some(),
                    egui::Button::new("Review SIMATIC SD handoff…"),
                )
                .on_disabled_hover_text(
                    "Choose a device, then finish and save all edits in Edit mode.",
                )
                .clicked()
            && let Some(device) = self.device.as_deref()
        {
            self.review = Some(handoff::Review::start(project, workspace, device)?);
        }
        if let Some(report) = &self.result {
            if report["projectRevision"] != project.revision() {
                ui.label("The project changed. Compare again.");
                return Ok(());
            }
            egui::ScrollArea::vertical()
                .id_salt("readiness")
                .max_height(200.)
                .show(ui, |ui| {
                    diagnostics(ui, report);
                    for (i, screen) in array(&report["screens"]).iter().enumerate() {
                        let state = match text(&screen["status"]) {
                            "unchanged" => "Unchanged",
                            "new" => "New screen",
                            "review" => "Review replacement",
                            _ => "Blocked",
                        };
                        ui.push_id(i, |ui| {
                            ui.collapsing(format!("{state} · {}", text(&screen["name"])), |ui| {
                                ui.monospace(text(&screen["sourcePath"]));
                                diagnostics(ui, screen);
                                for (key, label) in [
                                    ("changedFiles", "Project edits"),
                                    ("changedTargetFiles", "Changes in export"),
                                ] {
                                    for path in array(&screen[key]) {
                                        ui.label(format!("{label} · {}", text(path)));
                                    }
                                }
                            });
                        });
                    }
                });
        }
        Ok(())
    }
}

fn diagnostics(ui: &mut egui::Ui, report: &Value) {
    for entry in array(&report["diagnostics"]) {
        ui.colored_label(Color::from_rgb(169, 61, 23), text(&entry["message"]));
    }
}
