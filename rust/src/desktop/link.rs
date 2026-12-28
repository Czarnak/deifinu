//! An editor-only link. Only the UI thread can apply a checked draft step.
use super::*;
use deifinu::{
    batch, editor,
    link::{Reply, Request, Server},
};
use std::time::{Duration, Instant};

#[derive(Default)]
pub(super) struct Link(Option<Server>);

impl Desk {
    fn link_available(&self) -> bool {
        self.editing()
            && !self.workspace_modal()
            && self.script_drafts.is_empty()
            && self.edit.is_none()
            && self.path.is_none()
            && self.workspace.is_none()
            && self.error.is_none()
            && self.details.is_none()
            && !self.view.information_open()
            && !self.tag_panel.log_open
    }

    pub(crate) fn link_menu(&mut self, ui: &mut egui::Ui) {
        let label = match &self.draft.link.0 {
            None => "Live link",
            Some(server) if server.paused() => "Link paused",
            Some(_) => "Link on",
        };
        ui.menu_button(label, |ui| {
            ui.set_max_width(315.);
            ui.label("The local CLI can preview and apply unsaved edits, including scripts. Review changes before saving or running scripts.");
            ui.label("Keep the key private. Anyone on this computer with the key can edit this draft.");
            ui.separator();
            if let Some(server) = self.draft.link.0.as_mut() {
                let seconds = server.remaining().as_secs();
                ui.label(format!("Expires in {}m {:02}s",seconds/60,seconds%60));
                ui.label("Copy the key into DEIFINU_LIVE_LINK in a trusted terminal. Clear the clipboard afterward.");
                if ui.button("Copy live key").clicked() {
                    ui.ctx().copy_text(server.capability());
                    self.status = "Live link key copied".into();
                    ui.close();
                }
                let action = if server.paused() {"Resume live link"} else {"Pause live link"};
                if ui.button(action).clicked() {
                    server.toggle_pause();
                    ui.close();
                }
                if ui.button("Disable live link").clicked() {
                    self.draft.link.0 = None;
                    self.status = "Live link off".into();
                    ui.close();
                }
            } else if ui.add_enabled(self.link_available(), egui::Button::new("Enable live link for 10 minutes")).clicked() {
                let result = self.enable_link();
                self.report(result);
            }
        });
    }

    fn enable_link(&mut self) -> Result<()> {
        anyhow::ensure!(
            self.link_available(),
            "Finish the open edit before enabling the live link."
        );
        let project = self.project.as_ref().context("Open a project")?;
        project.verify_draft(self.draft.recovery.as_deref())?;
        self.draft.link.0 = Some(Server::start(project.root())?);
        self.status = "Live link enabled · Copy the key from Link on".into();
        Ok(())
    }

    pub(crate) fn poll_link(&mut self, ctx: &egui::Context) {
        let Some(server) = self.draft.link.0.as_mut() else {
            return;
        };
        if server.remaining().is_zero() || !self.editing() {
            self.draft.link.0 = None;
            self.status = "Live link off".into();
            return;
        }
        ctx.request_repaint_after(Duration::from_millis(100));
        let pending = match self.draft.link.0.as_mut().unwrap().poll() {
            Ok(Some(pending)) => pending,
            Ok(None) => return,
            Err(_) => {
                self.draft.link.0 = None;
                self.status = "Live link stopped · Enable it again to reconnect".into();
                return;
            }
        };
        let reply = self.live_batch(ctx, &pending.request, pending.deadline);
        pending.answer(reply);
    }

    fn live_batch(&mut self, ctx: &egui::Context, request: &Request, deadline: Instant) -> Reply {
        if !self.link_available()
            || ctx.egui_wants_keyboard_input()
            || ctx.egui_is_using_pointer()
            || ctx.dragged_id().is_some()
            || egui::Popup::is_any_open(ctx)
            || ctx.memory(|m| m.top_modal_layer().is_some())
            || ctx.input(|i| {
                i.pointer.any_down()
                    || i.viewport().close_requested()
                    || !i.raw.dropped_files.is_empty()
                    || i.raw.events.iter().any(|e| {
                        matches!(
                            e,
                            egui::Event::Text(_)
                                | egui::Event::Paste(_)
                                | egui::Event::Key { .. }
                                | egui::Event::PointerButton { .. }
                                | egui::Event::Touch { .. }
                        )
                    })
            })
        {
            return Reply::error(
                "editor_busy",
                "Finish any open edits, dialogs or gestures in the editor first.",
            );
        }
        let Some(server) = self.draft.link.0.as_ref() else {
            return Reply::error("live_link_unavailable", "The live link has closed.");
        };
        if server.paused() {
            return Reply::error("live_link_paused", "The editor's live link is paused.");
        }
        if Instant::now() >= deadline || server.remaining().is_zero() {
            return Reply::expired();
        }
        let project = self.project.as_ref().unwrap();
        let changed = || {
            Reply::error(
                "project_changed",
                "The saved project or its recovery copy changed. Check the editor before retrying.",
            )
        };
        let verify = || project.verify_draft(self.draft.recovery.as_deref());
        if verify().is_err() {
            return changed();
        }
        let plan = match batch::apply(project, &request.batch) {
            Ok(plan) => plan,
            Err(e) => {
                return Reply::error(
                    editor::error_code(&e),
                    "Could not plan this edit against the open draft. Check the batch and screen selector.",
                );
            }
        };
        let reply = Reply::plan(project, request, &plan);
        if !reply.fits() {
            return Reply::error(
                "live_reply_too_large",
                "Reduce the batch size and try again.",
            );
        }
        if verify().is_err() {
            return changed();
        }
        if Instant::now() >= deadline {
            return Reply::expired();
        }
        if !request.dry_run
            && plan.success()
            && !plan.changes.is_empty()
            && !array(&request.batch["operations"]).is_empty()
        {
            if self.apply_checked(request.batch.clone(), plan).is_err() {
                return Reply::error(
                    "editor_failed",
                    "Cannot stage this edit safely. Check the draft and recovery in the editor.",
                );
            }
            self.status = "CLI batch applied to draft · Undo to revert".into();
        }
        reply
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn start() -> Result<(tempfile::TempDir, PathBuf, Desk)> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?.join("Panel.deifinu");
        editor::create(&root, None)?;
        let mut desk = Desk::default();
        desk.open(&root)?;
        desk.enable_link()?;
        Ok((dir, root, desk))
    }

