//! Unapplied script drafts stay in memory, separate from project edits and
//! their validated undo history and recovery file.
use super::*;
use actions::Edit;
use anyhow::ensure;
use deifinu::editor::Version;

#[derive(Default)]
pub(super) struct Drafts {
    entries: Vec<Edit>,
    generation: u64,
    visible: bool,
    closing: bool,
    discard: Option<Discard>,
}

enum Discard {
    One(usize),
    All,
}

#[derive(PartialEq, Eq)]
enum Target {
    Local {
        screen: String,
        layer: Option<String>,
        item: String,
        binding: String,
        event: bool,
    },
    Module(String),
    New,
}

impl Target {
    fn read(value: &Value) -> Option<Self> {
        let [op] = array(&value["operations"]) else {
            return None;
        };
        match text(&op["op"]) {
            "createGlobalScript" => Some(Self::New),
            "setGlobalScript" => Some(Self::Module(op["path"].as_str()?.into())),
            "setEvent" | "setPropertyScript" => {
                let event = op["op"] == "setEvent";
                Some(Self::Local {
                    screen: value["screen"].as_str()?.into(),
                    layer: op["layer"].as_str().map(str::to_owned),
                    item: op["item"].as_str()?.into(),
                    binding: op[if event { "event" } else { "property" }]
                        .as_str()?
                        .into(),
                    event,
                })
            }
            _ => None,
        }
    }

    fn label(&self, input: &str) -> String {
        match self {
            Self::Module(path) => format!("Global module · {path}"),
            Self::New => {
                let request = serde_json::from_str::<Value>(input).unwrap_or_default();
                let op = &request["operations"][0];
                format!(
                    "New module · {}/{}",
                    text(&op["directory"]),
                    text(&op["name"])
                )
            }
            Self::Local {
                screen,
                layer,
                item,
                binding,
                event,
            } => {
                let kind = if *event { "Event" } else { "Property" };
                let layer = layer
                    .as_ref()
                    .map(|l| format!("{l} / "))
                    .unwrap_or_default();
                format!("{kind} · {screen} · {layer}{item} · {binding}")
            }
        }
    }

    fn paths(&self) -> Vec<String> {
        match self {
            Self::New => vec![],
            Self::Module(path) => vec![
                path.clone(),
                format!("{}.js", path.trim_end_matches(".yml")),
            ],
            Self::Local { screen, event, .. } => {
                let name = if *event {
                    "VirtualEventModule"
                } else {
                    "VirtualTriggerModule"
                };
                let path = format!("source/{screen}");
                let stem = path
                    .get(..path.len().saturating_sub(".hmi.yml".len()))
                    .unwrap_or(&path);
                vec![path.clone(), format!("{stem}.{name}.hmi.js")]
            }
        }
    }

    // Include absence. If another edit creates a formerly missing companion,
    // a resumed draft must acknowledge that source before replacing anything.
    fn versions(&self, project: &Project) -> Vec<(String, Version)> {
        self.paths()
            .iter()
            .filter_map(|path| {
                project
                    .files()
                    .get_key_value(path)
                    .or_else(|| {
                        project
                            .files()
                            .iter()
                            .find(|(p, _)| p.eq_ignore_ascii_case(path))
                    })
                    .map(|(p, v)| (p.clone(), v.clone()))
            })
            .collect()
    }

    fn current<'a>(&self, doc: &'a Document) -> Option<&'a Value> {
        match self {
            Self::Module(path) => doc.libraries.get(path),
            Self::New => None,
            Self::Local {
                screen,
                item,
                layer,
                ..
            } => {
                let screen = doc.screens.iter().find(|s| s["sourcePath"] == *screen)?;
                let root = if let Some(layer) = layer {
                    array(&screen["root"]["children"])
                        .iter()
                        .find(|l| l["name"] == *layer)?
                } else {
                    &screen["root"]
                };
                fn collect<'a>(node: &'a Value, item: &str, found: &mut Vec<&'a Value>) {
                    if matches!(text(&node["kind"]), "item" | "group") && node["name"] == item {
                        found.push(node);
                    }
                    for child in array(&node["children"]) {
                        collect(child, item, found);
                    }
                }
                let mut found = vec![];
                collect(root, item, &mut found);
                (found.len() == 1).then(|| &found[0]["properties"])
            }
        }
    }
}

