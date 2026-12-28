//! User activation is separate from script navigation. A user may foreground
//! an existing surface, never create one or widen the worker's path scope.
use super::*;

pub(in crate::scripts) struct BackdropState {
    tags: Values,
    language: String,
    wireframe: bool,
}

impl Parent {
    fn path(&self) -> String {
        self.popup
            .as_ref()
            .map_or_else(String::new, |(_, p)| p.path())
    }
}

impl Scripts {
    pub(in crate::scripts) fn root_surface(&self) -> Option<&Parent> {
        self.parents.iter().find(|p| p.popup.is_none())
    }

    pub(crate) fn canvas_owner(&self) -> Option<(u64, String)> {
        self.nonmodal.then(|| (self.popup_sequence, self.branch()))
    }

    pub(crate) fn has_capture(&self) -> bool {
        self.pressed.is_some() || self.key_press.is_some()
    }

    fn ready_to_switch(&self) -> bool {
        self.nonmodal
            && !self.schedule.pending()
            && self.navigation.is_empty()
            && !self.review
            && self.login.is_none()
            && self.local_draft.is_none()
            && self.operator.field.is_none()
            && !self.has_capture()
            && self.active.as_ref().is_some_and(|s| {
                s.pending.is_none() && s.leaving.is_none() && !s.dismiss && s.queue.is_empty()
            })
    }

    pub(in crate::scripts) fn surface_selector(&self, ui: &mut egui::Ui) -> Option<String> {
        let mut selected = None;
        let active = self
            .popup
            .as_ref()
            .map_or_else(|| "Main screen".to_owned(), |(_, p)| p.path());
        ui.add_enabled_ui(self.ready_to_switch(), |ui| {
            egui::ComboBox::from_id_salt(("active surface", self.popup_sequence))
                .selected_text(&active)
                .show_ui(ui, |ui| {
                    ui.selectable_label(true, &active)
                        .on_hover_text("Active surface");
                    for parent in self.parents.iter().rev() {
                        let path = parent.path();
                        if ui
                            .selectable_label(
                                false,
                                if path.is_empty() {
                                    "Main screen"
                                } else {
                                    &path
                                },
                            )
                            .clicked()
                        {
                            selected = Some(path);
                        }
                    }
                });
        });
        selected
    }
}

impl Desk {
    pub(crate) fn activate_surface(&mut self, path: &str) {
        if !self.scripts.ready_to_switch()
            || self.workspace_modal()
            || self.edit.is_some()
            || self.path.is_some()
            || self.error.is_some()
        {
            return;
        }
        let mut matches = self
            .scripts
            .parents
            .iter()
            .enumerate()
            .filter(|(_, p)| p.path() == path);
        let Some((index, parent)) = matches.next() else {
            return;
        };
        if matches.next().is_some()
            || parent.session.pending.is_some()
            || parent.session.leaving.is_some()
        {
            return;
        }
        // Check the actual retained source path. A name match alone could
        // refer to another device or another folder in this project.
        for target in [parent.screen, parent.target()] {
            let Some(screen) = self.doc.screens.get(target) else {
                return;
            };
            if deifinu::render::resolve_screen(&self.doc, self.screen, text(&screen["sourcePath"]))
                != Some(target)
            {
                return;
            }
        }
        let Some(mut session) = self.scripts.active.take() else {
            return;
        };
        let target = self.scripts.parents.remove(index);
        let current = self.suspend_surface(&mut session);
        self.scripts.parents.push(current);
        let result = self.restore_surface(&mut session, target, 1).and_then(|_| {
            if session.leaving.is_none() {
                self.sync_windows(&mut session)?;
            }
            Ok(())
        });
        match result {
            Ok(()) => self.scripts.active = Some(session),
            Err(error) => self.script_failure(error),
        }
    }

