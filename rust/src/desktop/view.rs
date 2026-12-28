//! Presentation-only state. Always re-evaluate the normal scene when leaving
//! Inspect, so showing a hidden object cannot make it a simulation target.
use super::*;
use deifinu::render::PreviewOptions;
use serde::Serialize;

#[derive(Default)]
pub(super) struct View {
    pub options: PreviewOptions,
    pub paused: bool,
    pub screen_filter: String,
    pub dark: bool,
    pub compact: bool,
    pub hide_inspector: bool,
    pub hide_navigator: bool,
    pub last_update: Duration,
    pub previewing: bool,
    info: Option<Info>,
}

struct Info {
    issues: Vec<Value>,
    checked: bool,
    filter: String,
    tab: Tab,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Tab {
    Summary,
    Issues,
    Files,
    About,
}

impl View {
    pub fn information_open(&self) -> bool {
        self.info.is_some()
    }

    pub fn reset_document(&mut self) {
        self.info = None;
        self.screen_filter.clear();
        self.options.visibility.clear();
        self.paused = false;
        self.previewing = false;
    }

    fn changed(&self) -> bool {
        let o = &self.options;
        o.editor
            || o.show_hidden
            || o.highlight_fallbacks
            || o.stretch_embeds
            || !o.visibility.is_empty()
    }
}

impl Desk {
    pub(super) fn inspection_mode(&self) -> bool {
        !self.editing() && !self.scripts.operating()
    }
    pub(super) fn using_preview(&self) -> bool {
        self.inspection_mode() && self.view.changed()
    }

    pub(super) fn displayed_scene(&self, screen: &Value) -> Result<Scene> {
        if self.using_preview() {
            self.simulation()
                .preview(screen, &self.scripts.overlays, &self.view.options)
        } else {
            self.simulation().scene(screen, &self.scripts.overlays)
        }
    }

    pub(super) fn set_visibility(&mut self, address: Address, visible: bool) {
        if !self.inspection_mode() || self.scene.find(&address).is_none() {
            return;
        }
        self.view.options.visibility.insert(address, visible);
        self.invalidate();
    }

    pub(super) fn view_menu(&mut self, ui: &mut egui::Ui) {
        ui.menu_button("View", |ui| {
            if ui.button("Bundle summary…").clicked() {
                self.open_info(Tab::Summary);
                ui.close();
            }
            if ui.button("Problems & info…").clicked() {
                self.open_info(Tab::Issues);
                ui.close();
            }
            if ui.button("Retained files…").clicked() {
                self.open_info(Tab::Files);
                ui.close();
            }
            if ui.button("About & licenses…").clicked() {
                self.open_info(Tab::About);
                ui.close();
            }
            ui.separator();
            let inspect = self.inspection_mode();
            if !inspect {
                ui.weak("Return to Inspect for preview options.");
            }
            let mut changed = false;
            ui.add_enabled_ui(inspect, |ui| {
                let options = &mut self.view.options;
                ui.horizontal(|ui| {
                    changed |= ui
                        .selectable_value(&mut options.editor, false, "At rest")
                        .changed();
                    changed |= ui
                        .selectable_value(&mut options.editor, true, "Editor view")
                        .changed();
                });
                changed |= ui
                    .add_enabled(
                        !options.editor,
                        egui::Checkbox::new(&mut options.show_hidden, "Outline hidden objects"),
                    )
                    .changed();
                changed |= ui
                    .checkbox(&mut options.highlight_fallbacks, "Highlight fallbacks")
                    .changed();
                changed |= ui
                    .checkbox(&mut options.stretch_embeds, "Stretch embedded screens")
                    .changed();
                ui.checkbox(&mut self.view.paused, "Pause flashing");
                let count = options.visibility.len();
                if ui
                    .add_enabled(
                        count > 0,
                        egui::Button::new(format!("Reset visibility ({count})")),
                    )
                    .clicked()
                {
                    options.visibility.clear();
                    changed = true;
                }
            });
            if changed {
                self.invalidate();
            }
            if ui
                .add_enabled(
                    self.doc.screens.get(self.screen).is_some(),
                    egui::Button::new("Export render model…"),
                )
                .clicked()
            {
                ui.close();
                if let Some(path) = rfd::FileDialog::new()
                    .set_title("Export visible scene and properties to a new JSON file")
                    .set_file_name("screen-render-model.json")
                    .save_file()
                {
                    let result = self.export_model(&path);
                    self.report(result);
                }
            }
            ui.separator();
            if ui.checkbox(&mut self.view.dark, "Dark theme").changed() {
                apply_theme(ui.ctx(), self.view.dark);
            }
            ui.checkbox(&mut self.view.hide_navigator, "Hide navigator");
            ui.checkbox(&mut self.view.hide_inspector, "Hide inspector");
            ui.checkbox(&mut self.view.compact, "Focus canvas");
            ui.weak(format!(
                "Last scene update  {:.1} ms",
                self.view.last_update.as_secs_f64() * 1000.
            ));
        });
    }

