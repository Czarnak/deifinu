#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]
mod actions;
mod arrange;
mod examples;
mod form;
mod gestures;
mod inspector;
mod link;
mod live;
mod preferences;
mod properties;
mod readiness;
mod reference;
mod registry_ui;
mod script_drafts;
mod script_edit;
mod scripts;
mod support;
mod tag_panel;
mod toolbox;
mod usages;
mod view;
mod viewport;
mod workspace;

use anyhow::{Context, Result};
use deifinu::{
    bundle::{Document, Files, array},
    editor::Project,
    render::{Address, FlashPhases, Route, Scene, Simulation, nodes, number, text},
};
use eframe::egui::{self, Color32 as Color, RichText as Text, vec2};
use serde_json::Value;
use std::collections::{BTreeMap, VecDeque};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const NAVY: Color = Color::from_rgb(19, 40, 59);
const ACCENT: Color = Color::from_rgb(1, 111, 104);
const MUTED: Color = Color::from_rgb(87, 111, 130);
const PALE: Color = Color::from_rgb(222, 241, 239);
const LINE: Color = Color::from_rgb(214, 224, 231);
const PAPER: Color = Color::from_rgb(249, 251, 253);

fn main() -> eframe::Result {
    if std::env::args_os()
        .nth(1)
        .is_some_and(|arg| arg == scripts::WORKER_ARG)
    {
        std::process::exit(i32::from(scripts::serve().is_err()));
    }
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_inner_size([1280., 810.])
            .with_min_inner_size([920., 590.]),
        ..Default::default()
    };
    let path = std::env::args_os().nth(1).map(PathBuf::from);
    eframe::run_native(
        "Deifinu",
        options,
        Box::new(move |cc| {
            let mut app = Desk::default();
            app.restore_theme(&cc.egui_ctx);
            let startup = match path {
                Some(p) => app.open(&p),
                None => app.example(),
            };
            app.report(startup);
            Ok(Box::new(app))
        }),
    )
}

#[cfg(test)]
fn theme(ctx: &egui::Context) {
    apply_theme(ctx, false);
}

fn muted(ui: &egui::Ui) -> Color {
    if ui.visuals().dark_mode {
        Color::from_rgb(170, 189, 208)
    } else {
        MUTED
    }
}

fn accent(ui: &egui::Ui) -> Color {
    if ui.visuals().dark_mode {
        Color::from_rgb(109, 223, 201)
    } else {
        ACCENT
    }
}

fn apply_theme(ctx: &egui::Context, dark: bool) {
    if dark {
        let mut visuals = egui::Visuals::dark();
        visuals.panel_fill = Color::from_rgb(28, 44, 58);
        visuals.selection.bg_fill = Color::from_rgb(0, 93, 91);
        ctx.set_visuals(visuals);
    } else {
        let mut visuals = egui::Visuals::light();
        visuals.panel_fill = Color::WHITE;
        visuals.extreme_bg_color = Color::from_rgb(240, 245, 249);
        visuals.override_text_color = Some(NAVY);
        visuals.widgets.inactive.weak_bg_fill = Color::from_rgb(233, 240, 245);
        visuals.widgets.hovered.weak_bg_fill = Color::from_rgb(209, 227, 234);
        visuals.selection.bg_fill = PALE;
        visuals.selection.stroke = egui::Stroke::new(1.0_f32, ACCENT);
        visuals.widgets.noninteractive.bg_stroke = egui::Stroke::new(1_f32, LINE);
        ctx.set_visuals(visuals);
    }
    ctx.global_style_mut(|s| {
        s.spacing.item_spacing = vec2(8., 7.);
        s.spacing.button_padding = vec2(10., 6.);
        s.spacing.interact_size.y = 26.;
        for style in [egui::TextStyle::Button, egui::TextStyle::Body] {
            s.text_styles.insert(style, egui::FontId::proportional(14.));
        }
    });
}

fn section(ui: &mut egui::Ui, label: &str) {
    ui.add_space(5.);
    ui.label(
        Text::new(label.to_uppercase())
            .extra_letter_spacing(1.)
            .color(muted(ui))
            .size(11.)
            .strong(),
    );
}
fn primary(ui: &mut egui::Ui, label: &str) -> bool {
    ui.add(egui::Button::new(Text::new(label).color(Color::WHITE).strong()).fill(ACCENT))
        .clicked()
}

