//! Reapply a live draft to a newer disk snapshot. Never infer the base of a
//! recovered draft, which may have originated in a different project.
use super::*;
use std::collections::BTreeSet;

pub(super) struct Review {
    draft: String,
    disk: String,
    changes: BTreeMap<String, &'static str>,
    blocked: BTreeSet<String>,
}

impl Review {
    fn compare(current: &Project, fresh: &Project) -> Self {
        let saved = current.saved_files();
        let latest = fresh.files();
        let mut changes = BTreeMap::new();
        let mut blocked = BTreeSet::new();
        let pending: BTreeSet<_> = current.pending().keys().map(|p| p.to_lowercase()).collect();
        for path in saved.keys().chain(latest.keys()) {
            let action = match (saved.get(path), latest.get(path)) {
                (Some(a), Some(b)) if a != b => "Changed",
                (None, Some(_)) => "Added",
                (Some(_), None) => "Removed",
                _ => continue,
            };
            let key = path.to_lowercase();
            if key.starts_with(".editor/baseline/")
                || key == ".editor/project.json"
                || pending.contains(&key)
            {
                blocked.insert(path.clone());
            }
            changes.insert(path.clone(), action);
        }
        Self {
            draft: current.revision(),
            disk: fresh.revision(),
            changes,
            blocked,
        }
    }

    pub(super) fn can_replay(&self) -> bool {
        !self.changes.is_empty() && self.blocked.is_empty()
    }

    pub(super) fn show(&self, ui: &mut egui::Ui) {
        ui.heading("Changes on disk");
        if self.changes.is_empty() {
            ui.label("The saved project is unchanged.");
            return;
        }
        if self.blocked.is_empty() {
            ui.label("Reapply your edits to the version on disk. This replaces the draft and its recovery copy. Redo history is cleared. Review the result before saving.");
        } else {
            ui.label("A draft file or the original project snapshot changed. Resolve the marked files before trying again. Your draft is still open.");
        }
        egui::ScrollArea::vertical()
            .max_height(ui.ctx().content_rect().height() * 0.5)
            .show(ui, |ui| {
                for (file, action) in &self.changes {
                    if self.blocked.contains(file) {
                        ui.colored_label(
                            Color::from_rgb(169, 61, 23),
                            format!("Conflict · {action}  {file}"),
                        );
                    } else {
                        ui.monospace(format!("{action}  {file}"));
                    }
                }
            });
    }
}

impl Desk {
    pub(super) fn review_external_edits(&mut self) -> Result<()> {
        let current = self.project.as_ref().context("Open a project")?;
        ensure!(
            self.dirty() && !self.draft.read_only && self.edit.is_none(),
            "Finish the open edit before checking your draft"
        );
        let fresh = Project::open(current.root())?;
        ensure!(
            fresh.read_recovery()? == self.draft.recovery && self.draft.recovery.is_some(),
            "Another window changed the recovery copy. Keep this draft open."
        );
        self.draft.dialog = Some(Dialog::Refresh(Review::compare(current, &fresh)));
        Ok(())
    }

    pub(super) fn refresh_draft(&mut self, review: &Review) -> Result<()> {
        let current = self.project.as_ref().context("Open a project")?;
        let expected = self.draft.recovery.as_deref().context("No recovery copy")?;
        let mut next = Project::open(current.root())?;
        let check = Review::compare(current, &next);
        ensure!(
            review.can_replay()
                && check.can_replay()
                && !self.draft.read_only
                && self.edit.is_none()
                && review.draft == check.draft
                && review.disk == check.disk
                && review.changes == check.changes,
            "The draft or saved project changed. Check external changes again."
        );
        let changed: BTreeSet<_> = check.changes.keys().map(|p| p.to_lowercase()).collect();
        let focus = Selection::current(self);
        let mut history = History::default();
        for (i, step) in self.draft.history.applied().iter().enumerate() {
            let plan = batch::apply(&next, &step.request)
                .with_context(|| format!("Recheck edit {}", i + 1))?;
            ensure!(
                !plan
                    .changes
                    .keys()
                    .any(|path| changed.contains(&path.to_lowercase())),
                "Edit {} would change a file modified on disk",
                i + 1
            );
            let (staged, mut replayed) =
                stage(&next, step.request.clone(), plan, step.before.clone())?;
            replayed.after = step.after.clone();
            history.push(replayed);
            next = staged;
        }
        ensure!(
            next.pending() == current.pending() && !next.pending().is_empty(),
            "Replaying these edits would produce different file contents. Your draft is unchanged."
        );
        let doc = Document::from_project(&next)?;
        let bytes = recovery::encode(&next, history.applied().iter(), &focus)?;
        next.replace_reviewed_recovery(expected, &bytes)?;
        self.draft = Draft {
            history,
            recovery: Some(bytes),
            ..Default::default()
        };
        self.show_project(next, doc, &focus, "Draft reapplied · Review before saving");
        Ok(())
    }
}
