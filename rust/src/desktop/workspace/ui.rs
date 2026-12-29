use super::*;
use egui::{Key, Modifiers};

fn describe(op: &Value) -> String {
    let action = text(&op["op"]);
    let mut title = String::new();
    for (i, c) in action.chars().enumerate() {
        if i == 0 {
            title.extend(c.to_uppercase())
        } else {
            if c.is_uppercase() {
                title.push(' ');
            }
            title.extend(c.to_lowercase());
        }
    }
    let mut values = vec![title];
    for key in [
        "screen",
        "layer",
        "item",
        "name",
        "toLayer",
        "path",
        "property",
        "interfaceName",
    ] {
        if let Some(value) = op[key].as_str().filter(|v| !v.is_empty()) {
            values.push(value.to_owned());
        }
    }
    if action == "moveItemBy" {
        values.push(format!("Δx {}  Δy {}", op["dx"], op["dy"]));
    }
    if action == "resizeItem" {
        values.push(format!("{} × {}", op["width"], op["height"]));
    }
    values.join("  ·  ")
}

pub(crate) fn describe_batch(ui: &mut egui::Ui, request: &Value) {
    let ops = array(&request["operations"]);
    if ops.len() > 1 {
        section(ui, &format!("{} operations", ops.len()));
        for (i, op) in ops.iter().enumerate() {
            ui.label(format!("{}. {}", i + 1, describe(op)));
        }
    } else if let Some(op) = ops.first() {
        ui.small(describe(op));
    }
}

fn requests<'a>(ui: &mut egui::Ui, batches: impl Iterator<Item = &'a Value>) {
    for (i, request) in batches.enumerate() {
        let ops = array(&request["operations"]);
        let action = match ops {
            [op] => describe(op),
            many => format!("{} operations", many.len()),
        };
        ui.push_id(i, |ui| {
            ui.collapsing(format!("{}. {action}", i + 1), |ui| {
                if let Some(screen) = request["screen"].as_str() {
                    ui.label(screen);
                }
                describe_batch(ui, request);
                ui.monospace(serde_json::to_string_pretty(request).unwrap());
            });
        });
    }
}

impl Desk {
    pub(crate) fn workspace_modal(&self) -> bool {
        self.draft.dialog.is_some()
            || self.registry_ui.open()
            || self.usages.open()
            || self.live.open()
            || self.draft.disk.open()
            || self.script_drafts.open()
    }

    pub(crate) fn set_simulation(&mut self, simulate: bool) {
        self.stop_scripts();
        if simulate {
            self.draft.link = Default::default();
        } else if self.inspected.as_ref().is_some_and(|a| !a.route.is_empty()) {
            // Nested simulation selections have no editable row on this screen.
            self.inspected = None;
            self.selected = None;
        }
        self.draft.simulate = simulate;
        self.arrange.clear_selection();
        self.toolbox.cancel();
        self.status = if simulate {
            "Inspect · Scripts off"
        } else {
            "Editing project"
        }
        .into();
    }

    pub(crate) fn project_toolbar(&mut self, ui: &mut egui::Ui) {
        if self.draft.read_only {
            ui.strong("Read only");
            ui.label("Reopen the project to edit it.");
            return;
        }
        let edit = self.editing();
        if ui.selectable_label(edit, "Edit").clicked() && !edit {
            self.set_simulation(false);
        }
        if ui.selectable_label(!edit, "Simulate").clicked() && edit {
            self.set_simulation(true);
        }
        ui.separator();
        if self.editing() {
            self.link_menu(ui);
            self.disk_status(ui);
            if ui.button("New screen…").clicked() {
                self.new_screen();
            }
            if ui
                .add_enabled(self.draft.history.can_undo(), egui::Button::new("Undo"))
                .on_hover_text("Undo a draft edit (Ctrl or Command + Z)")
                .clicked()
            {
                let result = self.history_step(false);
                self.report(result);
            }
            if ui
                .add_enabled(self.draft.history.can_redo(), egui::Button::new("Redo"))
                .on_hover_text("Redo a draft edit (Ctrl or Command + Shift + Z)")
                .clicked()
            {
                let result = self.history_step(true);
                self.report(result);
            }
        }
        if !self.script_drafts.is_empty()
            && ui
                .button(format!("Script drafts ({})…", self.script_drafts.count()))
                .clicked()
        {
            self.show_script_drafts(false);
        }
        if self.dirty() {
            let count = self.draft.history.applied().len();
            ui.strong(if count == 1 {
                "1 unsaved edit".to_owned()
            } else {
                format!("{count} unsaved edits")
            });
            if primary(ui, "Save project…") {
                self.stop_scripts();
                self.draft.dialog = Some(Dialog::Save);
            }
            if ui.button("Discard draft…").clicked() {
                self.stop_scripts();
                self.draft.dialog = Some(Dialog::Discard);
            }
        } else if self.script_drafts.is_empty() {
            ui.label("No unsaved changes");
        }
    }