#[derive(Default)]
struct Desk {
    doc: Document,
    view: view::View,
    project: Option<Project>,
    draft: workspace::Draft,
    script_drafts: script_drafts::Drafts,
    registry_ui: registry_ui::Manager,
    live: live::Panel,
    usages: usages::Browser,
    arrange: arrange::Arrange,
    toolbox: toolbox::Toolbox,
    bundle_root: Option<PathBuf>,
    screen: usize,
    selected: Option<usize>,
    inspected: Option<Address>,
    scene: Scene,
    scene_dirty: bool,
    scene_revision: u64,
    query: String,
    show_tags: bool,
    tag_panel: tag_panel::Panel,
    scenario: Option<usize>,
    language: String,
    tags: BTreeMap<String, Value>,
    texture: Option<egui::TextureHandle>,
    wireframe: bool,
    zoom: Option<f32>,
    status: String,
    error: Option<String>,
    details: Option<(String, String)>,
    path: Option<actions::Picker>,
    workspace: Option<actions::WorkspaceSelection>,
    edit: Option<actions::Edit>,
    phases: FlashPhases,
    flash: Option<Instant>,
    failed_frame: bool,
    inputs: BTreeMap<String, Value>,
    writes: VecDeque<String>,
    scripts: scripts::Scripts,
}

impl Desk {
    fn example(&mut self) -> Result<()> {
        self.open_example(examples::render())
    }

    fn script_demo(&mut self) -> Result<()> {
        self.open_example(examples::scripts())
    }

    fn open_example(&mut self, files: Files) -> Result<()> {
        self.ensure_can_replace()?;
        self.install(Document::from_files(files)?, None);
        self.status = "Built-in example".into();
        Ok(())
    }

    fn open(&mut self, path: &Path) -> Result<()> {
        self.ensure_can_replace()?;
        let (doc, project) = Document::open_with_project(path)?;
        let bundle_root = (project.is_none() && path.is_dir())
            .then(|| path.canonicalize())
            .transpose()?;
        self.install(doc, project);
        self.bundle_root = bundle_root;
        self.check_recovery();
        Ok(())
    }

    fn install(&mut self, doc: Document, project: Option<Project>) {
        self.view.reset_document();
        self.bundle_root = None;
        self.draft = workspace::Draft::default();
        self.script_drafts = script_drafts::Drafts::default();
        self.usages = usages::Browser::default();
        self.live = live::Panel::default();
        self.arrange = arrange::Arrange::default();
        self.toolbox = toolbox::Toolbox::default();
        self.workspace = None;
        self.path = None;
        self.scenario = (!doc.scenarios.is_empty()).then_some(0);
        self.language = doc.manifest["languages"][0]
            .as_str()
            .unwrap_or("en-US")
            .to_owned();
        self.status = if project.is_some() {
            "Editable project"
        } else {
            "Bundle opened"
        }
        .into();
        self.scripts = scripts::Scripts::install(&doc);
        self.project = project;
        self.doc = doc;
        self.screen = 0;
        self.error = None;
        self.edit = None;
        self.details = None;
        self.tag_panel = tag_panel::Panel::default();
        self.tags.clear();
        self.writes.clear();
        self.apply_scenario();
        self.switch_screen(0);
    }

    fn apply_scenario(&mut self) {
        // Validate every placement before applying any device values or
        // roles. A stale input must not produce a partly applied scenario.
        if !self
            .scripts
            .set_instances(&self.doc, self.screen, self.scenario)
        {
            self.stop_scripts();
            self.scenario = None;
            self.status = "Scenario skipped · See Problems".into();
        }
        self.scripts
            .scenario(self.scenario.and_then(|i| self.doc.scenarios.get(i)));
        self.load_device(true);
        self.mount_scripts(1);
        self.invalidate();
    }

    fn set_tag(&mut self, name: String, value: Value) {
        self.set_tag_from(name, value, "You");
    }

    fn set_tag_from(&mut self, name: String, value: Value, source: &str) {
        if !self.tags.contains_key(&name) {
            return;
        }
        // An explicitly supplied zero or false must survive saving even if
        // it matches the configured start value.
        self.inputs.insert(name.clone(), value.clone());
        if self.tags.get(&name) != Some(&value) {
            self.tag_changed(&name);
            self.record_tag(name, value, source);
        }
    }