    fn apply(desk: &mut Desk, batch: Value, dry_run: bool) -> Reply {
        let ctx = egui::Context::default();
        ctx.begin_pass(Default::default());
        let reply = desk.live_batch(
            &ctx,
            &Request { batch, dry_run },
            Instant::now() + Duration::from_secs(8),
        );
        ctx.end_pass().drop_without_applying_deltas();
        reply
    }

    fn create() -> Value {
        json!({"operations":[{"op":"createScreen","name":"Panel","width":640,"height":360}]})
    }

    #[test]
    fn preview_read_hash_guarded_apply_and_undo_share_only_the_unsaved_draft() -> Result<()> {
        let (_dir, root, mut desk) = start()?;
        let saved = desk.project.as_ref().unwrap().revision();
        let reply = apply(&mut desk, create(), true);
        assert!(reply.diagnostics.is_empty(), "{:?}", reply.diagnostics);
        assert!(!reply.changed.is_empty() && reply.data["dryRun"] == true);
        assert!(!desk.dirty() && desk.draft.recovery.is_none());
        let reply = apply(&mut desk, create(), false);
        assert!(reply.diagnostics.is_empty(), "{:?}", reply.diagnostics);
        let before = desk.project.as_ref().unwrap().revision();
        let read = json!({"screen":"Panel","operations":[]});
        let current = apply(&mut desk, read.clone(), true);
        assert!(current.changed.is_empty());
        let request = json!({"screen":"Panel","expectHash":current.hash.unwrap(),"operations":[
            {"op":"addItem","type":"HmiRectangle","name":"First"},
            {"op":"addItem","type":"HmiRectangle","name":"Second"}
        ]});
        let preview = apply(&mut desk, request.clone(), true);
        assert_eq!(desk.project.as_ref().unwrap().revision(), before);
        let applied = apply(&mut desk, request.clone(), false);
        assert!(applied.diagnostics.is_empty(), "{:?}", applied.diagnostics);
        assert_eq!(preview.hash, applied.hash);
        assert_eq!(apply(&mut desk, read, false).hash, applied.hash);
        let recovery = desk.draft.recovery.clone().unwrap();
        let stale = apply(&mut desk, request, false);
        assert_eq!(stale.diagnostics[0]["code"], "stale_hash");
        assert!(stale.changed.is_empty());
        assert_eq!(desk.draft.recovery.as_ref(), Some(&recovery));
        assert_eq!(Project::open(&root)?.revision(), saved);
        assert_eq!(Project::open(&root)?.read_recovery()?, Some(recovery));
        assert!(!desk.scripts.running());
        let ctx = egui::Context::default();
        ctx.begin_pass(egui::RawInput {
            events: vec![egui::Event::Key {
                key: egui::Key::Z,
                physical_key: None,
                pressed: true,
                repeat: false,
                modifiers: egui::Modifiers::COMMAND,
            }],
            ..Default::default()
        });
        desk.workspace_input(&ctx);
        ctx.end_pass().drop_without_applying_deltas();
        assert_eq!(desk.project.as_ref().unwrap().revision(), before);
        assert!(desk.draft.link.0.is_some());
        // Only a manual save may publish the draft, and it drops the link.
        desk.publish(Default::default(), None)?;
        assert!(desk.draft.link.0.is_none());
        assert_eq!(Project::open(&root)?.revision(), before);
        Ok(())
    }

    #[test]
    fn busy_paused_expired_and_conflicting_requests_leave_the_draft_untouched() -> Result<()> {
        let (_dir, root, mut desk) = start()?;
        desk.new_screen();
        assert_eq!(
            apply(&mut desk, create(), false).diagnostics[0]["code"],
            "editor_busy"
        );
        desk.edit = None;
        desk.draft.link.0.as_mut().unwrap().toggle_pause();
        assert_eq!(
            apply(&mut desk, create(), false).diagnostics[0]["code"],
            "live_link_paused"
        );
        desk.draft.link.0.as_mut().unwrap().toggle_pause();
        let ctx = egui::Context::default();
        ctx.begin_pass(Default::default());
        let reply = desk.live_batch(
            &ctx,
            &Request {
                batch: create(),
                dry_run: false,
            },
            Instant::now(),
        );
        ctx.end_pass().drop_without_applying_deltas();
        assert_eq!(reply.diagnostics[0]["code"], "live_request_expired");
        let project = Project::open(&root)?;
        project.update_recovery(None, Some(b"other window"))?;
        assert_eq!(
            apply(&mut desk, create(), false).diagnostics[0]["code"],
            "project_changed"
        );
        assert_eq!(
            project.read_recovery()?.as_deref(),
            Some(b"other window".as_slice())
        );
        assert!(!desk.dirty());
        desk.set_simulation(true);
        assert!(desk.draft.link.0.is_none() && desk.enable_link().is_err());
        Ok(())
    }
}