    pub(crate) fn workspace_input(&mut self, ctx: &egui::Context) {
        if !self.draft.closing && ctx.input(|i| i.viewport().close_requested()) {
            if self.edit.is_some() {
                ctx.send_viewport_cmd(egui::ViewportCommand::CancelClose);
                self.error = Some("Finish or cancel the open edit before closing Deifinu.".into());
            } else if !self.script_drafts.is_empty() {
                ctx.send_viewport_cmd(egui::ViewportCommand::CancelClose);
                if !self.workspace_modal() {
                    self.show_script_drafts(true);
                }
            } else if self.dirty() {
                ctx.send_viewport_cmd(egui::ViewportCommand::CancelClose);
                self.stop_scripts();
                self.draft.dialog = Some(Dialog::Close);
            }
        }
        if !self.editing()
            || self.edit.is_some()
            || self.workspace_modal()
            || self.error.is_some()
            || self.path.is_some()
            || self.workspace.is_some()
            || ctx.memory(|m| m.top_modal_layer().is_some())
            || egui::Popup::is_any_open(ctx)
            || ctx
                .memory(|m| m.focused())
                .is_some_and(|id| egui::TextEdit::load_state(ctx, id).is_some())
        {
            return;
        }
        let action = ctx.input_mut(|i| {
            if i.consume_key(Modifiers::COMMAND | Modifiers::SHIFT, Key::Z)
                || i.consume_key(Modifiers::COMMAND, Key::Y)
            {
                Some(true)
            } else if i.consume_key(Modifiers::COMMAND, Key::Z) {
                Some(false)
            } else {
                if i.consume_key(Modifiers::COMMAND, Key::S) {
                    if self.dirty() {
                        self.draft.dialog = Some(Dialog::Save);
                    } else if !self.script_drafts.is_empty() {
                        self.script_drafts.show(false);
                    }
                }
                None
            }
        });
        if let Some(redo) = action
            && if redo {
                self.draft.history.can_redo()
            } else {
                self.draft.history.can_undo()
            }
        {
            let result = self.history_step(redo);
            self.report(result);
        }
    }

    fn save_review(&self, ui: &mut egui::Ui) {
        let Some(p) = self.project.as_ref() else {
            return;
        };
        ui.heading("Review project changes");
        self.script_drafts.warning(ui);
        ui.label(p.root().display().to_string());
        ui.label("Saving writes all applied edits as one transaction and resets the simulator.");
        egui::ScrollArea::vertical()
            .max_height(ui.ctx().content_rect().height() * 0.55)
            .show(ui, |ui| {
                section(ui, "Applied edits");
                requests(ui, self.draft.history.applied().iter().map(|s| &s.request));
                section(ui, "Files to save");
                for (path, content) in p.pending() {
                    let action = if content.is_some() { "Write" } else { "Remove" };
                    ui.monospace(format!("{action}  {path}"));
                }
            });
    }

    pub(crate) fn workspace_dialog(&mut self, ctx: &egui::Context) {
        self.disk_dialog(ctx);
        let Some(dialog) = self.draft.dialog.take() else {
            return;
        };
        let response = egui::Modal::new(egui::Id::unique("project workspace")).show(ctx, |ui| {
            ui.set_width(540.);
            self.show_dialog(ui, &dialog)
        });
        let result = match response.inner {
            Some(Choice::Cancel) => return,
            Some(Choice::Save) => self.publish(Changes::new(), None),
            Some(Choice::CompareObjects) => self.review_disk(),
            Some(Choice::CheckDisk) => self.review_external_edits(),
            Some(Choice::Refresh) => {
                let Dialog::Refresh(review) = &dialog else {
                    unreachable!()
                };
                self.refresh_draft(review)
            }
            Some(Choice::Discard) => self.discard_draft(),
            Some(Choice::Open(next)) => {
                self.draft.dialog = Some(next);
                return;
            }
            Some(Choice::OpenReadOnly) => self.resolve_copy(false),
            Some(Choice::Forget) => self.resolve_copy(true),
            Some(Choice::ReviewRecovery) => {
                self.draft.recovery = None;
                self.check_recovery();
                return;
            }
            Some(Choice::Restore) => {
                let Dialog::Recover(record) = &dialog else {
                    unreachable!()
                };
                self.restore_draft(record)
            }
            Some(Choice::Export) => {
                self.choose(actions::Purpose::ExportProject);
                return;
            }
            Some(Choice::Close) => {
                if matches!(dialog, Dialog::Close)
                    && let Err(e) = self.verify_close()
                {
                    self.draft.dialog = Some(Dialog::CloseConflict(format!("{e:#}")));
                    return;
                }
                self.draft.closing = true;
                ctx.send_viewport_cmd(egui::ViewportCommand::Close);
                return;
            }
            None => {
                if matches!(
                    dialog,
                    Dialog::Recover(_) | Dialog::Conflict(_) | Dialog::Forget
                ) || !response.should_close()
                {
                    self.draft.dialog = Some(dialog);
                }
                return;
            }
        };
        if let Err(e) = result {
            self.draft.dialog = Some(dialog);
            self.error = Some(format!("{e:#}"));
        }
    }