    fn record_tag(&mut self, name: String, value: Value, source: &str) {
        if let Some(old) = self.tags.get(&name)
            && old != &value
        {
            tag_panel::log(&mut self.writes, &name, old, &value, source);
            self.tags.insert(name, value);
            self.invalidate();
        }
    }

    fn switch_screen(&mut self, index: usize) {
        self.arrange.clear_selection();
        self.toolbox.cancel();
        self.view.options.visibility.clear();
        self.view.reference = None;
        self.view.navigation = Default::default();
        self.scene = Scene::default();
        self.screen = index;
        self.load_device(false);
        self.mount_scripts(1);
        self.query.clear();
        self.selected = None;
        self.inspected = None;
        self.show_tags = self.doc.screens.is_empty();
        self.zoom = None;
        self.phases = FlashPhases::default();
        self.flash = None;
        self.invalidate();
    }

    fn select_address(&mut self, address: Address) {
        self.arrange.clear_selection();
        let root = &self.doc.screens[self.screen];
        let host = address.route.first().map_or(&address.id, |s| &s.item_id);
        self.selected = nodes(root).iter().position(|node| node["id"] == *host);
        self.inspected = (!address.route.is_empty()
            || self.selected.is_none() && root["root"]["id"] != address.id)
            .then_some(address);
    }

    fn refresh_scene(&mut self) -> Result<()> {
        self.refresh_scene_for(self.using_preview())
    }

    fn refresh_scene_for(&mut self, preview: bool) -> Result<()> {
        if self.view.previewing != preview {
            self.view.previewing = preview;
            self.invalidate();
        }
        if !self.scene_dirty {
            return Ok(());
        }
        let started = Instant::now();
        self.scene_dirty = false;
        self.scene_revision += 1;
        let previous = std::mem::take(&mut self.scene);
        if let Some(screen) = self
            .scripts
            .preview
            .as_ref()
            .or_else(|| self.doc.screens.get(self.screen))
        {
            self.scene = self.simulation().scene_at(
                screen,
                &self.scripts.overlays,
                preview.then_some(&self.view.options),
                self.flash_phases(),
            )?;
            self.scene.retain_line_ends(&previous);
            // A nested screen or faceplate can be the only flashing
            // object. Schedule by the active scene, not the root YAML.
            if self.scene.next_flash(Duration::ZERO).is_some() {
                self.flash.get_or_insert_with(Instant::now);
            } else {
                self.flash = None;
                self.phases = FlashPhases::default();
            }
            self.view.last_update = started.elapsed();
        }
        if self
            .inspected
            .as_ref()
            .is_some_and(|a| self.scene.find(a).is_none())
        {
            self.inspected = None;
            self.selected = None;
        }
        Ok(())
    }

    fn invalidate(&mut self) {
        self.scene_dirty = true;
        self.texture = None;
        self.failed_frame = false;
    }

    fn report(&mut self, result: Result<()>) {
        if let Err(e) = result {
            self.error = Some(format!("{e:#}"));
        }
    }

    fn flash_phases(&self) -> FlashPhases {
        self.phases
    }

