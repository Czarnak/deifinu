//! A project has one saved revision, one current view and a bounded undo
//! history. Only a reviewed save publishes changes to the engineering files.
#[path = "disk.rs"]
mod disk;
mod recovery;
mod refresh;
mod ui;
pub(super) use ui::describe_batch;
#[cfg(test)]
mod tests;

use super::*;
use anyhow::ensure;
use deifinu::{batch, editor::Changes};
use serde::{Deserialize, Serialize};

const UNDO_STEPS: usize = 50;
const UNDO_BYTES: usize = 64 * 1024 * 1024;

#[derive(Default)]
pub(super) struct Draft {
    pub(super) link: super::link::Link,
    disk: disk::Watch,
    simulate: bool,
    read_only: bool,
    history: History,
    pub(super) recovery: Option<Vec<u8>>,
    dialog: Option<Dialog>,
    closing: bool,
}

enum Dialog {
    Refresh(refresh::Review),
    Save,
    Discard,
    Forget,
    Close,
    CloseConflict(String),
    Recover(recovery::Record),
    Conflict(String),
}

#[derive(Default)]
struct History {
    steps: Vec<Step>,
    cursor: usize,
}

struct Step {
    request: Value,
    reverse: Option<Changes>,
    before: Selection,
    after: Selection,
    revision: String,
    clean: bool,
}

#[derive(Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Selection {
    screen: String,
    items: Vec<(String, String)>,
}

// The projection assigns fresh IDs after some edits. Only restore objects
// identified unambiguously by layer and name on the same screen.
fn targets(screen: &Value) -> Vec<(String, String)> {
    fn walk(node: &Value, layer: &str, out: &mut Vec<(String, String)>) {
        let layer = if node["kind"] == "layer" {
            text(&node["name"])
        } else {
            layer
        };
        if node["geometry"].is_object() {
            out.push((layer.into(), text(&node["name"]).into()));
        }
        for child in array(&node["children"]) {
            walk(child, layer, out);
        }
    }
    let mut result = Vec::new();
    walk(&screen["root"], "", &mut result);
    result
}

impl Selection {
    fn current(desk: &Desk) -> Self {
        let Some(screen) = desk.doc.screens.get(desk.screen) else {
            return Self::default();
        };
        let available = targets(screen);
        let items = desk
            .selected
            .into_iter()
            .chain(desk.arrange.additional().iter().copied())
            .filter_map(|i| available.get(i).cloned())
            .collect();
        Self {
            screen: text(&screen["sourcePath"]).into(),
            items,
        }
    }

    fn after(&self, request: &Value, path: Option<&str>) -> Self {
        let mut next = self.clone();
        if let Some(path) = path.or_else(|| request["screen"].as_str()) {
            if path != self.screen {
                next.items.clear();
            }
            next.screen = path.into();
        }
        let mut created = Vec::new();
        for op in array(&request["operations"]) {
            let item = text(&op["item"]);
            let layer = text(&op["layer"]);
            let same = |(l, n): &(String, String)| n == item && (layer.is_empty() || layer == l);
            match text(&op["op"]) {
                "addItem" | "copyItem" | "groupItems" => {
                    created.push((layer.into(), text(&op["name"]).into()))
                }
                "renameItem" | "moveItemToLayer" => {
                    for target in &mut next.items {
                        if same(target) {
                            if op["op"] == "renameItem" {
                                target.1 = text(&op["name"]).into();
                            } else {
                                target.0 = text(&op["toLayer"]).into();
                            }
                        }
                    }
                }
                "deleteItem" | "ungroupItem" => next.items.retain(|t| !same(t)),
                "deleteScreen" => next.items.clear(),
                _ => {}
            }
        }
        if !created.is_empty() {
            next.items = created;
        }
        next
    }

    fn restore(&self, desk: &mut Desk) {
        let Ok(index) = desk.doc.screen(&self.screen) else {
            return;
        };
        desk.switch_screen(index);
        let available = targets(&desk.doc.screens[index]);
        // A selection restored from a project is untrusted. Resolve names in
        // linear time and discard ambiguous names and repeated indices.
        let mut locations = std::collections::HashMap::new();
        for (i, (layer, name)) in available.iter().enumerate() {
            for key in [Some(layer.as_str()).filter(|s| !s.is_empty()), Some("")]
                .into_iter()
                .flatten()
            {
                locations
                    .entry((key, name.as_str()))
                    .and_modify(|v| *v = None)
                    .or_insert(Some(i));
            }
        }
        let mut seen = std::collections::HashSet::new();
        let mut selected = self
            .items
            .iter()
            .filter_map(|(layer, name)| {
                locations
                    .get(&(layer.as_str(), name.as_str()))
                    .copied()
                    .flatten()
            })
            .filter(|i| seen.insert(*i));
        desk.selected = selected.next();
        desk.arrange.set_additional(selected.collect());
    }
}