pub(super) struct Session {
    target: Target,
    versions: Vec<(String, Version)>,
    original: String,
    kept: bool,
    stale: bool,
    pub discarding: bool,
}

impl Session {
    pub fn new(project: &Project, value: &Value, input: &str) -> Option<Self> {
        let target = Target::read(value)?;
        Some(Self {
            versions: target.versions(project),
            target,
            original: input.into(),
            kept: false,
            stale: false,
            discarding: false,
        })
    }

    fn refresh(&mut self, project: &Project) {
        self.stale = self.target.versions(project) != self.versions;
        self.discarding = false;
    }

    pub fn edited(&self, input: &str) -> bool {
        self.kept || self.original != input
    }
    pub fn ready(&self) -> bool {
        !self.stale && !self.discarding
    }

    fn rebase(&mut self, doc: &Document, project: &Project) -> Result<()> {
        ensure!(
            self.target.current(doc).is_some(),
            "The script target is missing or ambiguous."
        );
        self.versions = self.target.versions(project);
        self.stale = false;
        Ok(())
    }

    pub fn review(&mut self, ui: &mut egui::Ui, doc: &Document, project: &Project) {
        ui.small("Keep for later stores this edit in memory only. Check and apply it to include it in the project draft.");
        if !self.stale {
            return;
        }
        ui.colored_label(
            ui.visuals().warn_fg_color,
            "The screen or module changed. Review it before applying this draft.",
        );
        let Some(binding) = self.target.current(doc) else {
            ui.label("The target is missing or ambiguous. Copy your text or undo the project change before trying again.");
            return;
        };
        ui.collapsing("Review current source", |ui| {
            let source = self
                .target
                .versions(project)
                .into_iter()
                .find(|(path, _)| path.to_ascii_lowercase().ends_with(".js"))
                .and_then(|(path, _)| doc.files.get(&path))
                .and_then(|bytes| std::str::from_utf8(bytes).ok());
            egui::ScrollArea::both()
                .id_salt("base")
                .max_height(190.)
                .show(ui, |ui| {
                    ui.monospace(serde_json::to_string_pretty(binding).unwrap_or_default());
                    ui.monospace(source.unwrap_or("No retained JavaScript companion."));
                });
            ui.label("Merge any changes you need into your text, then check it again.");
            if ui.button("Keep my draft on this version").clicked() {
                // The inspected document cannot be replaced under this modal.
                let _ = self.rebase(doc, project);
            }
        });
    }

    pub fn validate(&self, project: &Project, request: &Value, drafts: &Drafts) -> Result<()> {
        ensure!(
            self.ready() && self.target.versions(project) == self.versions,
            "The script source changed. Review the current version before checking this draft."
        );
        ensure!(
            Target::read(request).as_ref() == Some(&self.target),
            "This draft is tied to one script. Restore its original target or open a separate edit."
        );
        // The project view can stay unchanged while a separate writer
        // replaces a file. Check its recorded digest before accepting a plan.
        for (path, _) in &self.versions {
            project.read(path)?;
        }
        if matches!(self.target, Target::New) {
            let path = destination(request);
            ensure!(
                !drafts
                    .entries
                    .iter()
                    .any(|e| serde_json::from_str::<Value>(&e.input)
                        .ok()
                        .is_some_and(|v| destination(&v) == path)),
                "Another script draft uses this module path. Choose another name or resolve that draft first."
            );
        }
        Ok(())
    }
}

fn destination(request: &Value) -> String {
    let op = &request["operations"][0];
    match text(&op["op"]) {
        "createGlobalScript" => format!(
            "{}/{}.hmi.yml",
            text(&op["directory"]).trim().trim_end_matches('/'),
            text(&op["name"]).trim()
        ),
        "setGlobalScript" => text(&op["path"]).into(),
        _ => String::new(),
    }
    .replace('\\', "/")
    .to_lowercase()
}