    pub(super) fn refresh_backdrops(&mut self) {
        let scripts = &mut self.scripts;
        if !scripts.nonmodal || scripts.parents.is_empty() {
            scripts.backdrops = None;
            return;
        }
        // Leave Parent.tags and Parent.language intact. Those are the
        // snapshots used for tag-trigger catch-up on activation.
        if scripts.backdrops.as_ref().is_none_or(|old| {
            old.tags != self.tags
                || old.language != self.language
                || old.wireframe != self.wireframe
        }) {
            scripts.backdrops = Some(BackdropState {
                tags: self.tags.clone(),
                language: self.language.clone(),
                wireframe: self.wireframe,
            });
            for surface in &mut scripts.parents {
                surface.texture = None;
            }
        }
    }
}

/// A pointer over a higher shell always cancels a hit underneath, including
/// the title bar and the frame where a script just moved or opened a popup.
#[derive(Default)]
pub(crate) struct SurfaceHit {
    pub(crate) covered: bool,
    pub(crate) activate: Option<String>,
}

impl SurfaceHit {
    fn cover(&mut self, rect: egui::Rect, pointer: Option<egui::Pos2>, clicked: Option<String>) {
        if pointer.is_some_and(|p| rect.contains(p)) {
            self.covered = true;
            self.activate = clicked;
        }
    }
}

impl Scripts {
    pub(super) fn paint_inactive(
        &mut self,
        ui: &mut egui::Ui,
        area: egui::Rect,
        mut origin: egui::Pos2,
        scale: f32,
        hit: &mut SurfaceHit,
    ) -> egui::Pos2 {
        let enabled = self.ready_to_switch();
        let pointer = ui.input(|i| i.pointer.interact_pos());
        // Parents retain activation order, but the main screen always paints
        // below popups, even when it was the last surface to become inactive.
        for popup in [false, true] {
            for parent in self
                .parents
                .iter_mut()
                .filter(|p| p.popup.is_some() == popup)
            {
                let Some(texture) = &parent.texture else {
                    continue;
                };
                let extent = texture.resolution_vec2() * scale;
                let (frame, header) = if let Some((_, p)) = &mut parent.popup {
                    (
                        shell(ui, p, area, origin, extent, scale, false).0,
                        p.header(),
                    )
                } else {
                    let frame = egui::Rect::from_center_size(area.center(), extent);
                    origin = frame.min;
                    (frame, 0.)
                };
                ui.painter().image(
                    texture.id(),
                    frame,
                    egui::Rect::from_min_max(egui::Pos2::ZERO, egui::pos2(1., 1.)),
                    Color::WHITE,
                );
                if self.nonmodal {
                    let rect = egui::Rect::from_min_max(frame.min - vec2(0., header), frame.max);
                    let path = parent.path();
                    let id = ui.scope_id().with((
                        "inactive surface",
                        self.popup_sequence,
                        &path,
                        parent.target(),
                        enabled,
                    ));
                    let response = ui.interact(rect, id, egui::Sense::click());
                    let clicked = enabled
                        && response.clicked()
                        && !ui.ctx().memory(|m| m.top_modal_layer().is_some());
                    hit.cover(
                        rect.intersect(ui.clip_rect()),
                        pointer,
                        clicked.then_some(path),
                    );
                } else {
                    ui.painter()
                        .rect_filled(frame, 0., Color::from_black_alpha(65));
                }
            }
        }
        origin
    }

    /// When the root is active, its image is drawn by the main canvas. Paint
    /// the remaining popup shells *after* that image and consume their hits.
    pub(crate) fn overlay_popups(
        &mut self,
        ui: &mut egui::Ui,
        area: egui::Rect,
        frame: egui::Rect,
        scale: f32,
        hit: &mut SurfaceHit,
    ) {
        if self.nonmodal && self.popup.is_none() && !self.parents.is_empty() {
            self.paint_inactive(ui, area, frame.min, scale, hit);
        }
    }
}

#[cfg(test)]
mod tests;