impl History {
    fn push(&mut self, step: Step) {
        self.steps.truncate(self.cursor);
        self.steps.push(step);
        self.cursor += 1;
        // Keep the small operation records for replay, but cap the number
        // and total size of previous file contents retained for undo.
        let mut bytes = 0;
        for (i, s) in self.steps.iter_mut().rev().enumerate() {
            let Some(changes) = &s.reverse else { break };
            bytes += changes.values().flatten().map(Vec::len).sum::<usize>();
            if i >= UNDO_STEPS || (i > 0 && bytes > UNDO_BYTES) {
                s.reverse = None;
            }
        }
        // Whole cycles back to the saved revision can be dropped once
        // their final change falls outside the undo window.
        if let Some(last) = self
            .steps
            .iter()
            .rposition(|s| s.clean && s.reverse.is_none())
        {
            self.steps.drain(..=last);
            self.cursor -= last + 1;
        }
    }

    fn can_undo(&self) -> bool {
        self.steps[..self.cursor]
            .last()
            .is_some_and(|s| s.reverse.is_some())
    }
    fn can_redo(&self) -> bool {
        self.cursor < self.steps.len()
    }
    // A series of edits can bring the bytes back to the original snapshot.
    // Keep undo across that boundary, but only replay subsequent changes.
    fn pending_at(&self, cursor: usize) -> &[Step] {
        let steps = &self.steps[..cursor];
        let start = steps.iter().rposition(|s| s.clean).map_or(0, |i| i + 1);
        &steps[start..]
    }
    fn applied(&self) -> &[Step] {
        self.pending_at(self.cursor)
    }
}

fn stage(
    project: &Project,
    request: Value,
    plan: batch::Plan,
    before: Selection,
) -> Result<(Project, Step)> {
    ensure!(
        plan.success() && !plan.changes.is_empty(),
        "Check a change before applying it"
    );
    let mut reverse = Changes::new();
    for path in plan.changes.keys() {
        let old = project
            .files()
            .contains_key(path)
            .then(|| project.read(path))
            .transpose()?;
        reverse.insert(path.clone(), old);
    }
    let next = project.stage(plan.changes)?;
    let path = plan
        .source_path
        .as_deref()
        .or_else(|| request["screen"].as_str())
        .and_then(|selector| next.screen(selector).ok())
        .map(|screen| screen.source_path.as_str());
    let after = before.after(&request, path);
    let step = Step {
        request,
        reverse: Some(reverse),
        before,
        after,
        revision: next.revision(),
        clean: next.pending().is_empty(),
    };
    Ok((next, step))
}

impl Desk {
    pub(super) fn editing(&self) -> bool {
        self.project.is_some()
            && !self.draft.simulate
            && !self.draft.read_only
            && !matches!(
                self.draft.dialog,
                Some(Dialog::Conflict(_) | Dialog::Recover(_) | Dialog::Forget)
            )
            && !self.scripts.running()
    }

    pub(super) fn dirty(&self) -> bool {
        self.project
            .as_ref()
            .is_some_and(|p| !p.pending().is_empty())
    }

    fn verify_close(&self) -> Result<()> {
        let project = self.project.as_ref().context("No project to close")?;
        let expected = self
            .draft
            .recovery
            .as_deref()
            .context("This draft has no recovery copy.")?;
        project.verify_recovery(expected)
    }

    pub(super) fn ensure_can_replace(&self) -> Result<()> {
        ensure!(
            self.script_drafts.is_empty(),
            "Apply or discard your script drafts in Project → Script drafts before switching projects."
        );
        ensure!(
            !self.dirty(),
            "Save or discard the current draft before opening another project."
        );
        ensure!(self.edit.is_none(), "Finish or cancel the open edit first.");
        Ok(())
    }

    // Rebuild the document and catalog together. Permission to run scripts
    // must not survive applying, restoring, undoing or saving an edit.
    fn show_project(
        &mut self,
        project: Project,
        doc: Document,
        selection: &Selection,
        status: &str,
    ) {
        let draft = std::mem::take(&mut self.draft);
        let arrange = std::mem::take(&mut self.arrange);
        let toolbox = std::mem::take(&mut self.toolbox);
        let screen_filter = std::mem::take(&mut self.view.screen_filter);
        let query = std::mem::take(&mut self.query);
        let language = self.language.clone();
        let zoom = self.zoom;
        // Preview changes within the same project must not consume the
        // detached VCI snapshot a user is comparing against.
        let workspace = self.workspace.take();
        let script_drafts = std::mem::take(&mut self.script_drafts);
        let same_project = self
            .project
            .as_ref()
            .is_some_and(|p| p.root() == project.root());
        self.install(doc, Some(project));
        if same_project {
            self.workspace = workspace;
            self.script_drafts = script_drafts;
        }
        self.draft = draft;
        self.arrange = arrange;
        if array(&self.doc.manifest["languages"])
            .iter()
            .any(|lang| lang == &language)
        {
            self.language = language;
        }
        selection.restore(self);
        if same_project {
            self.toolbox = toolbox;
            self.toolbox.cancel();
            self.view.screen_filter = screen_filter;
            self.query = query;
        }
        self.zoom = zoom;
        self.status = status.into();
    }