    pub(super) fn open_issues(&mut self) {
        self.open_info(Tab::Issues);
    }

    fn open_info(&mut self, tab: Tab) {
        let issues = vec![];
        self.view.info = Some(Info {
            issues,
            checked: false,
            filter: String::new(),
            tab,
        });
    }

    pub(super) fn view_info(&mut self, ctx: &egui::Context) {
        let Some(mut info) = self.view.info.take() else {
            return;
        };
        if info.tab == Tab::Issues && !info.checked {
            info.checked = true;
            if let Some(project) = &self.project {
                info.issues = project.check(None).unwrap_or_else(|e| {
                    vec![serde_json::json!({
                        "message": e.to_string(),
                        "severity": "error",
                        "code": "project_check"
                    })]
                });
            }
        }
        let mut open = true;
        let mut jump = None;
        let mut details = None;
        let mut scenario = None;
        let count = info.issues.len() + self.doc.warnings.len() + self.scene.problems.len();
        egui::Window::new("Problems & info").default_size([610.,440.]).open(&mut open).show(ctx,|ui|{
            ui.horizontal_wrapped(|ui|{
                ui.selectable_value(&mut info.tab,Tab::Summary,"Summary");
                if ui.selectable_value(&mut info.tab,Tab::Issues,format!("Problems ({count})")).changed() {
                    ctx.request_repaint();
                }
                ui.selectable_value(&mut info.tab,Tab::Files,"Files");
                ui.selectable_value(&mut info.tab,Tab::About,"About");
            });
            ui.separator();
            if matches!(info.tab,Tab::Issues|Tab::Files) {
                ui.add(egui::TextEdit::singleline(&mut info.filter).desired_width(f32::INFINITY).hint_text("Filter results"));
            }
            let query=info.filter.to_lowercase();
            egui::ScrollArea::vertical().id_salt(("info", info.tab as usize)).show(ui,|ui|match info.tab {
                Tab::Summary=>{
                    summary(ui,&self.doc);
                    section(ui,"Scenarios");
                    if self.doc.scenarios.is_empty(){ui.weak("No scenarios in this bundle.");}
                    for (i,s) in self.doc.scenarios.iter().enumerate(){
                        ui.push_id(i,|ui|{
                            ui.horizontal_wrapped(|ui|{
                                ui.strong(text(&s["name"]));
                                ui.weak(format!("{} inputs",s["values"].as_object().map_or(0,|m|m.len())));
                                if self.inspection_mode() && ui.button("Apply").clicked(){scenario=Some(i);}
                            });
                            ui.label(text(&s["description"]));
                            ui.monospace(text(&self.doc.manifest["contents"]["scenarios"][i]));
                            ui.separator();
                        });
                    }
                }
                Tab::Issues if !info.checked=>{ ui.weak("Checking project…"); }
                Tab::Issues=>{
                    let mut visible=0;
                    for issue in &info.issues {
                        if !issue.to_string().to_lowercase().contains(&query){continue;}
                        visible+=1;
                        ui.push_id(visible,|ui|{
                            ui.horizontal_wrapped(|ui|{
                                ui.strong(text(&issue["severity"]));
                                ui.monospace(text(&issue["code"]));
                                if let Some(index)=issue["screen"].as_str().and_then(|name|self.doc.screen(name).ok())
                                && ui.link(format!("Open {}",text(&issue["screen"]))).clicked(){jump=Some(index);}
                            });
                            ui.label(text(&issue["message"]));
                            if let Some(hint)=issue["suggestion"].as_str(){ui.weak(hint);}
                            ui.separator();
                        });
                    }
                    for (scope,items) in [("Bundle",&self.doc.warnings),("Current screen",&self.scene.problems)]{
                        for message in items.iter().filter(|s|s.to_lowercase().contains(&query)){
                            visible+=1;
                            ui.strong(scope);
                            ui.label(message);
                            ui.separator();
                        }
                    }
                    if visible==0 {
                        ui.weak(if count==0{"No project, bundle or current layout issues."}else{"No matching issues."});
                    }
                    ui.weak("Script diagnostics are available from the script toolbar and editor.");
                }
                Tab::Files=>{
                    let mut found=false;
                    for (path,data) in &self.doc.files {
                        if !path.to_lowercase().contains(&query){continue;}
                        found=true;
                        ui.horizontal_wrapped(|ui|{
                            let extension=Path::new(path).extension().and_then(|e|e.to_str()).unwrap_or_default();
                            let is_text=matches!(extension.to_ascii_lowercase().as_str(),"yml"|"yaml"|"js"|"json"|"svg"|"txt");
                            if ui.add_enabled(is_text && data.len()<=1024*1024,egui::Link::new(path)).clicked(){
                                details=Some((path.clone(),String::from_utf8_lossy(data).into_owned()));
                            }
                            ui.weak(format!("{} bytes",data.len()));
                        });
                    }
                    if !found{ui.weak("No matching files.");}
                    ui.weak("Read-only text previews are limited to 1 MiB.");
                    ui.weak("Scripts are never executed here.");
                }
                Tab::About=>{
                    ui.heading(concat!("Deifinu ",env!("CARGO_PKG_VERSION")));
                    ui.label("Native offline preview. Verify behavior in the target Runtime before commissioning.");
                    ui.label("The preview archive includes dependency and Rust license notices.");
                    ui.separator();
                    ui.label(include_str!("../../../LICENSE"));
                }
            });
        });
        if let Some(index) = jump {
            self.choose_screen(index);
            open = false;
        }
        if let Some(index) = scenario {
            self.scenario = Some(index);
            self.apply_scenario();
            open = false;
        }
        if details.is_some() {
            self.details = details;
        }
        if open {
            self.view.info = Some(info);
        }
    }
    fn export_model(&mut self, path: &Path) -> Result<()> {
        self.refresh_scene()?;
        let root = self
            .scripts
            .preview
            .as_ref()
            .or_else(|| self.doc.screens.get(self.screen))
            .context("No active screen")?;
        anyhow::ensure!(
            !self.scene.items.is_empty(),
            "No evaluated scene available."
        );
        let items: Vec<_> = self
            .scene
            .items
            .iter()
            .map(|hit| ModelItem {
                address: &hit.address,
                parent: hit.parent.as_ref(),
                name: &hit.name,
                kind: &hit.kind,
                bounds: hit.bounds,
                visible: hit.visible,
                operable: hit.operable,
                properties: &hit.properties,
            })
            .collect();
        let data = Model {
            schema: "deifinu.native-scene.1",
            name: text(&root["name"]),
            source_path: text(&root["sourcePath"]),
            language: &self.language,
            items,
            problems: &self.scene.problems,
        };
        let mut bytes = Vec::new();
        serde_json::to_writer_pretty(Limited(&mut bytes), &data)?;
        deifinu::bundle::write_new(path, &bytes)?;
        self.status = "Render model exported".into();
        Ok(())
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Model<'a> {
    schema: &'static str,
    name: &'a str,
    source_path: &'a str,
    language: &'a str,
    items: Vec<ModelItem<'a>>,
    problems: &'a [String],
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ModelItem<'a> {
    address: &'a Address,
    parent: Option<&'a Address>,
    name: &'a str,
    kind: &'a str,
    bounds: [f64; 4],
    visible: bool,
    operable: bool,
    properties: &'a Value,
}

fn summary(ui: &mut egui::Ui, doc: &Document) {
    let manifest = &doc.manifest;
    ui.heading(text(&manifest["name"]));
    let source = &manifest["source"];
    egui::Grid::new("source facts")
        .num_columns(2)
        .show(ui, |ui| {
            for (label, value) in [
                ("Bundle version", &manifest["schemaVersion"]),
                ("Captured", &manifest["createdAt"]),
                ("TIA version", &source["tiaVersion"]),
                ("Project", &source["project"]),
                ("HMI device", &source["hmiDevice"]),
                ("Device type", &source["deviceType"]),
            ] {
                ui.weak(label);
                ui.label(value.as_str().unwrap_or("Unknown"));
                ui.end_row();
            }
            ui.weak("Languages");
            ui.label(
                array(&manifest["languages"])
                    .iter()
                    .filter_map(Value::as_str)
                    .collect::<Vec<_>>()
                    .join(", "),
            );
            ui.end_row();
        });
    ui.separator();
    ui.label(format!(
        "{} screens  ·  {} faceplates  ·  {} scenarios  ·  {} files",
        doc.screens.len(),
        doc.definitions.len(),
        doc.scenarios.len(),
        doc.files.len()
    ));
    if let Some(data) = manifest["contents"]["graphics"]
        .as_str()
        .and_then(|p| doc.files.get(p))
        && let Ok(index) = serde_json::from_slice::<Value>(data)
    {
        let all = array(&index["graphics"]);
        ui.label(format!(
            "{} graphics  ·  {} unnamed",
            all.len(),
            all.iter().filter(|v| v["name"].is_null()).count()
        ));
    }
}

struct Limited<'a>(&'a mut Vec<u8>);
impl std::io::Write for Limited<'_> {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        if data.len() > 32 * 1024 * 1024 - self.0.len() {
            return Err(std::io::Error::other("Render model exceeds 32 MiB."));
        }
        self.0.extend_from_slice(data);
        Ok(data.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn model_export_is_read_only_scoped_and_create_new() -> Result<()> {
        let mut desk = Desk::default();
        desk.example()?;
        let root = tempfile::tempdir()?;
        let target = root.path().join("model.json");
        let before = desk.doc.screens.clone();
        let tags = desk.tags.clone();
        desk.view.options.editor = true;
        desk.export_model(&target)?;
        let bytes = std::fs::read(&target)?;
        let json: Value = serde_json::from_slice(&bytes)?;
        assert_eq!(json["schema"], "deifinu.native-scene.1");
        assert_eq!(json["name"], before[0]["name"]);
        assert!(
            array(&json["items"])
                .iter()
                .any(|i| !array(&i["address"]["route"]).is_empty())
        );
        desk.switch_screen(1);
        assert!(desk.export_model(&target).is_err());
        assert_eq!(std::fs::read(&target)?, bytes);
        assert_eq!(desk.doc.screens, before);
        assert_eq!(desk.tags, tags);
        Ok(())
    }

    #[test]
    fn information_tabs_and_compact_mode_render_at_minimum_size() -> Result<()> {
        let mut desk = Desk::default();
        desk.example()?;
        let ctx = egui::Context::default();
        theme(&ctx);
        desk.view.dark = true;
        apply_theme(&ctx, true);
        desk.view.options.show_hidden = true;
        for tab in [Tab::Summary, Tab::Files, Tab::Issues, Tab::About] {
            desk.view.compact = matches!(tab, Tab::Files | Tab::About);
            desk.open_info(tab);
            let input = egui::RawInput {
                screen_rect: Some(egui::Rect::from_min_size(
                    egui::Pos2::ZERO,
                    vec2(920., 590.),
                )),
                ..Default::default()
            };
            let output = ctx.run(input, |ctx| desk.draw(ctx));
            assert!(!output.shapes.is_empty());
            assert!(desk.texture.is_some() && desk.error.is_none());
            assert!(ctx.style().visuals.dark_mode);
        }
        desk.script_demo()?;
        assert!(desk.view.info.is_none());
        Ok(())
    }
}