impl Drafts {
    pub(super) fn module_paths(&self) -> impl Iterator<Item = &str> {
        self.entries
            .iter()
            .filter_map(|edit| match &edit.script.as_ref()?.target {
                Target::Module(path) => Some(path.as_str()),
                _ => None,
            })
    }

    // A resumed caller can refer to the same module path after its kept
    // source was edited again. Invalidate cached previews in that case.
    pub(super) fn generation(&self) -> u64 {
        self.generation
    }

    // Only a kept edit of this exact module and its current source can be
    // compared. Do not follow a path supplied in the advanced JSON editor.
    pub(super) fn module_source(&self, doc: &Document, path: &str) -> Option<String> {
        let mut matches = self.entries.iter().filter_map(|edit| {
            let session = edit.script.as_ref()?;
            match &session.target {
                Target::Module(p) if p == path => Some((edit, session)),
                _ => None,
            }
        });
        let (edit, session) = matches.next()?;
        if matches.next().is_some() || edit.input.len() > 512 * 1024 || session.versions.len() != 2
        {
            return None;
        }
        for (file, version) in &session.versions {
            let bytes = doc.files.get(file)?;
            if bytes.len() as u64 != version.size
                || deifinu::hash::sha256_hex_upper(bytes) != version.version
            {
                return None;
            }
        }
        let mut request: Value = serde_json::from_str(&edit.input).ok()?;
        if Target::read(&request)? != session.target {
            return None;
        }
        let Value::String(source) = request["operations"][0]["source"].take() else {
            return None;
        };
        Some(source)
    }

    pub(super) fn guard_module_actions(&self, request: &Value) -> Result<()> {
        ensure!(
            self.is_empty()
                || !array(&request["operations"]).iter().any(|op| matches!(
                    text(&op["op"]),
                    "renameGlobalFunction" | "renameGlobalScript" | "deleteGlobalScript"
                )),
            "Apply or discard script drafts before renaming or deleting scripts or functions."
        );
        Ok(())
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
    pub fn open(&self) -> bool {
        self.visible
    }
    pub fn count(&self) -> usize {
        self.entries.len()
    }
    pub fn show(&mut self, closing: bool) {
        self.visible = true;
        self.closing = closing;
        self.discard = None;
    }
    pub fn keep(&mut self, mut edit: Edit) {
        let Some(session) = &mut edit.script else {
            return;
        };
        session.kept = true;
        session.discarding = false;
        edit.preview = None;
        self.entries.push(edit);
        self.generation += 1;
    }

    fn take(&mut self, index: usize, project: &Project) -> Edit {
        let mut edit = self.entries.remove(index);
        if let Some(session) = &mut edit.script {
            session.refresh(project);
        }
        edit
    }

    pub fn resume(&mut self, project: &Project, request: &Value) -> Option<Edit> {
        let target = Target::read(request)?;
        if target == Target::New {
            return None;
        }
        let index = self
            .entries
            .iter()
            .position(|edit| edit.script.as_ref().is_some_and(|s| s.target == target))?;
        Some(self.take(index, project))
    }
    pub fn warning(&self, ui: &mut egui::Ui) {
        if !self.is_empty() {
            ui.colored_label(
                ui.visuals().warn_fg_color,
                format!(
                    "Unapplied script drafts ({}) stay in memory and are excluded from saves, recovery and exports.",
                    self.count()
                ),
            );
        }
    }
}

fn review_draft(ui: &mut egui::Ui, edit: &Edit) {
    let request = serde_json::from_str::<Value>(&edit.input).unwrap_or_default();
    let op = &request["operations"][0];
    let code = match text(&op["op"]) {
        "createGlobalScript" | "setGlobalScript" => op["source"].as_str(),
        "setPropertyScript" => op["script"].as_str(),
        "setEvent" => op["action"]["script"].as_str(),
        _ => None,
    };
    egui::ScrollArea::both().max_height(180.).show(ui, |ui| {
        ui.monospace(code.unwrap_or(&edit.input));
    });
}

impl Desk {
    pub(super) fn show_script_drafts(&mut self, closing: bool) {
        self.stop_scripts();
        self.script_drafts.show(closing);
    }

