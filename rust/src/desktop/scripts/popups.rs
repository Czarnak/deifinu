//! A modal popup suspends its caller. No suspended worker has a pending
//! request. Run-wide failure and timeout limits follow the active surface.
use super::*;

const MAX_POPUPS: usize = 4;
const BAR: f32 = 26.;

pub(super) struct Parent {
    pub(super) screen: usize,
    popup: Option<(usize, Popup)>,
    session: Session,
    preview: Option<Value>,
    overlays: Overlays,
    texture: Option<egui::TextureHandle>,
    tags: Values,
    language: String,
    user: String,
    roles: Vec<String>,
    selected: Option<usize>,
    inspected: Option<Address>,
    focused: Option<Address>,
    zoom: Option<f32>,
}

impl Scripts {
    pub(super) fn validate_popup(&self, popup: &Popup) -> Result<()> {
        ensure!(
            !matches!(popup.name.trim(), "" | "." | "..")
                && !popup.name.contains(['/', '\\'])
                && !popup.name.chars().any(char::is_control)
                && popup.name.len() <= 256
                && popup.title.len() <= 1024
                && popup.left.abs() <= 1_000_000.
                && popup.top.abs() <= 1_000_000.,
            "Invalid popup name, caption or coordinates"
        );
        ensure!(
            !self.parents.iter().any(|parent| parent
                .popup
                .as_ref()
                .is_some_and(|(_, p)| p.name == popup.name)),
            "A suspended popup cannot be targeted"
        );
        ensure!(
            self.parents.len() < MAX_POPUPS
                || self
                    .popup
                    .as_ref()
                    .is_some_and(|(_, p)| p.name == popup.name),
            "Maximum popup depth is {MAX_POPUPS}"
        );
        Ok(())
    }
}

impl Desk {
    pub(super) fn open_popup(
        &mut self,
        s: &mut Session,
        popup: Popup,
        target: usize,
        depth: u16,
        focus: Option<Address>,
    ) -> Result<()> {
        ensure!(
            depth <= MAX_DEPTH && s.pending.is_none() && s.leaving.is_none(),
            "Popup cannot interrupt a transition or exceed the trigger limit"
        );
        let mut caller = std::mem::take(s);
        s.failures = std::mem::take(&mut caller.failures);
        s.interruptions = std::mem::take(&mut caller.interruptions);
        self.scripts.parents.push(Parent {
            screen: self.screen,
            popup: self.scripts.popup.replace((self.screen, popup)),
            session: caller,
            preview: self.scripts.preview.take(),
            overlays: std::mem::take(&mut self.scripts.overlays),
            texture: self.texture.take(),
            tags: self.tags.clone(),
            language: self.language.clone(),
            user: self.scripts.user.clone(),
            roles: self.scripts.roles.clone(),
            selected: self.selected,
            inspected: self.inspected.take(),
            focused: self.scripts.focused.take(),
            zoom: self.zoom,
        });
        self.enter_screen(
            s,
            Transition {
                resume: false,
                target,
                focus,
                window: None,
                depth,
            },
        )
    }

    pub(crate) fn close_popup(&mut self) {
        let Some((target, popup)) = &self.scripts.popup else {
            return;
        };
        if popup.hide_close {
            return;
        }
        let next = Transition {
            resume: true,
            target: *target,
            window: None,
            depth: 1,
            focus: None,
        };
        if let Some(mut s) = self.scripts.active.take() {
            match self.leave_screen(&mut s, next) {
                Ok(()) => self.scripts.active = Some(s),
                Err(e) => self.script_failure(e),
            }
        }
    }

    pub(super) fn resume_parent(&mut self, s: &mut Session, depth: u16) -> Result<()> {
        let parent = self
            .scripts
            .parents
            .pop()
            .context("Popup caller is no longer available")?;
        self.scripts.popup = parent.popup;
        self.switch_screen(parent.screen);
        self.scripts.preview = parent.preview;
        self.scripts.overlays = parent.overlays;
        self.scripts.focused = parent.focused;
        self.scripts.request_focus = self.scripts.focused.is_some();
        self.selected = parent.selected;
        self.inspected = parent.inspected;
        self.zoom = parent.zoom;
        let child = std::mem::replace(s, parent.session);
        s.failures = child.failures;
        s.interruptions = child.interruptions;
        s.scene_revision = None;
        s.next_depth = depth;
        // A popup can revisit the same screen. Don't resurrect a handler
        // disabled while running there under a different popup name.
        let failed = s
            .instances
            .iter()
            .filter_map(|(&i, slot)| {
                s.failures
                    .get(&(self.screen, slot.index))
                    .is_some_and(|routes| routes.contains(&slot.window))
                    .then_some(i)
            })
            .collect::<Vec<_>>();
        for i in failed {
            s.disable(self.screen, i);
        }
        let watched = s
            .watched
            .values()
            .flatten()
            .cloned()
            .collect::<BTreeSet<_>>();
        for name in watched {
            let changed = match name.as_str() {
                "@CurrentLanguage" => self.language != parent.language,
                "@UserName" => {
                    self.scripts.user != parent.user || self.scripts.roles != parent.roles
                }
                _ => self.tags.get(&name) != parent.tags.get(&name),
            };
            if changed {
                s.changed(&name, depth, None)?;
            }
        }
        Ok(())
    }
}

