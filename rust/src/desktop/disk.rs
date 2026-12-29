//! Metadata is only an advisory signal. Every review compares actual saved
//! file versions and every acceptance verifies both revisions and recovery.
#[path = "disk/objects.rs"]
mod objects;
use super::*;
use std::collections::{BTreeSet, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::{
    Arc,
    mpsc::{self, Receiver, TryRecvError},
};
use std::time::{Duration, Instant};

#[derive(Default)]
pub(super) struct Watch {
    paths: Arc<[(String, u64)]>,
    probe: Option<Receiver<Option<u64>>>,
    next: Option<Instant>,
    stamp: Option<u64>,
    changed: bool,
    review: Option<Review>,
}

fn inspect_path(path: &Path, file: bool) -> Option<std::fs::Metadata> {
    let info = std::fs::symlink_metadata(path).ok()?;
    if (file && !info.is_file()) || (!file && !info.is_dir()) {
        return None;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if info.file_attributes() & 0x400 != 0 {
            return None;
        }
    }
    Some(info)
}

// Only stat names from the original verified manifest. Never enumerate
// private files, follow links, open a project, read source or take a lock.
fn stamp(root: &Path, paths: &[(String, u64)]) -> Option<u64> {
    let mut path = PathBuf::new();
    for component in root.components() {
        path.push(component);
        if !matches!(component, std::path::Component::Prefix(_)) {
            inspect_path(&path, false)?;
        }
    }
    let mut dirs = HashSet::new();
    let mut state = DefaultHasher::new();
    for (name, size) in paths {
        let mut path = root.to_path_buf();
        let mut parts = name.split('/').peekable();
        while let Some(part) = parts.next() {
            path.push(part);
            if parts.peek().is_some() && dirs.insert(path.clone()) {
                inspect_path(&path, false)?;
            }
        }
        let info = inspect_path(&path, true)?;
        if info.len() != *size {
            return None;
        }
        info.modified().ok()?.hash(&mut state);
    }
    Some(state.finish())
}

impl Watch {
    pub(super) fn open(&self) -> bool {
        self.review.is_some()
    }

    fn poll(&mut self, project: &Project, ctx: &egui::Context) {
        if self.changed || self.open() {
            return;
        }
        const INTERVAL: Duration = Duration::from_secs(2);
        ctx.request_repaint_after(INTERVAL);
        if let Some(probe) = &self.probe {
            match probe.try_recv() {
                Ok(Some(mark)) => {
                    self.changed = self.stamp.replace(mark).is_some_and(|last| last != mark)
                }
                Err(TryRecvError::Empty) => return,
                _ => self.changed = true,
            }
            self.probe = None;
            if self.changed {
                return;
            }
        }
        if self.next.is_some_and(|next| Instant::now() < next) {
            return;
        }
        if self.paths.is_empty() {
            self.paths = project
                .saved_files()
                .iter()
                .map(|(p, v)| (p.clone(), v.size))
                .collect();
        }
        let paths = Arc::clone(&self.paths);
        let root = project.root().to_path_buf();
        let (sender, receiver) = mpsc::sync_channel(1);
        self.next = Some(Instant::now() + INTERVAL);
        if std::thread::Builder::new()
            .name("project-stamp".into())
            .spawn(move || {
                let _ = sender.try_send(stamp(&root, &paths));
            })
            .is_ok()
        {
            self.probe = Some(receiver);
        } else {
            self.changed = true;
        }
    }
}

struct Review {
    draft: String,
    disk: String,
    changes: BTreeMap<String, &'static str>,
    blocked: Option<&'static str>,
    skip: BTreeSet<usize>,
    affected: BTreeSet<String>,
    confirmed: bool,
    objects: Option<objects::Merge>,
}

// Screen YAML, libraries, modules and the projected view form one unit.
// Batches are also indivisible, even when they edit more than one package.
fn affected_paths(
    current: &Project,
    disk: &Project,
    changes: &BTreeMap<String, &'static str>,
    steps: &[Step],
) -> BTreeSet<String> {
    let mut links = BTreeMap::<String, Vec<String>>::new();
    let mut connect = |a: String, b: String| {
        links.entry(a.clone()).or_default().push(b.clone());
        links.entry(b).or_default().push(a);
    };
    for screen in current.screens().iter().chain(disk.screens()) {
        let view = screen.view_path.to_lowercase();
        let path = format!("source/{}", screen.source_path).to_lowercase();
        if let Some(stem) = path.strip_suffix(".hmi.yml") {
            for suffix in [
                ".hmi.yml",
                ".textlibrary.hmi.yml",
                ".fontlibrary.hmi.yml",
                ".virtualeventmodule.hmi.js",
                ".virtualtriggermodule.hmi.js",
            ] {
                connect(view.clone(), format!("{stem}{suffix}"));
            }
        }
    }
    for step in steps {
        if let Some(files) = &step.reverse
            && let Some(first) = files.keys().next()
        {
            for path in files.keys().skip(1) {
                connect(first.to_lowercase(), path.to_lowercase());
            }
        }
    }
    let mut remaining = changes.keys().map(|p| p.to_lowercase()).collect::<Vec<_>>();
    let mut affected = BTreeSet::new();
    while let Some(path) = remaining.pop() {
        if affected.insert(path.clone())
            && let Some(peers) = links.remove(&path)
        {
            remaining.extend(peers);
        }
    }
    affected
}

impl Review {
    fn compare(current: &Project, disk: &Project, steps: &[Step]) -> Self {
        let before = current.saved_files();
        let after = disk.files();
        let mut changes = BTreeMap::new();
        for path in before.keys().chain(after.keys()) {
            let label = match (before.get(path), after.get(path)) {
                (Some(a), Some(b)) if a != b => "Changed",
                (Some(_), None) => "Removed",
                (None, Some(_)) => "Added",
                _ => continue,
            };
            changes.insert(path.clone(), label);
        }
        let mut blocked = None;
        let mut objects = None;
        let mut skip = BTreeSet::new();
        let mut affected = BTreeSet::new();
        if !current.pending().is_empty() && !changes.is_empty() {
            affected = affected_paths(current, disk, &changes, steps);
            for (index, step) in steps.iter().enumerate() {
                if step.reverse.as_ref().is_some_and(|files| {
                    files
                        .keys()
                        .any(|path| affected.contains(&path.to_lowercase()))
                }) {
                    skip.insert(index);
                }
            }
            if affected
                .iter()
                .any(|path| path.starts_with(".editor/baseline/") || path == ".editor/project.json")
            {
                blocked = Some(
                    "The original baseline or project metadata changed. Keep the current recovery copy and inspect the new project separately.",
                );
            } else if steps.iter().any(|s| s.reverse.is_none())
                && (!skip.is_empty()
                    || current
                        .pending()
                        .keys()
                        .any(|path| affected.contains(&path.to_lowercase())))
            {
                blocked = Some(
                    "Some overlapping edits are outside the undo history. This draft cannot be separated safely.",
                );
            } else if let Ok(merge) = objects::Merge::inspect(current, disk, steps, &skip, &changes)
            {
                objects = Some(merge);
            } else if skip.len() == steps.len() {
                blocked = Some(
                    "No independent edits remain. Export a project ZIP to preserve your draft before using Discard draft to load the disk version.",
                );
            }
        }
        Self {
            draft: current.revision(),
            disk: disk.revision(),
            changes,
            blocked,
            skip,
            affected,
            confirmed: false,
            objects,
        }
    }

    fn allowed(&self) -> bool {
        !self.changes.is_empty()
            && self.blocked.is_none()
            && self.objects.as_ref().map_or(
                self.skip.is_empty() || self.confirmed,
                objects::Merge::ready,
            )
    }

    fn show(&mut self, ui: &mut egui::Ui, draft: &Draft) -> bool {
        ui.set_width(550.);
        ui.heading("Changes on disk");
        if self.changes.is_empty() {
            ui.label("The saved project is unchanged.");
            return false;
        }
        egui::ScrollArea::vertical()
            .max_height(ui.ctx().content_rect().height() * 0.5)
            .show(ui, |ui| {
                for (path, action) in &self.changes {
                    ui.monospace(format!("{action}  {path}"));
                }
                if let Some(merge) = &mut self.objects {
                    merge.show(ui);
                } else if !self.skip.is_empty() {
                    section(ui, "Overlapping local edits");
                    for &index in &self.skip {
                        if let Some(step) = draft.history.applied().get(index) {
                            ui.group(|ui| {
                                if let Some(screen) = step.request["screen"].as_str() {
                                    ui.strong(screen);
                                }
                                describe_batch(ui, &step.request);
                            });
                        }
                    }
                }
            });
        if let Some(reason) = self.blocked {
            ui.label(reason);
            return false;
        }
        let label = if draft.recovery.is_none() {
            "Reload reviewed files"
        } else if self.objects.is_some() {
            "Apply choices"
        } else if self.skip.is_empty() {
            "Reapply draft"
        } else {
            ui.label("Screen companions and all operations in a batch stay together. Export a ZIP first if you need a copy of the current draft.");
            ui.checkbox(
                &mut self.confirmed,
                "Keep disk versions and remove the listed edits from my draft and recovery copy.",
            );
            "Reapply independent edits"
        };
        ui.label("Reloading resets the live link and rebuilds undo history from retained edits. Redo history is cleared. No source files are saved.");
        ui.add_enabled(self.allowed(), egui::Button::new(label))
            .clicked()
    }
}

impl Desk {
    fn ready_for_disk(&self) -> bool {
        self.editing()
            && self.edit.is_none()
            && self.script_drafts.is_empty()
            && self.path.is_none()
            && self.error.is_none()
            && self.details.is_none()
            && !self.workspace_modal()
    }

    pub(super) fn disk_status(&mut self, ui: &mut egui::Ui) {
        let Some(project) = &self.project else {
            return;
        };
        self.draft.disk.poll(project, ui.ctx());
        let changed = self.draft.disk.changed;
        let button = if changed {
            egui::Button::new("Check disk…").fill(egui::Color32::from_rgb(255, 215, 150))
        } else {
            egui::Button::new("Disk…")
        };
        if ui
            .add_enabled(self.ready_for_disk(), button)
            .on_hover_text(if changed {
                "Project files may have changed. Review disk versions."
            } else {
                "Check for external project changes"
            })
            .on_disabled_hover_text(
                "Finish open edits and script drafts before reviewing disk changes.",
            )
            .clicked()
        {
            let result = self.review_disk();
            self.report(result);
        }
    }

    pub(super) fn review_disk(&mut self) -> Result<()> {
        ensure!(
            self.ready_for_disk(),
            "Finish open edits and script drafts first"
        );
        let project = self.project.as_ref().context("Open a project")?;
        let latest = Project::review_snapshot(project.root(), self.draft.recovery.as_deref())?;
        let review = Review::compare(project, &latest, self.draft.history.applied());
        self.draft.disk = Watch {
            changed: !review.changes.is_empty(),
            review: Some(review),
            ..Default::default()
        };
        Ok(())
    }

    pub(super) fn disk_dialog(&mut self, ctx: &egui::Context) {
        if self.draft.dialog.is_some() || self.error.is_some() {
            return;
        }
        let Some(mut review) = self.draft.disk.review.take() else {
            return;
        };
        let dialog = egui::Modal::new(egui::Id::unique("review disk")).show(ctx, |ui| {
            let accept = review.show(ui, &self.draft);
            (accept, ui.button("Close").clicked())
        });
        if dialog.inner.0 {
            let result = self.accept_disk(&review);
            self.report(result);
        } else if !dialog.inner.1 && !dialog.should_close() {
            self.draft.disk.review = Some(review);
        }
    }

    fn accept_disk(&mut self, review: &Review) -> Result<()> {
        ensure!(
            self.ready_for_disk() && review.allowed(),
            "Review the changes again."
        );
        let current = self.project.as_ref().context("Open a project")?;
        let expected = self.draft.recovery.as_deref();
        let mut next = Project::review_snapshot(current.root(), expected)?;
        ensure!(
            current.revision() == review.draft && next.revision() == review.disk,
            "The draft or disk files changed again. Review the current versions."
        );
        let saved = review
            .objects
            .as_ref()
            .map(|m| next.read(&m.source))
            .transpose()?;
        let focus = Selection::current(self);
        let mut draft = Draft::default();
        for (index, step) in self.draft.history.applied().iter().enumerate() {
            let overlapping = review.skip.contains(&index);
            if overlapping && !review.objects.as_ref().is_some_and(|m| m.retained(index)) {
                continue;
            }
            let request = review
                .objects
                .as_ref()
                .and_then(|merge| merge.adjusted.get(&index))
                .unwrap_or(&step.request);
            let plan = batch::apply(&next, request)?;
            ensure!(
                plan.changes.keys().all(|p| if overlapping {
                    review.objects.as_ref().is_some_and(|m| m.member(p))
                } else {
                    !review.affected.contains(&p.to_lowercase())
                }),
                "This operation would change a reviewed disk package."
            );
            let (staged, mut replayed) = stage(&next, request.clone(), plan, step.before.clone())?;
            replayed.after = step.after.clone();
            draft.history.push(replayed);
            next = staged;
        }
        // Every retained edit must produce the exact previously reviewed
        // bytes and no additional file. This also catches hidden dependencies.
        let kept = current
            .pending()
            .iter()
            .filter(|(path, _)| !review.affected.contains(&path.to_lowercase()));
        if let (Some(merge), Some(bytes)) = (&review.objects, saved) {
            merge.validate(current, &next, &bytes)?;
        }
        let independent = next
            .pending()
            .iter()
            .filter(|(p, _)| !review.objects.as_ref().is_some_and(|m| m.member(p)));
        ensure!(
            kept.eq(independent)
                && (expected.is_some() || next.pending().is_empty())
                && (review.objects.is_some() || expected.is_none() == next.pending().is_empty()),
            "Independent edits no longer produce the reviewed draft. No changes were made."
        );
        let doc = Document::from_project(&next)?;
        if let Some(expected) = expected {
            if next.pending().is_empty() {
                next.clear_reviewed_recovery(expected)?;
            } else {
                let bytes = recovery::encode(&next, draft.history.applied().iter(), &focus)?;
                next.replace_reviewed_recovery(expected, &bytes)?;
                draft.recovery = Some(bytes);
            }
        } else {
            next.verify_draft(None)?;
        }
        self.draft = draft;
        self.show_project(next, doc, &focus, "Loaded reviewed disk changes");
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use deifinu::editor;
    use serde_json::json;

    fn fixture() -> Result<(tempfile::TempDir, PathBuf, Desk)> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?.join("Panel.deifinu");
        editor::create(&root, None)?;
        let mut disk = Project::open(&root)?;
        for name in ["Main", "Side"] {
            let plan = batch::apply(
                &disk,
                &json!({"operations":[{"op":"createScreen","name":name,"width":640,"height":360}]}),
            )?;
            ensure!(plan.success(), "{:?}", plan.diagnostics);
            disk = disk.save(plan.changes)?;
        }
        let mut desk = Desk::default();
        desk.open(&root)?;
        Ok((dir, root, desk))
    }

    fn edit(screen: &str, name: &str) -> Value {
        json!({"screen":screen,"operations":[{"op":"addItem","type":"HmiRectangle","name":name}]})
    }

    fn local(desk: &mut Desk, screen: &str, name: &str) -> Result<()> {
        let request = edit(screen, name);
        let plan = batch::apply(desk.project.as_ref().unwrap(), &request)?;
        desk.apply_checked(request, plan)
    }

    fn external(root: &Path, screen: &str, name: &str) -> Result<()> {
        let disk = Project::open(root)?;
        let plan = batch::apply(&disk, &edit(screen, name))?;
        ensure!(plan.success(), "{:?}", plan.diagnostics);
        disk.save(plan.changes)?;
        Ok(())
    }

    fn review(desk: &mut Desk) -> Result<Review> {
        desk.review_disk()?;
        assert!(desk.workspace_modal());
        Ok(desk.draft.disk.review.take().unwrap())
    }

    #[test]
    fn clean_reload_retains_selection_and_rejects_stale_reviews() -> Result<()> {
        let (_dir, root, mut desk) = fixture()?;
        desk.switch_screen(1);
        let before = desk.project.as_ref().unwrap().revision();
        let paths = desk
            .project
            .as_ref()
            .unwrap()
            .saved_files()
            .iter()
            .map(|(p, v)| (p.clone(), v.size))
            .collect::<Vec<_>>();
        let first = stamp(&root, &paths);
        assert!(first.is_some());
        assert!(!review(&mut desk)?.allowed());
        external(&root, "Main", "One")?;
        assert_ne!(stamp(&root, &paths), first);
        let old = review(&mut desk)?;
        external(&root, "Main", "Two")?;
        assert!(desk.accept_disk(&old).is_err());
        assert_eq!(desk.project.as_ref().unwrap().revision(), before);
        let fresh = review(&mut desk)?;
        assert!(fresh.allowed());
        desk.accept_disk(&fresh)?;
        assert_eq!(desk.screen, 1);
        assert_eq!(nodes(&desk.doc.screens[0]).len(), 2);
        assert_eq!(
            desk.project.as_ref().unwrap().revision(),
            Project::open(&root)?.revision()
        );
        assert!(!desk.dirty() && desk.draft.recovery.is_none() && !desk.scripts.running());
        Ok(())
    }

    #[test]
    fn accepting_disk_for_an_overlapping_package_replays_other_edits_and_rebuilds_undo()
    -> Result<()> {
        let (_dir, root, mut desk) = fixture()?;
        local(&mut desk, "Main", "Local")?;
        local(&mut desk, "Side", "Keep")?;
        external(&root, "Main", "Remote")?;
        let saved = Project::open(&root)?;
        let before = saved.read_recovery()?;
        let mut pending = review(&mut desk)?;
        assert_eq!(pending.skip, BTreeSet::from([0]));
        assert!(desk.accept_disk(&pending).is_err());
        assert_eq!(saved.read_recovery()?, before);
        pending.confirmed = true;
        desk.accept_disk(&pending)?;
        assert_eq!(desk.draft.history.applied().len(), 1);
        assert_eq!(nodes(&desk.doc.screens[0])[0]["name"], "Remote");
        assert_eq!(nodes(&desk.doc.screens[1])[0]["name"], "Keep");
        assert_eq!(saved.revision(), Project::open(&root)?.revision());
        assert_ne!(saved.read_recovery()?, before);
        let mut reopened = Desk::default();
        reopened.open(&root)?;
        let Some(Dialog::Recover(record)) = reopened.draft.dialog.take() else {
            panic!("missing recovery")
        };
        reopened.restore_draft(&record)?;
        assert_eq!(
            reopened.project.as_ref().unwrap().revision(),
            desk.project.as_ref().unwrap().revision()
        );
        reopened.history_step(false)?;
        assert_eq!(
            reopened.project.as_ref().unwrap().revision(),
            saved.revision()
        );
        Ok(())
    }

    #[test]
    fn a_new_recovery_or_new_draft_revision_invalidates_disk_choices() -> Result<()> {
        for another_window in [false, true] {
            let (_dir, root, mut desk) = fixture()?;
            local(&mut desk, "Main", "Local")?;
            external(&root, "Side", "Remote")?;
            let checked = review(&mut desk)?;
            assert!(checked.allowed());
            let saved = Project::open(&root)?;
            if another_window {
                saved.update_recovery(saved.read_recovery()?.as_deref(), Some(b"other window"))?;
            } else {
                // A project cannot stage against a changed saved snapshot.
                // Return disk to the original, edit, then repeat the same
                // external change. Only the draft revision now differs.
                editor::undo(&root)?;
                local(&mut desk, "Main", "Another")?;
                external(&root, "Side", "Remote")?;
                assert_eq!(Project::open(&root)?.revision(), checked.disk);
            }
            let recovery = saved.read_recovery()?;
            let current = desk.project.as_ref().unwrap().revision();
            assert!(desk.accept_disk(&checked).is_err());
            assert_eq!(desk.project.as_ref().unwrap().revision(), current);
            assert_eq!(saved.read_recovery()?, recovery);
            assert_eq!(Project::open(&root)?.revision(), saved.revision());
        }
        Ok(())
    }

    #[test]
    fn wholly_overlapping_edits_require_the_existing_discard_workflow() -> Result<()> {
        let (_dir, root, mut desk) = fixture()?;
        local(&mut desk, "Main", "Local")?;
        external(&root, "Main", "Remote")?;
        let current = desk.project.as_ref().unwrap().revision();
        let mut checked = review(&mut desk)?;
        assert!(checked.blocked.is_some());
        checked.confirmed = true;
        assert!(desk.accept_disk(&checked).is_err());
        assert_eq!(desk.project.as_ref().unwrap().revision(), current);
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn metadata_probe_stops_at_symlinks() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        std::fs::write(root.join("file"), b"x")?;
        std::os::unix::fs::symlink(&root, root.join("alias"))?;
        assert!(stamp(&root, &[("file".into(), 1)]).is_some());
        assert!(stamp(&root, &[("alias/file".into(), 1)]).is_none());
        Ok(())
    }

    fn object_fixture() -> Result<(tempfile::TempDir, PathBuf, Desk)> {
        let (dir, root, mut desk) = fixture()?;
        for name in ["LeftTile", "RightTile"] {
            let disk = Project::open(&root)?;
            let mut request = edit("Main", name);
            request["operations"][0]["set"] = json!({"Left":10,"Top":10});
            let plan = batch::apply(&disk, &request)?;
            ensure!(plan.success(), "{:?}", plan.diagnostics);
            disk.save(plan.changes)?;
        }
        desk.open(&root)?;
        Ok((dir, root, desk))
    }

    fn move_to(name: &str, x: i32) -> Value {
        json!({"screen":"Main","operations":[{"op":"moveItem","item":name,"left":x,"top":17}]})
    }

    fn shift_local(desk: &mut Desk, name: &str, x: i32) -> Result<()> {
        let request = move_to(name, x);
        let plan = batch::apply(desk.project.as_ref().unwrap(), &request)?;
        ensure!(plan.success(), "{:?}", plan.diagnostics);
        desk.apply_checked(request, plan)
    }

    fn shift_disk(root: &Path, name: &str, x: i32) -> Result<Project> {
        let current = Project::open(root)?;
        let plan = batch::apply(&current, &move_to(name, x))?;
        ensure!(plan.success(), "{:?}", plan.diagnostics);
        current.save(plan.changes)
    }

    fn left(desk: &Desk, name: &str) -> f64 {
        let screen = &desk.doc.screens[0];
        let node = nodes(screen)
            .into_iter()
            .find(|n| n["name"] == name)
            .unwrap();
        number(&node["properties"]["Left"]).unwrap()
    }

    fn save_main(root: &Path, operations: Value) -> Result<Project> {
        let disk = Project::open(root)?;
        let plan = batch::apply(&disk, &json!({"screen":"Main","operations":operations}))?;
        ensure!(plan.success(), "{:?}", plan.diagnostics);
        disk.save(plan.changes)
    }

    fn group_tiles(root: &Path, desk: &mut Desk) -> Result<()> {
        save_main(
            root,
            json!([
                {"op":"groupItems","name":"Panel","items":["LeftTile","RightTile"]}
            ]),
        )?;
        desk.open(root)
    }

    #[test]
    fn disk_stacking_order_survives_draft_edits_to_stable_siblings_and_undo() -> Result<()> {
        for grouped in [false, true] {
            let (_dir, root, mut desk) = object_fixture()?;
            if grouped {
                group_tiles(&root, &mut desk)?;
            }
            desk.selected = Some(usize::from(grouped));
            shift_local(&mut desk, "LeftTile", 36)?;
            let disk = save_main(
                &root,
                json!([
                    {"op":"moveItem","item":"RightTile","left":61,"top":4},
                    {"op":"orderItem","item":"RightTile","index":0}
                ]),
            )?;
            let pending = review(&mut desk)?;
            assert!(pending.objects.is_some() && pending.allowed());
            desk.accept_disk(&pending)?;
            let items = nodes(&desk.doc.screens[0]);
            assert_eq!(items[usize::from(grouped)]["name"], "RightTile");
            assert_eq!(items[desk.selected.unwrap()]["name"], "LeftTile");
            assert_eq!(left(&desk, "LeftTile"), 36.);
            assert_eq!(left(&desk, "RightTile"), 61.);
            assert_eq!(Project::open(&root)?.revision(), disk.revision());
            let mut reopened = Desk::default();
            reopened.open(&root)?;
            let Some(Dialog::Recover(record)) = reopened.draft.dialog.take() else {
                panic!("missing recovery");
            };
            reopened.restore_draft(&record)?;
            assert_eq!(
                reopened.project.as_ref().unwrap().revision(),
                desk.project.as_ref().unwrap().revision()
            );
            reopened.history_step(false)?;
            assert_eq!(
                reopened.project.as_ref().unwrap().revision(),
                disk.revision()
            );
        }
        Ok(())
    }

    #[test]
    fn grouped_children_require_a_choice_for_conflicts_and_a_stable_parent() -> Result<()> {
        let (_dir, root, mut desk) = object_fixture()?;
        group_tiles(&root, &mut desk)?;
        shift_local(&mut desk, "LeftTile", 36)?;
        shift_disk(&root, "LeftTile", 57)?;
        let mut pending = review(&mut desk)?;
        assert!(!pending.allowed());
        pending.objects.as_mut().unwrap().pick(true);
        assert!(pending.allowed());
        let disk = save_main(
            &root,
            json!([
                {"op":"moveItemBy","item":"Panel","dx":35,"dy":0}
            ]),
        )?;
        let recovery = disk.read_recovery()?;
        assert!(desk.accept_disk(&pending).is_err());
        let fresh = review(&mut desk)?;
        assert!(fresh.objects.is_none() && !fresh.allowed());
        assert_eq!(disk.read_recovery()?, recovery);
        assert_eq!(left(&desk, "LeftTile"), 36.);
        Ok(())
    }

    #[test]
    fn two_objects_share_the_screen_without_losing_disk_changes_or_recovery() -> Result<()> {
        let (_dir, root, mut desk) = object_fixture()?;
        shift_local(&mut desk, "LeftTile", 36)?;
        let disk = shift_disk(&root, "RightTile", 221)?;
        let pending = review(&mut desk)?;
        assert!(
            pending.objects.is_some() && pending.allowed(),
            "{:?}",
            pending.changes
        );
        desk.accept_disk(&pending)?;
        assert_eq!(left(&desk, "LeftTile"), 36.);
        assert_eq!(left(&desk, "RightTile"), 221.);
        assert_eq!(Project::open(&root)?.revision(), disk.revision());
        let mut reopened = Desk::default();
        reopened.open(&root)?;
        let Some(Dialog::Recover(record)) = reopened.draft.dialog.take() else {
            panic!("missing recovery");
        };
        reopened.restore_draft(&record)?;
        assert_eq!(left(&reopened, "LeftTile"), 36.);
        assert_eq!(left(&reopened, "RightTile"), 221.);
        reopened.history_step(false)?;
        assert_eq!(
            reopened.project.as_ref().unwrap().revision(),
            disk.revision()
        );
        Ok(())
    }

    #[test]
    fn conflicting_positions_need_a_choice_and_neither_choice_writes_source() -> Result<()> {
        for keep_local in [true, false] {
            let (_dir, root, mut desk) = object_fixture()?;
            shift_local(&mut desk, "LeftTile", 42)?;
            let disk = shift_disk(&root, "LeftTile", 217)?;
            let before = disk.read_recovery()?;
            let mut pending = review(&mut desk)?;
            pending.confirmed = true;
            assert!(!pending.allowed());
            assert!(desk.accept_disk(&pending).is_err());
            assert_eq!(disk.read_recovery()?, before);
            pending.objects.as_mut().unwrap().pick(keep_local);
            assert!(pending.allowed());
            desk.accept_disk(&pending)?;
            assert_eq!(left(&desk, "LeftTile"), if keep_local { 42. } else { 217. });
            assert_eq!(desk.dirty(), keep_local);
            assert_eq!(disk.read_recovery()?.is_some(), keep_local);
            assert_eq!(disk.revision(), Project::open(&root)?.revision());
        }
        Ok(())
    }

    #[test]
    fn disk_choice_preserves_independent_object_and_rejects_late_disk_changes() -> Result<()> {
        let (_dir, root, mut desk) = object_fixture()?;
        shift_local(&mut desk, "LeftTile", 42)?;
        shift_local(&mut desk, "RightTile", 137)?;
        shift_disk(&root, "LeftTile", 217)?;
        let mut pending = review(&mut desk)?;
        pending.objects.as_mut().unwrap().pick(false);
        let saved = shift_disk(&root, "LeftTile", 328)?;
        let recovery = saved.read_recovery()?;
        assert!(desk.accept_disk(&pending).is_err());
        assert_eq!(saved.read_recovery()?, recovery);
        let mut checked = review(&mut desk)?;
        checked.objects.as_mut().unwrap().pick(false);
        desk.accept_disk(&checked)?;
        assert_eq!(left(&desk, "LeftTile"), 328.);
        assert_eq!(left(&desk, "RightTile"), 137.);
        assert_eq!(desk.draft.history.applied().len(), 1);
        Ok(())
    }

    #[test]
    fn retaining_a_relative_drag_preserves_its_reviewed_destination_and_undo() -> Result<()> {
        let (_dir, root, mut desk) = object_fixture()?;
        let request = json!({"screen":"Main","operations":[{"op":"moveItemBy","item":"LeftTile","dx":4,"dy":7}]});
        let plan = batch::apply(desk.project.as_ref().unwrap(), &request)?;
        desk.apply_checked(request, plan)?;
        let saved = shift_disk(&root, "LeftTile", 74)?;
        let mut pending = review(&mut desk)?;
        pending.objects.as_mut().unwrap().pick(true);
        desk.accept_disk(&pending)?;
        assert_eq!(left(&desk, "LeftTile"), 14.);
        desk.history_step(false)?;
        assert_eq!(desk.project.as_ref().unwrap().revision(), saved.revision());
        desk.history_step(true)?;
        assert_eq!(left(&desk, "LeftTile"), 14.);
        Ok(())
    }
}