    pub(super) fn apply_checked(&mut self, request: Value, plan: batch::Plan) -> Result<()> {
        ensure!(self.editing(), "Return to Edit to apply changes");
        let project = self.project.as_ref().context("Open a project")?;
        let (next, step) = stage(project, request, plan, Selection::current(self))?;
        let doc = Document::from_project(&next)?;
        let focus = step.after.clone();
        let requests = self
            .draft
            .history
            .applied()
            .iter()
            .chain(std::iter::once(&step));
        let recovery = recovery::persist(&next, self.draft.recovery.as_deref(), requests, &focus)?;
        self.draft.recovery = recovery;
        self.draft.history.push(step);
        self.show_project(next, doc, &focus, "Applied to draft");
        Ok(())
    }

    fn history_step(&mut self, redo: bool) -> Result<()> {
        ensure!(
            self.editing() && self.edit.is_none(),
            "Return to Edit to change the draft"
        );
        let history = &self.draft.history;
        let current = self.project.as_ref().context("Open a project")?;
        let (cursor, next, focus, status) = if redo {
            let step = history
                .steps
                .get(history.cursor)
                .context("Nothing to redo")?;
            let plan = batch::apply(current, &step.request)?;
            ensure!(plan.success(), "The edit can no longer be replayed");
            let next = current.stage(plan.changes)?;
            ensure!(
                next.revision() == step.revision,
                "The redone edit differs from the checked edit"
            );
            (
                history.cursor + 1,
                next,
                step.after.clone(),
                "Draft edit redone",
            )
        } else {
            let step = history.steps[..history.cursor]
                .last()
                .context("Nothing to undo")?;
            let reverse = step.reverse.as_ref().context("Undo limit reached")?;
            let next = current.stage(reverse.clone())?;
            (
                history.cursor - 1,
                next,
                step.before.clone(),
                "Draft edit undone",
            )
        };
        let doc = Document::from_project(&next)?;
        let saved = recovery::persist(
            &next,
            self.draft.recovery.as_deref(),
            history.pending_at(cursor).iter(),
            &focus,
        )?;
        self.draft.recovery = saved;
        self.draft.history.cursor = cursor;
        self.show_project(next, doc, &focus, status);
        Ok(())
    }

    pub(super) fn publish(&mut self, changes: Changes, path: Option<&str>) -> Result<()> {
        ensure!(
            !self.draft.read_only,
            "Reopen the project to resolve its recovery copy"
        );
        let current = self.project.as_ref().context("Open a project")?;
        let mut selection = Selection::current(self);
        if let Some(path) = path {
            selection.screen = path.into();
            selection.items.clear();
        }
        let saved = current.save_reviewed(changes, self.draft.recovery.as_deref())?;
        // Never repeat a confirmed save because preview or cleanup failed.
        let cleanup = self.draft.clear_recovery(&saved);
        self.draft = Draft::default();
        self.stop_scripts();
        let result = Document::from_project(&saved);
        match result {
            Ok(doc) => self.show_project(saved, doc, &selection, "Project saved"),
            Err(e) => {
                self.project = Some(saved);
                self.draft.read_only = true;
                self.edit = None;
                self.status = "Project saved · Reopen to refresh".into();
                self.error = Some(format!(
                    "Changes saved. Reopen this project to refresh the preview. {e:#}"
                ));
                return Ok(());
            }
        }
        if let Err(e) = cleanup {
            self.error = Some(format!(
                "Project saved. The recovery copy could not be cleared. {e:#}"
            ));
        }
        Ok(())
    }

    fn discard_draft(&mut self) -> Result<()> {
        let current = self.project.as_ref().context("Open a project")?;
        let selection = Selection::current(self);
        let saved = Project::open(current.root())?;
        let doc = Document::from_project(&saved)?;
        self.draft.clear_recovery(&saved)?;
        self.draft = Draft::default();
        self.show_project(saved, doc, &selection, "Draft discarded");
        Ok(())
    }
}