    fn simulation(&self) -> Simulation<'_> {
        Simulation {
            document: &self.doc,
            tags: &self.tags,
            language: &self.language,
            alternate: self.phases.fast(),
            wireframe: self.wireframe,
        }
    }

    fn header(&mut self, ui: &mut egui::Ui) {
        ui.horizontal_centered(|ui| {
            let (icon, _) = ui.allocate_exact_size(vec2(29., 29.), egui::Sense::hover());
            ui.painter()
                .rect_filled(icon, 6., Color::from_rgb(44, 191, 167));
            for (i, h) in [9., 18., 13.].into_iter().enumerate() {
                ui.painter().rect_filled(
                    egui::Rect::from_min_size(
                        icon.min + vec2(6. + i as f32 * 6., (29. - h) * 0.5),
                        vec2(4., h),
                    ),
                    1.,
                    Color::WHITE,
                );
            }
            ui.label(Text::new("Deifinu").size(21.).strong().color(Color::WHITE));
            ui.add_space(15.);
            self.file_actions(ui);
            self.view_menu(ui);
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                ui.label(
                    Text::new("OFFLINE")
                        .size(11.)
                        .strong()
                        .color(Color::from_rgb(109, 223, 201)),
                );
                ui.add_space(8.);
                ui.add(
                    egui::Label::new(
                        Text::new(text(&self.doc.manifest["name"])).color(Color::WHITE),
                    )
                    .truncate(),
                );
            });
        });
    }

    fn toolbar(&mut self, ui: &mut egui::Ui) {
        ui.horizontal_centered(|ui| {
            ui.label("Scenario");
            let previous = self.scenario;
            let name = self
                .scenario
                .map(|i| text(&self.doc.scenarios[i]["name"]))
                .unwrap_or("Start values");
            egui::ComboBox::from_id_salt("scenario")
                .selected_text(name)
                .show_ui(ui, |ui| {
                    ui.selectable_value(&mut self.scenario, None, "Start values");
                    for (i, scenario) in self.doc.scenarios.iter().enumerate() {
                        ui.selectable_value(&mut self.scenario, Some(i), text(&scenario["name"]));
                    }
                });
            if ui
                .button("Reset")
                .on_hover_text("Restore start values")
                .clicked()
            {
                self.scenario = None;
                self.apply_scenario();
            } else if self.scenario != previous {
                self.apply_scenario();
            }
            if ui.button("Save scenario").clicked() {
                self.choose(actions::Purpose::Scenario);
            }
            ui.separator();
            let language = self.language.clone();
            egui::ComboBox::from_id_salt("language")
                .width(80.)
                .selected_text(&self.language)
                .show_ui(ui, |ui| {
                    for lang in array(&self.doc.manifest["languages"])
                        .iter()
                        .filter_map(Value::as_str)
                    {
                        ui.selectable_value(&mut self.language, lang.to_owned(), lang);
                    }
                });
            if language != self.language {
                self.tag_changed("@CurrentLanguage");
                self.invalidate();
            }
            if ui.checkbox(&mut self.wireframe, "Wireframe").changed() {
                self.invalidate();
            }
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                if ui.button("Export PNG").clicked() {
                    self.choose(actions::Purpose::Png);
                }
                if ui
                    .button("+")
                    .on_hover_text("Zoom in · Ctrl+scroll")
                    .clicked()
                {
                    self.zoom = Some(
                        (self.zoom.or(self.view.navigation.scale).unwrap_or(1.) * 1.25).min(8.),
                    );
                }
                if ui.button("−").clicked() {
                    self.zoom = Some(
                        (self.zoom.or(self.view.navigation.scale).unwrap_or(1.) / 1.25).max(0.01),
                    );
                }
                ui.selectable_value(&mut self.zoom, Some(1.), "100%");
                ui.selectable_value(&mut self.zoom, None, "Fit")
                    .on_hover_text("Space+drag to pan in Edit or Inspect");
            });
        });
    }

    fn upload_preview(
        ctx: &egui::Context,
        width: u32,
        height: u32,
        rgba: &[u8],
    ) -> Result<egui::TextureHandle> {
        let limit = ctx.input(|i| i.max_texture_side);
        anyhow::ensure!(
            width as usize <= limit && height as usize <= limit,
            "This screen exceeds the GPU texture limit of {limit} pixels. Use the CLI to render it to PNG."
        );
        let image =
            egui::ColorImage::from_rgba_premultiplied([width as usize, height as usize], rgba);
        Ok(ctx.load_texture("preview", image, Default::default()))
    }

    fn canvas(&mut self, ui: &mut egui::Ui) -> Result<()> {
        self.prepare_backdrops(ui.ctx())?;
        self.refresh_scene()?;
        self.update_button_press();
        self.update_clock(ui.ctx());
        let Some(screen) = self
            .scripts
            .preview
            .as_ref()
            .or_else(|| self.doc.screens.get(self.screen))
        else {
            ui.vertical_centered(|ui| {
                ui.add_space(ui.available_height() * 0.32);
                ui.heading("No screens in this project");
                if self.editing() && primary(ui, "Create screen") {
                    self.new_screen();
                } else if self.project.is_none() {
                    ui.label("Choose a scenario to inspect the available tags.");
                }
            });
            return Ok(());
        };
        ui.horizontal(|ui| {
            ui.label(Text::new(text(&screen["name"])).size(18.).strong());
            ui.label(
                Text::new(format!(
                    "{} × {} px",
                    number(&screen["width"]).unwrap_or_default(),
                    number(&screen["height"]).unwrap_or_default()
                ))
                .color(muted(ui)),
            );
            if let Some(zoom) = self.zoom {
                ui.label(format!("{:.0}%", 100. * zoom));
            }
        });
        let inspect = self.inspection_mode();
        if inspect
            && self
                .view
                .reference
                .as_mut()
                .is_some_and(|image| image.controls(ui))
        {
            self.view.reference = None;
        }
        if self.failed_frame {
            return Ok(());
        }
        if self.texture.is_none() {
            self.failed_frame = true;
            let frame = self
                .simulation()
                .render_scene_at(&self.scene, self.scripts.clock())?;
            self.texture = Some(Self::upload_preview(
                ui.ctx(),
                frame.width(),
                frame.height(),
                frame.data(),
            )?);
            self.failed_frame = false;
        }
        let texture = self
            .texture
            .as_ref()
            .context("Screen preview unavailable")?;
        let viewport = ui.available_size();
        let extent = self.scripts.stack_size(texture.resolution_vec2());
        let header = self.scripts.popup_header();
        let mut close = false;
        let mut activate = None;
        let mut scale = self.zoom.unwrap_or_else(|| {
            let ratio = (viewport - vec2(26., 26. + header)) / extent;
            ratio.x.min(ratio.y).clamp(0.01, 2.)
        });
        let editing = self.editing();
        let navigate = (editing || inspect)
            && !self.workspace_modal()
            && self.edit.is_none()
            && self.path.is_none()
            && self.error.is_none()
            && !self.view.information_open();
        let salt = ("canvas", self.screen, self.scripts.canvas_owner());
        let (scroll, panning) =
            self.view
                .navigation
                .prepare(ui, &salt, navigate, &mut scale, &mut self.zoom, extent);
        let size = texture.resolution_vec2() * scale;
        let mut interaction = None;
        let selected = self
            .inspected
            .as_ref()
            .and_then(|a| self.scene.find(a))
            .or_else(|| {
                let item = self.selected.and_then(|i| nodes(screen).get(i).copied())?;
                self.scene.find(&Address {
                    route: vec![],
                    id: text(&item["id"]).to_owned(),
                })
            });
        let sense = self.canvas_sense();
        scroll.show(ui, |ui| {
            let (area, _) = ui.allocate_exact_size(
                viewport.max(extent * scale + vec2(12., 12. + header)),
                egui::Sense::hover(),
            );
            let (frame, dismiss, mut layer) = self.scripts.draw_popups(ui, area, size, scale);
            close = dismiss;
            ui.painter().rect_filled(
                frame.translate(vec2(0., 3.)).expand(3.),
                3.,
                Color::from_black_alpha(16),
            );
            let tint = self
                .view
                .reference
                .as_ref()
                .filter(|_| inspect)
                .map_or(Color::WHITE, |image| image.backdrop(ui, frame, scale));
            let response = ui.put(
                frame,
                egui::Image::new(texture)
                    .tint(tint)
                    .fit_to_exact_size(size)
                    .sense(sense),
            );
            self.scripts
                .overlay_popups(ui, area, frame, scale, &mut layer);
            if panning {
                return;
            }
            if layer.covered {
                activate = layer.activate;
                // Release an existing drag, but never start a second
                // gesture on a control behind an inactive surface.
                if self.scripts.has_capture() {
                    interaction = Some((response, frame, None));
                }
                return;
            }
            let bounds = |[x, y, w, h]: [f64; 4]| {
                egui::Rect::from_min_size(
                    frame.min + vec2(x as f32, y as f32) * scale,
                    vec2(w as f32, h as f32) * scale,
                )
            };
            let hovered = response.hover_pos().and_then(|pos| {
                let p = (pos - frame.min) / scale;
                if editing {
                    self.scene.edit_hit(p.x as f64, p.y as f64)
                } else {
                    self.scene.hit(p.x as f64, p.y as f64)
                }
            });
            if let Some(hit) = hovered {
                ui.painter().rect_stroke(
                    bounds(hit.bounds),
                    0.,
                    (1., ACCENT),
                    egui::StrokeKind::Outside,
                );
                response.clone().on_hover_text(&hit.name);
            }
            if let Some(hit) = selected
                && (!editing || self.inspected.is_some())
            {
                ui.painter().rect_stroke(
                    bounds(hit.bounds).expand(2.),
                    1.,
                    (2., Color::from_rgb(0, 132, 221)),
                    egui::StrokeKind::Outside,
                );
            }
            interaction = Some((response, frame, hovered.map(|hit| hit.address.clone())));
        });
        if close {
            self.close_popup();
            return Ok(());
        }
        if let Some(path) = activate {
            self.activate_surface(&path);
            ui.ctx().request_repaint();
            return Ok(());
        }
        if let Some((response, frame, target)) = interaction {
            if self.editing() {
                self.paint_grid(ui, frame, scale);
            }
            if self.editing() && self.place_on_canvas(ui, &response, frame, scale) {
                return Ok(());
            }
            if response.clicked() {
                if self.editing() {
                    self.arrange_click(target.clone(), ui.input(|i| i.modifiers.shift));
                } else if let Some(a) = &target {
                    self.select_address(a.clone());
                } else {
                    self.selected = None;
                    self.inspected = None;
                }
            }
            if self.editing() && self.inspected.is_none() {
                self.canvas_gestures(ui, &response, frame, scale);
            }
            self.canvas_events(&response, frame, scale, target);
            if self.update_button_press() {
                ui.ctx().request_repaint();
            }
        }
        Ok(())
    }
}