impl Desk {
    pub(crate) fn prepare_backdrops(&mut self, ctx: &egui::Context) -> Result<()> {
        for i in 0..self.scripts.parents.len() {
            let parent = &self.scripts.parents[i];
            if parent.texture.is_some() {
                continue;
            }
            // A Loaded handler or a property write can open a popup before
            // the caller's first frame has been uploaded.
            let simulation = Simulation {
                document: &self.doc,
                tags: &parent.tags,
                language: &parent.language,
                alternate: false,
                wireframe: self.wireframe,
            };
            let screen = parent
                .preview
                .as_ref()
                .unwrap_or(&self.doc.screens[parent.screen]);
            let frame = simulation.render_with(screen, &parent.overlays)?;
            self.scripts.parents[i].texture = Some(Self::upload_preview(
                ctx,
                frame.width(),
                frame.height(),
                frame.data(),
            )?);
        }
        Ok(())
    }
}

impl Scripts {
    pub(crate) fn popup_header(&self) -> f32 {
        if self.popup.is_some() { BAR } else { 0. }
    }
    pub(crate) fn stack_size(&self, size: egui::Vec2) -> egui::Vec2 {
        self.parents
            .iter()
            .filter_map(|p| p.texture.as_ref())
            .fold(size, |size, tex| size.max(tex.size_vec2()))
    }

    pub(crate) fn draw_popups(
        &mut self,
        ui: &mut egui::Ui,
        area: egui::Rect,
        size: egui::Vec2,
        scale: f32,
    ) -> (egui::Rect, bool) {
        let Some((_, popup)) = &mut self.popup else {
            return (egui::Rect::from_center_size(area.center(), size), false);
        };
        let mut origin = area.min;
        for parent in &mut self.parents {
            let Some(texture) = &parent.texture else {
                continue;
            };
            let extent = texture.size_vec2() * scale;
            let frame = if let Some((_, p)) = &mut parent.popup {
                shell(ui, p, area, origin, extent, scale, false).0
            } else {
                egui::Rect::from_center_size(area.center(), extent)
            };
            origin = frame.min;
            ui.painter().image(
                texture.id(),
                frame,
                egui::Rect::from_min_max(egui::Pos2::ZERO, egui::pos2(1., 1.)),
                Color::WHITE,
            );
            ui.painter()
                .rect_filled(frame, 0., Color::from_black_alpha(65));
        }
        shell(ui, popup, area, origin, size, scale, true)
    }
}

fn shell(
    ui: &mut egui::Ui,
    popup: &mut Popup,
    area: egui::Rect,
    origin: egui::Pos2,
    size: egui::Vec2,
    scale: f32,
    active: bool,
) -> (egui::Rect, bool) {
    let desired = origin + vec2(popup.left, popup.top) * scale;
    let top = desired
        .max(area.min)
        .min((area.max - size - vec2(0., BAR)).max(area.min));
    let frame = egui::Rect::from_min_size(top + vec2(0., BAR), size);
    let mut bar = egui::Rect::from_min_size(top, vec2(size.x, BAR));
    ui.painter().rect_filled(bar, 0., NAVY);
    ui.painter()
        .rect_stroke(frame, 0., (1., NAVY), egui::StrokeKind::Outside);
    let id = ui.id().with(("popup", &popup.name));
    let mut close = false;
    if !popup.hide_close && size.x >= BAR {
        bar.max.x -= BAR;
        let button = egui::Rect::from_min_size(egui::pos2(bar.max.x, top.y), vec2(BAR, BAR));
        if active {
            let response = ui
                .interact(button, id.with("close"), egui::Sense::click())
                .on_hover_text("Close popup");
            if response.hovered() {
                ui.painter().rect_filled(button, 0., ACCENT);
            }
            close = response.clicked();
        }
        ui.painter().text(
            button.center(),
            egui::Align2::CENTER_CENTER,
            "×",
            egui::FontId::proportional(19.),
            Color::WHITE,
        );
    }
    let caption = if popup.title.is_empty() {
        &popup.name
    } else {
        &popup.title
    };
    ui.painter()
        .with_clip_rect(ui.clip_rect().intersect(bar))
        .text(
            bar.left_center() + vec2(6., 0.),
            egui::Align2::LEFT_CENTER,
            caption,
            egui::FontId::proportional(14.),
            Color::WHITE,
        );
    if active {
        let response = ui
            .interact(bar, id, egui::Sense::drag())
            .on_hover_cursor(egui::CursorIcon::Grab);
        if response.dragged() {
            let pan = (top + response.drag_delta() - origin) / scale;
            popup.left = pan.x;
            popup.top = pan.y;
        }
    }
    (frame, close)
}