    fn show_dialog(&self, ui: &mut egui::Ui, dialog: &Dialog) -> Option<Choice> {
        match dialog {
            Dialog::Refresh(review) => review.show(ui),
            Dialog::Save => self.save_review(ui),
            Dialog::Forget => {
                ui.heading("Discard the recovery copy?");
                ui.label("The unsaved edits in this copy will be removed. The saved project stays unchanged.");
            }
            Dialog::Discard => {
                ui.heading("Discard all applied edits?");
                self.script_drafts.warning(ui);
                ui.label("This removes the recovery copy and reopens the saved project.");
            }
            Dialog::CloseConflict(reason) => {
                ui.heading("This draft may not reopen");
                ui.label(reason);
                ui.label("Export a ZIP to keep a separate editable copy. Closing now may lose the unsaved changes in this window.");
            }
            Dialog::Close => {
                ui.heading("Close with unsaved edits?");
                ui.label("The recovery copy contains applied edits. Open this same project to restore them.");
            }
            Dialog::Recover(_) | Dialog::Conflict(_) => {
                ui.heading("Project recovery");
                ui.label(self.project.as_ref()?.root().display().to_string());
                if let Dialog::Recover(record) = dialog {
                    ui.label("Review the unsaved edits. Restoring checks them again and leaves the saved project unchanged. Scripts stay off.");
                    egui::ScrollArea::vertical()
                        .max_height(ui.ctx().content_rect().height() * 0.5)
                        .show(ui, |ui| {
                            requests(ui, record.requests.iter());
                        });
                } else if let Dialog::Conflict(message) = dialog {
                    ui.label(message);
                    ui.label("The desktop cannot safely restore this copy. Keep .editor/native-draft.json to review the edits separately.");
                }
            }
        }
        let mut choice = None;
        ui.horizontal_wrapped(|ui| {
            let mut select = |label: &str, action: Choice, highlight: bool| {
                let clicked = if highlight {
                    primary(ui, label)
                } else {
                    ui.button(label).clicked()
                };
                if clicked {
                    choice = Some(action);
                }
            };
            match dialog {
                Dialog::Save => {
                    select("Save project", Choice::Save, true);
                    select("Check external changes…", Choice::CheckDisk, false);
                    select("Cancel", Choice::Cancel, false);
                }
                Dialog::Refresh(review) => {
                    if review.can_replay() {
                        select("Reapply draft", Choice::Refresh, true);
                    } else if self.script_drafts.is_empty() {
                        select("Review overlaps…", Choice::CompareObjects, true);
                    }
                    select("Back to review", Choice::Open(Dialog::Save), false);
                    select("Cancel", Choice::Cancel, false);
                }
                Dialog::Forget => {
                    select("Discard recovery copy", Choice::Forget, false);
                    select("Back to recovery", Choice::ReviewRecovery, true);
                }
                Dialog::Discard => {
                    select("Discard draft", Choice::Discard, false);
                    select("Keep editing", Choice::Cancel, true);
                }
                Dialog::CloseConflict(_) => {
                    select("Export project ZIP…", Choice::Export, true);
                    select("Close without saving", Choice::Close, false);
                    select("Keep editing", Choice::Cancel, false);
                }
                Dialog::Close => {
                    select("Close and keep draft", Choice::Close, false);
                    select("Review and save…", Choice::Open(Dialog::Save), false);
                    select("Keep editing", Choice::Cancel, true);
                }
                Dialog::Recover(_) | Dialog::Conflict(_) => {
                    if matches!(dialog, Dialog::Recover(_)) {
                        select("Restore draft", Choice::Restore, true);
                    }
                    select("Open read only", Choice::OpenReadOnly, false);
                    if self.draft.recovery.is_some() {
                        select("Discard recovery copy", Choice::Open(Dialog::Forget), false);
                    }
                }
            }
        });
        choice
    }
}

enum Choice {
    CheckDisk,
    CompareObjects,
    Refresh,
    Save,
    Cancel,
    Open(Dialog),
    Close,
    Discard,
    Forget,
    Export,
    ReviewRecovery,
    Restore,
    OpenReadOnly,
}