impl eframe::App for Desk {
    fn ui(&mut self, ui: &mut egui::Ui, _: &mut eframe::Frame) {
        self.draw(ui);
    }
}

impl Desk {
    fn draw(&mut self, ui: &mut egui::Ui) {
        let ctx = ui.ctx().clone();
        self.follow_system_theme(&ctx);
        self.run_scripts(&ctx);
        self.sync_identity();
        self.workspace_input(&ctx);
        self.poll_link(&ctx);
        if let Some(timer) = self.flash
            && !(self.inspection_mode() && self.view.paused)
        {
            let phases = FlashPhases::at(timer.elapsed());
            if self.scene.flash_changed(self.phases, phases) {
                self.invalidate();
            }
            self.phases = phases;
        }
        if self.edit.is_none()
            && !self.workspace_modal()
            && let Some(path) =
                ctx.input(|i| i.raw.dropped_files.first().map(|f| f.path().to_path_buf()))
        {
            let result = self.open(&path);
            self.report(result);
        }
        let panel = ctx.global_style().visuals.panel_fill;
        let dark = self.view.dark;
        let bar = |color| {
            egui::Frame::new()
                .fill(color)
                .inner_margin(egui::Margin::symmetric(16, 0))
        };
        egui::Panel::top("title")
            .exact_size(54.)
            .frame(bar(NAVY))
            .show(ui, |ui| self.header(ui));
        egui::Panel::top("toolbar")
            .exact_size(48.)
            .frame(bar(panel))
            .show(ui, |ui| self.toolbar(ui));
        egui::Panel::bottom("status")
            .exact_size(32.)
            .frame(bar(if dark { NAVY } else { PAPER }))
            .show(ui, |ui| {
                ui.horizontal_centered(|ui| {
                    ui.colored_label(accent(ui), &self.status);
                    ui.separator();
                    ui.label(format!(
                        "{} screens    /    {} tags",
                        self.doc.screens.len(),
                        self.tags.len()
                    ));
                    let count = self.doc.warnings.len() + self.scene.problems.len();
                    if ui
                        .button(format!(
                            "{} {}",
                            count,
                            if count == 1 { "issue" } else { "issues" }
                        ))
                        .clicked()
                    {
                        self.open_issues();
                    }
                    if ui
                        .button(format!("Write log ({})", self.writes.len()))
                        .clicked()
                    {
                        self.tag_panel.log_open = true;
                    }
                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                        ui.small(if self.editing() {
                            "Edit"
                        } else if self.scripts.running() {
                            "Run"
                        } else if self.scripts.operating() {
                            "Operate"
                        } else {
                            "Inspect"
                        });
                    });
                });
            });
        if self.project.is_some() {
            egui::Panel::top("project toolbar")
                .frame(bar(if dark {
                    Color::from_rgb(20, 65, 68)
                } else {
                    PALE
                }))
                .show(ui, |ui| {
                    ui.horizontal_wrapped(|ui| self.project_toolbar(ui))
                });
        }
        egui::Panel::top("script toolbar")
            .frame(bar(panel))
            .show(ui, |ui| {
                ui.horizontal_wrapped(|ui| {
                    if self.editing() {
                        self.arrange_toolbar(ui);
                        return;
                    }
                    self.script_controls(ui);
                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                        if ui.button("Script example").clicked() {
                            let result = self.script_demo();
                            self.report(result);
                        }
                    });
                });
            });
        self.script_panel(ui);
        if let Err(e) = self.refresh_scene() {
            self.report(Err(e));
        }
        let side = egui::Frame::new().fill(panel).inner_margin(12);
        if !self.view.compact && !self.view.hide_navigator {
            egui::Panel::left("navigator")
                .default_size(223.)
                .size_range(175.0..=350.)
                .frame(side)
                .show(ui, |ui| self.navigator(ui));
        }
        if !self.view.compact && !self.view.hide_inspector {
            egui::Panel::right("details")
                .default_size(268.)
                .size_range(215.0..=470.)
                .frame(side)
                .show(ui, |ui| self.inspector(ui));
        }
        egui::CentralPanel::default()
            .frame(
                egui::Frame::new()
                    .fill(if dark {
                        Color::from_rgb(16, 28, 40)
                    } else {
                        Color::from_rgb(232, 239, 244)
                    })
                    .inner_margin(18),
            )
            .show(ui, |ui| {
                let result = self.canvas(ui);
                self.report(result);
            });
        self.view_info(&ctx);
        self.write_log(&ctx);
        self.script_dialogs(&ctx);
        self.dialogs(&ctx);
        self.registry_dialog(&ctx);
        self.usage_dialog(&ctx);
        self.live_dialog(&ctx);
        if let Some(timer) = self.flash
            && !(self.inspection_mode() && self.view.paused)
            && let Some(delay) = self.scene.next_flash(timer.elapsed())
        {
            ctx.request_repaint_after(delay);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_export_and_canvas_agree_on_direct_and_converted_flash_rates() {
        let mut desk = Desk::default();
        desk.example().unwrap();
        let index = desk
            .doc
            .screens
            .iter()
            .position(|s| s["name"] == "Dynamics")
            .unwrap();
        desk.switch_screen(index);
        desk.set_tag("DemoRange".into(), Value::from(7));
        desk.refresh_scene().unwrap();
        assert!(desk.flash.is_some());
        for (elapsed, lamp, range) in [
            (500, "0xFFEAB443", "0xFFB6354A"),
            (1000, "0xFF17324A", "0xFFEAB443"),
        ] {
            desk.phases = FlashPhases::at(Duration::from_millis(elapsed));
            desk.invalidate();
            desk.refresh_scene().unwrap();
            let export = desk.displayed_scene(&desk.doc.screens[index]).unwrap();
            for scene in [&desk.scene, &export] {
                assert_eq!(scene.hit(40., 170.).unwrap().properties["BackColor"], lamp);
                assert_eq!(
                    scene.hit(290., 170.).unwrap().properties["BackColor"],
                    range
                );
            }
        }
    }

    #[test]
    fn scenario_exports_only_explicit_inputs_and_bounds_the_write_log() {
        let mut desk = Desk::default();
        desk.example().unwrap();
        desk.scenario = Some(1);
        desk.apply_scenario();
        assert_eq!(desk.inputs["DemoBit"], false);
        assert!(desk.tags.contains_key("DemoSpeed") && !desk.inputs.contains_key("DemoSpeed"));
        desk.scenario = None;
        desk.apply_scenario();
        assert!(desk.inputs.is_empty());
        for v in (0..=2001).rev() {
            desk.set_tag("DemoSpeed".into(), Value::from(v));
        }
        assert_eq!(desk.writes.len(), 2_000);
        assert!(desk.writes[0].ends_with("1 -> 0"));
        let root = tempfile::tempdir().unwrap();
        let file = root.path().join("Zero.json");
        desk.doc.save_scenario(&file, "Zero", &desk.inputs).unwrap();
        let saved: Value = serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap();
        assert_eq!(saved["values"], serde_json::json!({"DemoSpeed":0}));
    }

    #[test]
    fn native_workbench_displays_demo_and_resets_stale_selection() {
        let ctx = egui::Context::default();
        theme(&ctx);
        let mut desk = Desk::default();
        desk.example().unwrap();
        for screen in 0..desk.doc.screens.len() {
            desk.selected = Some(0);
            desk.switch_screen(screen);
            assert!(desk.texture.is_none() && desk.selected.is_none());
            let input = egui::RawInput {
                screen_rect: Some(egui::Rect::from_min_size(
                    egui::Pos2::ZERO,
                    vec2(1280., 810.),
                )),
                ..Default::default()
            };
            let mut output = ctx.run_ui(input, |ui| desk.draw(ui));
            output.textures_delta.clear();
            assert!(desk.texture.is_some(), "{:?}", desk.error);
            assert!(!output.shapes.is_empty());
        }
    }
}
