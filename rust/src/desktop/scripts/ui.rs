use super::*;

/// Preserve the down event through capture. A touch can disappear from
/// egui's active touch list in the same frame as the pointer release.
pub(super) struct Press {
    pub(super) id: Address,
    start: (f64, f64),
    modifiers: u8,
    trigger: i32,
    context: bool,
}

impl Press {
    fn args(&self, (x, y): (f64, f64), modifiers: u8) -> Vec<Value> {
        vec![
            json!(x.round()),
            json!(y.round()),
            json!(modifiers),
            json!(self.trigger),
        ]
    }

    fn direction(&self, (x, y): (f64, f64)) -> Option<i32> {
        let dx = x.round() - self.start.0.round();
        let dy = y.round() - self.start.1.round();
        if dx.abs().max(dy.abs()) < 8. {
            None
        } else if dx.abs() >= dy.abs() {
            Some(if dx < 0. { 1 } else { 2 })
        } else {
            Some(if dy < 0. { 3 } else { 4 })
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Panel {
    Trace,
    Problems,
}

impl Desk {
    pub(crate) fn script_controls(&mut self, ui: &mut egui::Ui) {
        let s = &mut self.scripts;
        if s.operating() {
            if ui
                .button("Inspect")
                .on_hover_text("Stop scripts and clear simulated item changes")
                .clicked()
            {
                self.stop_scripts();
                return;
            }
        } else if ui
            .add_enabled(!self.doc.screens.is_empty(), egui::Button::new("Operate"))
            .on_hover_text("Use local controls with project scripts off")
            .clicked()
        {
            s.operator.manual = true;
            self.status = "Operate · Scripts off".into();
            ui.ctx().request_repaint();
        }
        if !s.running()
            && ui
                .add_enabled(
                    !s.catalog.bindings.is_empty() && self.edit.is_none(),
                    egui::Button::new("Run…"),
                )
                .on_hover_text("Review the project scripts before running")
                .clicked()
        {
            s.review = true;
        }
        if ui.button("Scripts").clicked() {
            s.review = true;
        }
        ui.separator();
        if ui
            .selectable_label(
                s.panel == Some(Panel::Trace),
                format!("Trace  {}", s.trace.len()),
            )
            .clicked()
        {
            s.panel = (s.panel != Some(Panel::Trace)).then_some(Panel::Trace);
        }
        let count = s.problems.len();
        if ui
            .selectable_label(
                s.panel == Some(Panel::Problems),
                Text::new(format!("Problems  {count}")).color(if count > 0 {
                    ui.visuals().error_fg_color
                } else {
                    ui.visuals().text_color()
                }),
            )
            .clicked()
        {
            s.panel = (s.panel != Some(Panel::Problems)).then_some(Panel::Problems);
        }
        if ui
            .button(if s.user.is_empty() {
                "Simulated user"
            } else {
                &s.user
            })
            .clicked()
        {
            s.login = Some((s.user.clone(), s.roles.join(", ")));
        }
        if s.nonmodal && !s.parents.is_empty() {
            let selected = s.surface_selector(ui);
            let close = s.popup.as_ref().is_some_and(|(_, p)| !p.hide_close)
                && ui
                    .add_enabled(s.navigation.is_empty(), egui::Button::new("Close popup"))
                    .clicked();
            if close {
                self.close_popup();
            } else if let Some(path) = selected {
                self.activate_surface(&path);
            }
        } else if let Some((_, popup)) = &s.popup {
            let ready = s.navigation.is_empty();
            let title = if popup.title.is_empty() {
                &popup.name
            } else {
                &popup.title
            };
            let mut selected = None;
            if s.siblings().next().is_some() {
                let idle = ready
                    && s.active.as_ref().is_some_and(|session| {
                        session.pending.is_none()
                            && session.leaving.is_none()
                            && session.queue.is_empty()
                    });
                ui.add_enabled_ui(idle, |ui| {
                    egui::ComboBox::from_id_salt("popup sibling")
                        .selected_text(format!("Popup · {title}"))
                        .show_ui(ui, |ui| {
                            ui.selectable_label(true, popup.path()).on_hover_text(title);
                            for (_, sibling) in s.siblings() {
                                if ui
                                    .selectable_label(false, sibling.path())
                                    .on_hover_text(&sibling.title)
                                    .clicked()
                                {
                                    selected = Some(sibling.path());
                                }
                            }
                        });
                });
            } else {
                ui.label(format!("Popup · {title}"));
            }
            if !popup.hide_close
                && ui
                    .add_enabled(ready, egui::Button::new("Close popup"))
                    .clicked()
            {
                self.close_popup();
            } else if let Some(path) = selected {
                self.select_popup(&path);
            }
        }
    }

    pub(crate) fn script_panel(&mut self, ui: &mut egui::Ui) {
        let Some(panel) = self.scripts.panel else {
            return;
        };
        let (heading, log, filter) = if panel == Panel::Trace {
            (
                "Script trace",
                &mut self.scripts.trace,
                &mut self.scripts.trace_filter,
            )
        } else {
            (
                "Script problems",
                &mut self.scripts.problems,
                &mut self.scripts.problems_filter,
            )
        };
        egui::Panel::bottom("script logs")
            .resizable(true)
            .default_size(140.)
            .show(ui, |ui| {
                ui.horizontal(|ui| {
                    ui.strong(heading);
                    filter.controls(ui, heading);
                    if ui.button("Clear").clicked() {
                        log.clear();
                    }
                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                        if ui.button("Close").clicked() {
                            self.scripts.panel = None;
                        }
                    });
                });
                if let Some(module) = filter.rows(ui, log, &self.scripts.catalog) {
                    self.scripts.review_source = Some(module);
                    self.scripts.inventory.active = false;
                    self.scripts.review = true;
                }
            });
    }

    pub(crate) fn script_dialogs(&mut self, ctx: &egui::Context) {
        self.local_input_dialog(ctx);
        self.field_dialog(ctx);
        if self.scripts.review {
            self.review_scripts(ctx);
        }
        if let Some((mut name, mut roles)) = self.scripts.login.take() {
            let mut save = false;
            let mut cancel = false;
            let response = egui::Modal::new(egui::Id::unique("simulated user")).show(ctx, |ui| {
                ui.set_width(390.);
                ui.heading("Simulated user");
                ui.label("Use a fictional name and comma-separated roles for this simulation.");
                ui.label("Name");
                ui.add(egui::TextEdit::singleline(&mut name).char_limit(128));
                ui.label("Roles");
                ui.add(egui::TextEdit::singleline(&mut roles).char_limit(1024));
                ui.horizontal(|ui| {
                    save = primary(ui, "Apply");
                    if ui.button("Log off").clicked() {
                        name.clear();
                        save = true;
                    }
                    cancel = ui.button("Cancel").clicked();
                });
            });
            if save {
                self.scripts.explicit_user = true;
                self.scripts.user = name.trim().to_owned();
                self.scripts.roles = roles
                    .split(',')
                    .map(str::trim)
                    .filter(|r| !r.is_empty() && !self.scripts.user.is_empty())
                    .map(str::to_owned)
                    .collect();
                self.tag_changed("@UserName");
            } else if !cancel && !response.should_close() {
                self.scripts.login = Some((name, roles));
            }
        }
    }

    fn review_scripts(&mut self, ctx: &egui::Context) {
        let s = &mut self.scripts;
        let catalog = &s.catalog;
        let mut allow = false;
        let mut close = false;
        let running = s.running();
        let inspect = !s.operating() && self.edit.is_none();
        let mut target = None;
        let response = egui::Modal::new(egui::Id::unique("script review")).show(ctx, |ui| {
            let size = ctx.content_rect().size();
            ui.set_width((size.x - 90.).clamp(320., 820.));
            ui.heading(if running {
                "Project scripts"
            } else {
                "Review project scripts"
            });
            ui.label("Check code and bindings before allowing simulated writes and navigation.");
            ui.label("Approval lasts for this Run only.");
            let counts = format!(
                "{} modules  ·  {} bindings",
                catalog.modules.len(),
                catalog.bindings.len()
            );
            ui.small(format!("{counts}  ·  SHA-256 {}", catalog.digest));
            ui.separator();
            ui.horizontal_wrapped(|ui| {
                if ui
                    .selectable_label(!s.inventory.active && s.review_source.is_none(), "Bindings")
                    .clicked()
                {
                    s.review_source = None;
                    s.inventory.active = false;
                }
                if ui.selectable_label(s.inventory.active, "API inventory").clicked() {
                    s.inventory.active = true;
                    s.review_source = None;
                }
                egui::ComboBox::from_id_salt("review sources")
                    .width(ui.available_width().clamp(170., 420.))
                    .selected_text(
                        s.review_source
                            .as_deref()
                            .unwrap_or("Choose module source…"),
                    )
                    .show_ui(ui, |ui| {
                        for path in catalog.modules.keys() {
                            if ui.selectable_value(&mut s.review_source, Some(path.clone()), path).clicked() {
                                s.inventory.active = false;
                            }
                        }
                    });
            });
            let controls = if running { 300. } else if s.nonmodal { 390. } else { 350. };
            let height = (size.y - controls).clamp(90., 480.);
            if s.inventory.active {
                target = s.inventory.show(ui, height, catalog, &self.doc.screens, self.project.as_ref().map(Project::root).or(self.bundle_root.as_deref()), inspect);
            } else if let Some(source) = s
                .review_source
                .as_ref()
                .and_then(|path| catalog.modules.get(path))
            {
                source_review(
                    ui,
                    source,
                    height,
                    ui.scope_id().with((&catalog.digest, &s.review_source)),
                );
            } else {
                egui::ScrollArea::vertical()
                    .id_salt("bindings")
                    .auto_shrink(false)
                    .max_height(height)
                    .show(ui, |ui| {
                        for message in &catalog.problems {
                            ui.colored_label(ui.visuals().error_fg_color, message);
                        }
                        if catalog.bindings.is_empty() {
                            ui.label("There are no runnable bindings in this project.");
                        }
                        for (i, binding) in catalog.bindings.iter().enumerate() {
                            ui.push_id(i, |ui| {
                                let screen = &self.doc.screens[binding.screen];
                                let screen_name = text(&screen["name"]);
                                if binding_review(ui, screen_name, binding) {
                                    s.review_source = Some(binding.module.clone());
                                }
                            });
                        }
                    });
            }
            ui.separator();
            if !running {
                ui.checkbox(&mut s.nonmodal, "Allow switching between open popups and the main screen");
                if s.nonmodal {
                    ui.checkbox(&mut s.schedule.enabled, "Run timers and triggers on inactive screens");
                } else {
                    s.schedule.enabled = false;
                }
                if s.schedule.enabled {
                    ui.small("One call at a time. Background scripts may write simulated tags and their own controls. Navigation, focus, language and login require the active screen.");
                } else {
                    ui.small("Click an exposed area to activate it. Inactive scripts and timers pause until activation.");
                }
            }
            ui.horizontal(|ui| {
                close = ui
                    .button(if running { "Close" } else { "Keep Inspect" })
                    .clicked();
                if !running && !catalog.bindings.is_empty() {
                    allow = primary(ui, "Allow scripts");
                }
            });
        });
        if let Some(binding) = target
            .and_then(|i| catalog.bindings.get(i))
            .filter(|_| inspect)
        {
            let screen = binding.screen;
            let address = binding.address(&vec![]);
            self.scripts.review = false;
            self.scripts.nonmodal = false;
            self.scripts.schedule = Default::default();
            if screen != self.screen {
                self.switch_screen(screen);
            }
            self.select_address(address);
        } else if allow {
            if let Err(e) = self.allow_scripts() {
                self.script_failure(e);
            }
        } else if close || response.should_close() {
            self.scripts.review = false;
            if !running {
                self.scripts.nonmodal = false;
                self.scripts.schedule = Default::default();
            }
        }
    }

    #[cfg(test)]
    pub(super) fn input_finished(&mut self, id: String, name: String, value: Value) {
        self.input_at(&Address { route: vec![], id }, name, value);
    }

    fn change_focus(&mut self, next: Option<Address>) {
        if self.scripts.focused == next {
            return;
        }
        if let Some((id, _, args)) = self.scripts.key_press.take() {
            self.fire_at(&id, "Up", args);
        }
        if let Some(id) = self.scripts.focused.take() {
            self.fire_at(&id, "Deactivated", vec![]);
        }
        if let Some(id) = &next {
            self.fire_at(id, "Activated", vec![]);
        }
        self.scripts.focused = next;
    }

    pub(crate) fn update_button_press(&mut self) -> bool {
        let pressed = if self.scripts.operating() && !self.editing() && !self.wireframe {
            self.scripts
                .pressed
                .as_ref()
                .map(|p| &p.id)
                .or_else(|| self.scripts.key_press.as_ref().map(|(id, _, _)| id))
        } else {
            None
        };
        let changed = self.scene.set_pressed_button(pressed);
        if changed {
            // Keep the materialized scene and script targets unchanged.
            self.texture = None;
            self.failed_frame = false;
        }
        changed
    }

    pub(crate) fn canvas_events(
        &mut self,
        response: &egui::Response,
        frame: egui::Rect,
        scale: f32,
        hovered: Option<Address>,
    ) {
        if self.editing()
            || !self.scripts.navigation.is_empty()
            || self.scripts.review
            || self.scripts.login.is_some()
            || self.scripts.operator.field.is_some()
            || self.workspace_modal()
            || self.error.is_some()
            || self.path.is_some()
            || self.scripts.local_draft.is_some()
            || response.ctx.memory(|m| m.top_modal_layer().is_some())
        {
            self.end_drag();
            if let Some(press) = self.scripts.pressed.take() {
                self.fire_at(&press.id, "Up", press.args(press.start, press.modifiers));
            }
            if let Some((id, _, args)) = self.scripts.key_press.take() {
                self.fire_at(&id, "Up", args);
            }
            return;
        }
        if response.clicked()
            && let Some(id) = &hovered
        {
            self.open_field(id);
        }
        if !self.scripts.operating() {
            return;
        }
        if std::mem::take(&mut self.scripts.request_focus) {
            response.request_focus();
        }
        let (down, up, pos, modified, touch, focused, cancelled) = response.ctx.input(|i| {
            let has_touch = |phase| {
                i.events
                    .iter()
                    .any(|e| matches!(e, egui::Event::Touch {phase: p, ..} if *p == phase))
            };
            (
                i.pointer.primary_pressed(),
                i.pointer.primary_released(),
                i.pointer.interact_pos(),
                modifiers(i.modifiers),
                i.any_touches() || has_touch(egui::TouchPhase::Start),
                i.focused,
                has_touch(egui::TouchPhase::Cancel),
            )
        });
        let local = |desk: &Desk, id: &Address, pos: egui::Pos2| {
            let p = (pos - frame.min) / scale;
            desk.scene
                .find(id)
                .map(|h| h.local(p.x as f64, p.y as f64))
                .unwrap_or_default()
        };
        if down
            && focused
            && let (Some(id), Some(pos)) = (hovered.as_ref(), pos)
        {
            let press = Press {
                id: id.clone(),
                start: local(self, id, pos),
                modifiers: modified,
                trigger: if touch { 1 } else { 16 },
                context: false,
            };
            response.request_focus();
            self.change_focus(Some(id.clone()));
            if !self.wireframe {
                let p = (pos - frame.min) / scale;
                self.begin_control(id, p.x.into(), p.y.into());
            }
            self.fire_at(id, "Down", press.args(press.start, modified));
            self.scripts.pressed = Some(press);
        }
        if response.secondary_clicked()
            && focused
            && let (Some(id), Some(pos)) = (hovered.as_ref(), pos)
        {
            let trigger = if let Some(press) = &mut self.scripts.pressed
                && &press.id == id
                && press.trigger == 1
            {
                press.context = true;
                1
            } else if touch {
                1
            } else {
                18
            };
            let (x, y) = local(self, id, pos);
            self.fire_at(
                id,
                "ContextTapped",
                vec![
                    json!(x.round()),
                    json!(y.round()),
                    json!(modified),
                    json!(trigger),
                ],
            );
        }
        if !self.wireframe
            && !down
            && focused
            && !cancelled
            // A stationary press or repaint must not round a fractional value.
            && response.ctx.input(|i| i.pointer.delta() != egui::Vec2::ZERO)
            && let Some(pos) = pos
        {
            let p = (pos - frame.min) / scale;
            self.drag_control(p.x.into(), p.y.into());
        }
        if up || !focused || cancelled {
            self.end_drag();
            if let Some(press) = self.scripts.pressed.take() {
                let id = &press.id;
                let end = pos
                    .filter(|_| focused)
                    .map_or(press.start, |pos| local(self, id, pos));
                let args = press.args(end, if focused { modified } else { press.modifiers });
                self.fire_at(id, "Up", args.clone());
                if !press.context
                    && !cancelled
                    && focused
                    && hovered.as_ref() == Some(id)
                    && let Some(pos) = pos
                {
                    let p = (pos - frame.min) / scale;
                    self.activate_control(id, Some((p.x.into(), p.y.into())));
                    match self.scene.find(id).map(|h| h.kind.as_str()) {
                        Some("HmiTouchArea") => {
                            if let Some(direction) = press.direction(end) {
                                self.fire_at(id, "GestureDetected", vec![json!(direction)]);
                            }
                        }
                        Some("HmiAlarmIndicator") => self.fire_at(id, "AlarmStateTapped", vec![]),
                        _ => self.fire_at(id, "Tapped", args),
                    }
                }
            }
        }
        if !focused {
            if let Some((id, _, args)) = self.scripts.key_press.take() {
                self.fire_at(&id, "Up", args);
            }
            return;
        }
        if response.lost_focus() {
            self.change_focus(None);
        }
        if !response.has_focus() {
            return;
        }
        let Some(id) = self.scripts.focused.clone() else {
            return;
        };
        let slider = !self.wireframe
            && self
                .scene
                .find(&id)
                .is_some_and(|hit| hit.kind == "HmiSlider" && operator::local_control(hit));
        response.ctx.memory_mut(|m| {
            m.set_focus_lock_filter(
                response.id,
                egui::EventFilter {
                    horizontal_arrows: slider,
                    vertical_arrows: slider,
                    ..Default::default()
                },
            )
        });
        let keys = response.ctx.input(|i| {
            i.events
                .iter()
                .filter_map(|ev| match ev {
                    egui::Event::Key {
                        key,
                        modifiers,
                        pressed,
                        repeat,
                        ..
                    } if *key != egui::Key::Tab => Some((*key, *modifiers, *pressed, *repeat)),
                    _ => None,
                })
                .collect::<Vec<_>>()
        });
        for (key, mods, pressed, repeat) in keys {
            if pressed && !self.wireframe && (!repeat || slider) {
                self.control_key(&id, key);
            }
            // Only step a local slider on repeat. Do not retrigger actions or scripts.
            if repeat {
                continue;
            }
            let mods = modifiers(mods);
            if pressed
                && matches!(key, egui::Key::Space | egui::Key::Enter)
                && self.scripts.key_press.is_none()
                && let Some(hit) = self.scene.find(&id)
            {
                let [x, y, w, h] = hit.bounds;
                let (cx, cy) = hit.local(x + w * 0.5, y + h * 0.5);
                let args = vec![
                    json!(cx.round()),
                    json!(cy.round()),
                    json!(mods),
                    json!(if key == egui::Key::Enter { 256 } else { 257 }),
                ];
                self.scripts.key_press = Some((id.clone(), key, args.clone()));
                self.fire_at(&id, "Down", args);
            }
            if let Some(code) = key_code(key) {
                self.fire_at(
                    &id,
                    if pressed { "KeyDown" } else { "KeyUp" },
                    vec![json!(code), json!(mods)],
                );
            }
            if !pressed
                && self
                    .scripts
                    .key_press
                    .as_ref()
                    .is_some_and(|(_, k, _)| *k == key)
                && let Some((original, _, mut args)) = self.scripts.key_press.take()
            {
                args[2] = json!(mods);
                self.fire_at(&original, "Up", args.clone());
                if original == id {
                    self.activate_control(&id, None);
                    self.open_field(&id);
                    if self
                        .scene
                        .find(&id)
                        .is_some_and(|h| h.kind == "HmiAlarmIndicator")
                    {
                        self.fire_at(&id, "AlarmStateTapped", vec![]);
                    } else {
                        self.fire_at(&id, "Tapped", args);
                    }
                }
            }
        }
    }
}

fn modifiers(m: egui::Modifiers) -> u8 {
    u8::from(m.ctrl) | u8::from(m.shift) << 1 | u8::from(m.alt) << 2
}

fn key_code(key: egui::Key) -> Option<u8> {
    use egui::Key::*;
    Some(match key {
        Backspace => 8,
        Enter => 13,
        Escape => 27,
        Space => 32,
        PageUp => 33,
        PageDown => 34,
        End => 35,
        Home => 36,
        ArrowLeft => 37,
        ArrowUp => 38,
        ArrowRight => 39,
        ArrowDown => 40,
        Insert => 45,
        Delete => 46,
        _ => {
            let name = key.name();
            if name.len() == 1 && name.as_bytes()[0].is_ascii_alphanumeric() {
                name.as_bytes()[0]
            } else {
                111 + name
                    .strip_prefix('F')?
                    .parse::<u8>()
                    .ok()
                    .filter(|n| (1..=24).contains(n))?
            }
        }
    })
}

impl Scripts {
    pub(crate) fn control_events(
        &self,
        ui: &mut egui::Ui,
        address: &Address,
    ) -> Option<(String, Vec<Value>)> {
        let session = self.active.as_ref()?;
        let mut selected = None;
        for (&i, slot) in &session.instances {
            let b = &self.catalog.bindings[slot.index];
            let Trigger::Event(e) = &b.trigger else {
                continue;
            };
            if slot.address != *address
                || b.interface_event()
                || matches!(e.as_str(), "Loaded" | "Unloaded" | "InputFinished")
            {
                continue;
            }
            let key = ui.scope_id().with(("command", address));
            let (mut command, mut custom) =
                ui.data(|d| d.get_temp::<(i32, bool)>(key).unwrap_or_default());
            let args = match e.as_str() {
                "CommandFired" => {
                    ui.horizontal(|ui| {
                        ui.label("Command ID");
                        ui.add(egui::DragValue::new(&mut command));
                    });
                    ui.checkbox(&mut custom, "Custom command");
                    ui.data_mut(|d| d.insert_temp(key, (command, custom)));
                    vec![json!(command), json!(custom)]
                }
                "Down" | "Up" | "Tapped" | "ContextTapped" => vec![
                    json!(0),
                    json!(0),
                    json!(0),
                    json!(if e == "ContextTapped" { 18 } else { 16 }),
                ],
                "KeyDown" | "KeyUp" => vec![json!(13), json!(0)],
                "GestureDetected" => vec![json!(1)],
                "StateChanged" => vec![json!(true)],
                _ => vec![],
            };
            if ui
                .add_enabled(
                    !session.disabled.contains(&i),
                    egui::Button::new(format!("Simulate {e}")),
                )
                .on_hover_text(&b.function)
                .clicked()
            {
                selected = Some((e.clone(), args));
            }
        }
        selected
    }
}

fn binding_review(ui: &mut egui::Ui, screen: &str, b: &Binding) -> bool {
    let trigger = match &b.trigger {
        Trigger::Event(e) => e.clone(),
        Trigger::Automatic(k) => format!("{k} · Automatic"),
        Trigger::Tags(k, t) => format!("{k} · {}", t.join(", ")),
        Trigger::Cyclic(k, p) => format!("{k} · {p} ms"),
    };
    let item = if let Some(fp) = &b.faceplate {
        let tags = fp
            .aliases
            .iter()
            .map(|(local, tag)| format!("{local} → {tag}"))
            .collect::<Vec<_>>()
            .join(", ");
        format!("{} / {}  {tags}", b.name, fp.name)
    } else {
        b.name.clone()
    };
    ui.label(format!("{screen}  /  {item}  ·  {trigger}"));
    let clicked = ui
        .link(format!("{}  ·  {}", b.function, b.module))
        .clicked();
    ui.separator();
    clicked
}

fn source_review(ui: &mut egui::Ui, source: &str, height: f32, id: egui::Id) {
    // Page by UTF-8 bytes so even minified sources and files consisting
    // almost entirely of newlines cannot force an unbounded text layout.
    const PAGE: usize = 16 * 1024;
    let pages = source.len().div_ceil(PAGE).max(1);
    let mut page = ui
        .data(|d| d.get_temp::<usize>(id).unwrap_or_default())
        .min(pages - 1);
    if pages > 1 {
        ui.horizontal(|ui| {
            if ui
                .add_enabled(page > 0, egui::Button::new("Previous"))
                .clicked()
            {
                page -= 1;
            }
            ui.label(format!("Page {} of {pages}", page + 1));
            if ui
                .add_enabled(page + 1 < pages, egui::Button::new("Next"))
                .clicked()
            {
                page += 1;
            }
        });
        ui.data_mut(|d| d.insert_temp(id, page));
    }
    let boundary = |index: usize| {
        let mut i = (index * PAGE).min(source.len());
        while !source.is_char_boundary(i) {
            i -= 1;
        }
        i
    };
    let chunk = &source[boundary(page)..boundary(page + 1)];
    egui::ScrollArea::both()
        .id_salt((id, page))
        .max_height(height)
        .auto_shrink(false)
        .show(ui, |ui| {
            ui.add(
                egui::Label::new(Text::new(chunk).monospace())
                    .extend()
                    .selectable(true),
            );
        });
}

#[test]
fn button_feedback_tracks_pointer_and_keyboard_without_changing_script_overlays() {
    let mut desk = super::tests::demo();
    desk.doc.screens[0]["root"]["children"][0]["properties"]["AlternateText"] = json!("Pressed");
    desk.scripts.operator.manual = true;
    desk.refresh_scene().unwrap();
    let id = Address {
        route: vec![],
        id: "hold".into(),
    };
    assert_eq!(desk.scene.find(&id).unwrap().kind, "HmiButton");
    let revision = desk.scene_revision;
    desk.scripts.pressed = Some(Press {
        id: id.clone(),
        start: (1., 1.),
        modifiers: 0,
        trigger: 16,
        context: false,
    });
    assert!(desk.update_button_press());
    assert!(!desk.update_button_press());
    desk.scripts.pressed = None;
    assert!(desk.update_button_press());
    desk.scripts.key_press = Some((id, egui::Key::Space, vec![]));
    assert!(desk.update_button_press());
    desk.scripts.operator.manual = false;
    assert!(desk.update_button_press());
    assert_eq!(revision, desk.scene_revision);
    assert!(desk.scripts.overlays.properties.is_empty());
}