    pub(super) fn script_drafts_dialog(&mut self, ctx: &egui::Context) {
        if !self.script_drafts.open() {
            return;
        }
        let can_edit = self.editing();
        let Some(project) = &self.project else { return };
        let drafts = &mut self.script_drafts;
        let mut reopen = None;
        let mut close = false;
        let reply = egui::Modal::new(egui::Id::unique("unapplied scripts")).show(ctx, |ui| {
            ui.set_width((ctx.content_rect().width() - 60.).clamp(340., 630.));
            ui.heading("Script drafts");
            if drafts.closing {
                ui.label("Apply or discard each script draft before closing the project.");
            }
            drafts.warning(ui);
            if !can_edit {
                ui.small("Switch to Edit to reopen a script draft.");
            }
            egui::ScrollArea::vertical()
                .id_salt("scripts")
                .max_height((ctx.content_rect().height() - 240.).max(120.))
                .show(ui, |ui| {
                    for (i, edit) in drafts.entries.iter().enumerate() {
                        let Some(session) = &edit.script else {
                            continue;
                        };
                        ui.push_id(edit.id, |ui| {
                            ui.separator();
                            ui.strong(session.target.label(&edit.input));
                            if session.target.versions(project) != session.versions {
                                ui.label("Source changed · review before applying");
                            }
                            ui.horizontal(|ui| {
                                if ui
                                    .add_enabled(
                                        can_edit && drafts.discard.is_none(),
                                        egui::Button::new("Reopen"),
                                    )
                                    .clicked()
                                {
                                    reopen = Some(i);
                                }
                                if ui.button("Discard…").clicked() {
                                    drafts.discard = Some(Discard::One(i));
                                }
                            });
                            ui.collapsing("Review draft", |ui| {
                                review_draft(ui, edit);
                            });
                        });
                    }
                });
            if let Some(discard) = &drafts.discard {
                let target = match *discard {
                    Discard::One(i) => {
                        let e = &drafts.entries[i];
                        e.script.as_ref().unwrap().target.label(&e.input)
                    }
                    Discard::All => "all unapplied scripts".into(),
                };
                ui.label(format!("Discard {target}? This cannot be undone."));
                ui.horizontal(|ui| {
                    if ui.button("Confirm discard").clicked() {
                        match drafts.discard.take() {
                            Some(Discard::One(i)) => {
                                drafts.entries.remove(i);
                            }
                            Some(Discard::All) => drafts.entries.clear(),
                            None => {}
                        }
                    }
                    if ui.button("Keep drafts").clicked() {
                        drafts.discard = None;
                    }
                });
            } else {
                ui.horizontal(|ui| {
                    if ui.button("Return to project").clicked() {
                        close = true;
                    }
                    if drafts.count() > 1 && ui.button("Discard all…").clicked() {
                        drafts.discard = Some(Discard::All);
                    }
                });
            }
        });
        if let Some(i) = reopen {
            self.edit = Some(drafts.take(i, project));
            close = true;
        }
        if close || reply.should_close() || drafts.is_empty() {
            drafts.visible = false;
            drafts.discard = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use deifinu::{batch, editor};
    use serde_json::json;

    fn setup() -> Result<(tempfile::TempDir, PathBuf, Desk)> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?.join("Panel.deifinu");
        editor::create(&root, None)?;
        let mut project = Project::open(&root)?;
        for op in [
            json!({"op":"createScreen","name":"Panel","width":640,"height":360}),
            json!({"op":"addItem","type":"HmiRectangle","name":"Lamp"}),
        ] {
            let plan = batch::apply(&project, &json!({"screen":"Panel","operations":[op]}))?;
            ensure!(plan.success(), "{:?}", plan.diagnostics);
            project = project.save(plan.changes)?;
        }
        let mut desk = Desk::default();
        desk.open(&root)?;
        Ok((dir, root, desk))
    }

    fn tap(source: &str) -> Value {
        json!({"op":"setEvent","item":"Lamp","event":"Tapped","action":{"kind":"script","script":source}})
    }

    fn button(ctx: &egui::Context, desk: &mut Desk, label: &str) {
        let mut frame = |events| {
            let mut output = ctx.run_ui(
                egui::RawInput {
                    screen_rect: Some(egui::Rect::from_min_size(
                        egui::Pos2::ZERO,
                        vec2(1280., 810.),
                    )),
                    events,
                    ..Default::default()
                },
                |ui| desk.draw(ui),
            );
            output.textures_delta.clear();
            output
        };
        frame(vec![]);
        let pos = frame(vec![])
            .shapes
            .into_iter()
            .rev()
            .find_map(|s| match s.shape {
                egui::Shape::Text(t) if t.galley.text() == label => {
                    Some(t.visual_bounding_rect().center())
                }
                _ => None,
            })
            .unwrap_or_else(|| panic!("Missing {label}"));
        for pressed in [true, false] {
            frame(vec![
                egui::Event::PointerMoved(pos),
                egui::Event::PointerButton {
                    pos,
                    button: egui::PointerButton::Primary,
                    pressed,
                    modifiers: Default::default(),
                },
            ]);
        }
        assert!(desk.error.is_none(), "After {label}: {:?}", desk.error);
    }

    #[test]
    fn kept_scripts_survive_close_and_require_a_new_check_before_apply() -> Result<()> {
        let (_dir, root, mut desk) = setup()?;
        let revision = desk.project.as_ref().unwrap().revision();
        let ctx = egui::Context::default();
        theme(&ctx);
        desk.edit_screen(tap(""));
        let edit = desk.edit.as_mut().unwrap();
        let id = edit.id;
        edit.input = edit.input.replace(
            "\"script\": \"\"",
            "\"script\": \"HMIRuntime.Trace('retained');\"",
        );
        button(&ctx, &mut desk, "Check changes");
        assert!(
            desk.edit
                .as_ref()
                .unwrap()
                .preview
                .as_ref()
                .unwrap()
                .success()
        );
        button(&ctx, &mut desk, "Keep for later");
        assert!(!desk.dirty() && desk.edit.is_none());
        assert_eq!(desk.script_drafts.count(), 1);
        assert!(desk.open(&root).is_err() && desk.example().is_err());
        assert!(Project::open(&root)?.read_recovery()?.is_none());
        let mut input = egui::RawInput::default();
        input
            .viewports
            .get_mut(&egui::ViewportId::ROOT)
            .unwrap()
            .events
            .push(egui::ViewportEvent::Close);
        let mut output = ctx.run_ui(input, |ui| desk.workspace_input(ui.ctx()));
        output.textures_delta.clear();
        assert!(
            output.viewport_output[&egui::ViewportId::ROOT]
                .commands
                .iter()
                .any(|cmd| matches!(cmd, egui::ViewportCommand::CancelClose))
        );
        assert!(desk.script_drafts.open() && desk.workspace_modal());
        button(&ctx, &mut desk, "Reopen");
        let edit = desk.edit.as_ref().unwrap();
        assert_eq!(id, edit.id);
        assert!(
            edit.input.contains("retained")
                && edit.preview.is_none()
                && desk.script_drafts.is_empty()
        );
        button(&ctx, &mut desk, "Check changes");
        button(&ctx, &mut desk, "Apply to draft");
        assert!(desk.dirty() && desk.edit.is_none() && !desk.scripts.running());
        let project = Project::open(&root)?;
        assert_eq!(project.revision(), revision);
        assert!(project.read_recovery()?.is_some());
        assert!(
            desk.doc
                .files
                .iter()
                .any(|(path, data)| path.ends_with(".hmi.js")
                    && String::from_utf8_lossy(data).contains("retained"))
        );
        Ok(())
    }

    #[test]
    fn stale_drafts_require_review_and_cannot_retarget_another_event() -> Result<()> {
        let (_dir, _root, mut desk) = setup()?;
        desk.edit_screen(tap("HMIRuntime.Trace('mine');"));
        let original = desk.edit.take().unwrap();
        let id = original.id;
        assert_eq!(original.script.as_ref().unwrap().versions.len(), 1);
        desk.script_drafts.keep(original);
        let request = json!({"screen":"Panel","operations":[tap("HMIRuntime.Trace('theirs');")]});
        let plan = batch::apply(desk.project.as_ref().unwrap(), &request)?;
        desk.apply_checked(request, plan)?;
        assert_eq!(desk.script_drafts.count(), 1);
        desk.publish(Default::default(), None)?;
        desk.edit_screen(tap(""));
        let mut edit = desk.edit.take().unwrap();
        assert_eq!(edit.id, id);
        assert!(edit.input.contains("mine") && !edit.script.as_ref().unwrap().ready());
        assert!(desk.check_edit(&edit).is_err());
        let script = edit.script.as_mut().unwrap();
        script.rebase(&desk.doc, desk.project.as_ref().unwrap())?;
        assert_eq!(script.versions.len(), 2);
        let plan = desk.check_edit(&edit)?;
        assert!(plan.success() && !plan.changes.is_empty());
        edit.input = edit.input.replace("Tapped", "Pressed");
        let error = desk.check_edit(&edit).err().unwrap().to_string();
        assert!(error.contains("one script"));
        Ok(())
    }

    #[test]
    fn definition_shows_kept_and_applied_exports_without_running_or_applying_them() -> Result<()> {
        let (_dir, root, mut desk) = setup()?;
        let project = desk.project.as_ref().unwrap();
        let create = json!({"op":"createGlobalScript","name":"Tools","directory":"source/Scripts","source":"export function f() { return 'applied'; }"});
        let plan = batch::apply(project, &json!({"operations":[create]}))?;
        ensure!(plan.success(), "{:?}", plan.diagnostics);
        project.save(plan.changes)?;
        desk.open(&root)?;
        let revision = desk.project.as_ref().unwrap().revision();
        desk.edit_screen(json!({"op":"setGlobalScript","path":"source/Scripts/Tools.hmi.yml","source":"export function f() { return 'kept'; }"}));
        desk.script_drafts.keep(desk.edit.take().unwrap());
        let definition = |source: &str, desk: &Desk| {
            let ctx = egui::Context::default();
            let mut action = tap(source);
            action["action"]["imports"] = json!([{"module":"Tools","alias":"helpers"}]);
            let input = egui::RawInput {
                events: vec![egui::Event::Key {
                    key: egui::Key::F12,
                    physical_key: None,
                    pressed: true,
                    repeat: false,
                    modifiers: Default::default(),
                }],
                ..Default::default()
            };
            let mut output = ctx.run_ui(input, |ui| {
                egui::CentralPanel::default().show(ui, |ui| {
                    let id = ui.make_persistent_id("javascript editor");
                    ui.memory_mut(|m| m.request_focus(id));
                    script_edit::fields(
                        ui,
                        &mut action,
                        &desk.doc,
                        desk.doc.screens.first(),
                        &desk.script_drafts,
                    );
                });
            });
            output.textures_delta.clear();
            assert_eq!(action["action"]["script"], source);
            output
                .shapes
                .into_iter()
                .filter_map(|s| match s.shape {
                    egui::Shape::Text(t) => Some(t.galley.text().to_owned()),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n")
        };
        let text = definition("helpers.f", &desk);
        assert!(
            text.contains("'applied'")
                && text.contains("'kept'")
                && text.contains("Unapplied draft"),
            "{text}"
        );
        assert!(!definition("const helpers = other; helpers.f", &desk).contains("'kept'"));
        assert!(!definition("other.helpers.f", &desk).contains("'kept'"));
        // Same length, different contents. Neither the metadata nor the
        // companion can change under a kept script.
        for path in [
            "source/Scripts/Tools.hmi.yml",
            "source/Scripts/Tools.hmi.js",
        ] {
            desk.doc.files.get_mut(path).unwrap()[0] ^= 1;
            assert!(!definition("helpers.f", &desk).contains("'kept'"));
            desk.doc.files.get_mut(path).unwrap()[0] ^= 1;
        }
        let edit = &mut desk.script_drafts.entries[0];
        edit.input = edit.input.replace("Tools.hmi.yml", "Other.hmi.yml");
        assert!(!definition("helpers.f", &desk).contains("'kept'"));
        assert_eq!(desk.script_drafts.count(), 1);
        assert!(!desk.dirty() && !desk.scripts.running());
        assert_eq!(Project::open(&root)?.revision(), revision);
        Ok(())
    }

    #[test]
    fn global_actions_open_a_review_without_writing_the_project() -> Result<()> {
        let (_dir, root, mut desk) = setup()?;
        let project = desk.project.as_ref().unwrap();
        let create = json!({"op":"createGlobalScript","name":"Tools","directory":"source/Scripts","source":"export function f() {}"});
        let plan = batch::apply(project, &json!({"operations":[create]}))?;
        ensure!(plan.success(), "{:?}", plan.diagnostics);
        project.save(plan.changes)?;
        desk.open(&root)?;
        let revision = desk.project.as_ref().unwrap().revision();
        let ctx = egui::Context::default();
        theme(&ctx);
        for step in [
            "Project",
            "Global scripts",
            "Scripts/Tools",
            "Rename function…",
        ] {
            button(&ctx, &mut desk, step);
        }
        let edit = desk.edit.as_mut().unwrap();
        let mut input = serde_json::from_str::<Value>(&edit.input)?;
        assert_eq!(input["operations"][0]["op"], "renameGlobalFunction");
        assert_eq!(input["operations"][0]["from"], "f");
        input["operations"][0]["to"] = json!("newName");
        edit.input = serde_json::to_string_pretty(&input)?;
        button(&ctx, &mut desk, "Check changes");
        assert!(
            desk.edit
                .as_ref()
                .unwrap()
                .preview
                .as_ref()
                .unwrap()
                .success()
        );
        assert_eq!(Project::open(&root)?.revision(), revision);
        Ok(())
    }

    #[test]
    fn invalid_property_and_duplicate_module_drafts_can_be_reviewed_and_discarded() -> Result<()> {
        let (_dir, root, mut desk) = setup()?;
        let module = json!({"op":"createGlobalScript","name":"Tools","directory":"source/Scripts","source":"export function f() {}"});
        for op in [
            json!({"op":"setPropertyScript","item":"Lamp","property":"Visible","script":"return )"}),
            module.clone(),
        ] {
            desk.edit_screen(op);
            let edit = desk.edit.take().unwrap();
            let plan = desk.check_edit(&edit)?;
            assert_eq!(plan.success(), desk.script_drafts.count() == 1);
            desk.script_drafts.keep(edit);
        }
        // A non-script form can also contain advanced batch JSON. A later
        // operation must not invalidate even an unrelated pending script.
        for change in [
            "renameGlobalScript",
            "renameGlobalFunction",
            "deleteGlobalScript",
        ] {
            let request = json!({"operations":[{"op":"moveItem"},{"op":change}]});
            assert!(desk.script_drafts.guard_module_actions(&request).is_err());
        }
        desk.script_drafts
            .guard_module_actions(&json!({"operations":[{"op":"moveItem"}]}))?;
        desk.edit_screen(module);
        let edit = desk.edit.take().unwrap();
        assert!(
            desk.check_edit(&edit)
                .err()
                .unwrap()
                .to_string()
                .contains("Another script draft")
        );
        let ctx = egui::Context::default();
        theme(&ctx);
        button(&ctx, &mut desk, "Script drafts (2)…");
        button(&ctx, &mut desk, "Discard all…");
        assert_eq!(desk.script_drafts.count(), 2);
        button(&ctx, &mut desk, "Confirm discard");
        assert!(desk.script_drafts.is_empty() && !desk.workspace_modal() && !desk.dirty());
        assert!(Project::open(&root)?.read_recovery()?.is_none());
        desk.open(&root)?;
        Ok(())
    }
}
