use super::*;

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Panel {
    Trace,
    Problems,
}

impl Desk {
    pub(crate) fn script_controls(&mut self, ui: &mut egui::Ui) {
        let s = &mut self.scripts;
        if s.active.is_some() {
            if ui
                .button("Inspect")
                .on_hover_text("Stop scripts and clear simulated item changes")
                .clicked()
            {
                self.stop_scripts();
                return;
            }
        } else if ui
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
                    Color::from_rgb(169, 61, 23)
                } else {
                    NAVY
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
        if let Some((from, popup)) = &s.popup {
            ui.label(format!("Popup · {}", popup.title));
            if ui.button("Close popup").clicked() {
                let from = *from;
                self.choose_screen(from);
            }
        }
    }

    pub(crate) fn script_panel(&mut self, ctx: &egui::Context) {
        let Some(panel) = self.scripts.panel else {
            return;
        };
        let (heading, log) = if panel == Panel::Trace {
            ("Script trace", &mut self.scripts.trace)
        } else {
            ("Script problems", &mut self.scripts.problems)
        };
        egui::TopBottomPanel::bottom("script logs")
            .resizable(true)
            .default_height(140.)
            .show(ctx, |ui| {
                ui.horizontal(|ui| {
                    ui.strong(heading);
                    if ui.button("Clear").clicked() {
                        log.clear();
                    }
                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                        if ui.button("Close").clicked() {
                            self.scripts.panel = None;
                        }
                    });
                });
                egui::ScrollArea::vertical()
                    .stick_to_bottom(true)
                    .show(ui, |ui| {
                        if log.is_empty() {
                            ui.small("No entries.");
                        }
                        for line in log.iter() {
                            ui.monospace(line);
                        }
                    });
            });
    }

    pub(crate) fn script_dialogs(&mut self, ctx: &egui::Context) {
        self.local_input_dialog(ctx);
        if self.scripts.review {
            self.review_scripts(ctx);
        }
        if let Some((mut name, mut roles)) = self.scripts.login.take() {
            let mut save = false;
            let mut cancel = false;
            let response = egui::Modal::new("simulated user".into()).show(ctx, |ui| {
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
        let response = egui::Modal::new("script review".into()).show(ctx, |ui| {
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
            ui.horizontal(|ui| {
                if ui
                    .selectable_label(s.review_source.is_none(), "Bindings")
                    .clicked()
                {
                    s.review_source = None;
                }
                egui::ComboBox::from_id_salt("review sources")
                    .width(420.)
                    .selected_text(
                        s.review_source
                            .as_deref()
                            .unwrap_or("Choose module source…"),
                    )
                    .show_ui(ui, |ui| {
                        for path in catalog.modules.keys() {
                            ui.selectable_value(&mut s.review_source, Some(path.clone()), path);
                        }
                    });
            });
            let height = (size.y - 300.).clamp(100., 480.);
            if let Some(source) = s
                .review_source
                .as_ref()
                .and_then(|path| catalog.modules.get(path))
            {
                source_review(
                    ui,
                    source,
                    height,
                    ui.id().with((&catalog.digest, &s.review_source)),
                );
            } else {
                egui::ScrollArea::vertical()
                    .id_salt("bindings")
                    .auto_shrink(false)
                    .max_height(height)
                    .show(ui, |ui| {
                        for message in &catalog.problems {
                            ui.colored_label(Color::from_rgb(169, 61, 23), message);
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
            ui.horizontal(|ui| {
                close = ui
                    .button(if running { "Close" } else { "Keep Inspect" })
                    .clicked();
                if !running && !catalog.bindings.is_empty() {
                    allow = primary(ui, "Allow scripts");
                }
            });
        });
        if allow {
            if let Err(e) = self.allow_scripts() {
                self.script_failure(e);
            }
        } else if close || response.should_close() {
            self.scripts.review = false;
        }
    }

    #[cfg(test)]
    pub(super) fn input_finished(&mut self, id: String, name: String, value: Value) {
        self.input_at(&Address { route: vec![], id }, name, value);
    }

    pub(crate) fn input_at(&mut self, address: &Address, name: String, value: Value) {
        if self.tags.get(&name) == Some(&value) {
            return;
        }
        if self.scripts.running() || !address.route.is_empty() {
            if !self
                .scene
                .find(address)
                .is_some_and(|h| h.operable && h.kind == "HmiIOField")
            {
                return;
            }
            let Some(&screen) = self.scene.screens.get(&address.route) else {
                return;
            };
            let local;
            let types = if let Some(session) = &self.scripts.active {
                if session.windows.get(&address.route) != Some(&screen) {
                    return;
                }
                &session.types
            } else {
                local = scope::tag_types(&self.doc, &self.doc.screens[screen]).0;
                &local
            };
            let Some(v) = types
                .get(&name)
                .and_then(|kind| scope::coerce(kind, &value))
            else {
                self.scripts
                    .problem(format!("Invalid or unavailable input for {name}"));
                return;
            };
            if self.tags.get(&name) != Some(&v) {
                self.set_tag(name, v.clone());
                self.fire_at(address, "InputFinished", vec![v]);
            }
        } else {
            self.set_tag(name, value);
        }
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

    pub(crate) fn canvas_events(
        &mut self,
        response: &egui::Response,
        frame: egui::Rect,
        scale: f32,
        hovered: Option<Address>,
    ) {
        if !self.scripts.running() || self.scripts.review || self.scripts.login.is_some() {
            return;
        }
        if std::mem::take(&mut self.scripts.request_focus) {
            response.request_focus();
        }
        let (down, up, pos, modified, touch) = response.ctx.input(|i| {
            (
                i.pointer.primary_pressed(),
                i.pointer.primary_released() || !i.focused,
                i.pointer.interact_pos(),
                modifiers(i.modifiers),
                i.any_touches(),
            )
        });
        let local = |desk: &Desk, id: &Address, pos: egui::Pos2| {
            let p = (pos - frame.min) / scale;
            desk.scene
                .find(id)
                .map(|h| h.local(p.x as f64, p.y as f64))
                .unwrap_or_default()
        };
        let coords = |desk: &Desk, id: &Address, pos: egui::Pos2, trigger: i32| {
            let (x, y) = local(desk, id, pos);
            vec![
                json!(x.round()),
                json!(y.round()),
                json!(modified),
                json!(trigger),
            ]
        };
        if response.secondary_clicked()
            && let (Some(id), Some(pos)) = (hovered.as_ref(), pos)
        {
            self.fire_at(id, "ContextTapped", coords(self, id, pos, 18));
        }
        let trigger = if touch { 1 } else { 16 };
        if down && let (Some(id), Some(pos)) = (hovered.as_ref(), pos) {
            response.request_focus();
            self.change_focus(Some(id.clone()));
            self.scripts.pressed = Some((id.clone(), pos));
            self.fire_at(id, "Down", coords(self, id, pos, trigger));
        }
        if up && let Some((id, start)) = self.scripts.pressed.take() {
            let end = pos.unwrap_or(start);
            self.fire_at(&id, "Up", coords(self, &id, end, trigger));
            if hovered.as_ref() == Some(&id) && response.ctx.input(|i| i.focused) {
                let kind = self.scene.find(&id).map(|h| h.kind.as_str());
                match kind {
                    Some("HmiTouchArea") => {
                        let (x0, y0) = local(self, &id, start);
                        let (x1, y1) = local(self, &id, end);
                        let d = vec2((x1 - x0) as f32, (y1 - y0) as f32);
                        if d.x.abs().max(d.y.abs()) >= 8. {
                            let direction = if d.x.abs() >= d.y.abs() {
                                if d.x < 0. { 1 } else { 2 }
                            } else if d.y < 0. {
                                3
                            } else {
                                4
                            };
                            self.fire_at(&id, "GestureDetected", vec![json!(direction)]);
                        }
                    }
                    Some("HmiAlarmIndicator") => self.fire_at(&id, "AlarmStateTapped", vec![]),
                    _ => self.fire_at(&id, "Tapped", coords(self, &id, end, trigger)),
                }
            }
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
        let keys = response.ctx.input(|i| {
            i.events
                .iter()
                .filter_map(|ev| match ev {
                    egui::Event::Key {
                        key,
                        modifiers,
                        pressed,
                        repeat: false,
                        ..
                    } if *key != egui::Key::Tab => Some((*key, *modifiers, *pressed)),
                    _ => None,
                })
                .collect::<Vec<_>>()
        });
        for (key, mods, pressed) in keys {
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
                && let Some((original, _, args)) = self.scripts.key_press.take()
            {
                self.fire_at(&original, "Up", args.clone());
                if original == id {
                    self.fire_at(&id, "Tapped", args);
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
            let key = ui.id().with(("command", address));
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
