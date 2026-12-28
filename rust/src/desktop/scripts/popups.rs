//! Only one root or popup receives input and worker time at once. In
//! nonmodal mode users can activate any open surface, without expanding
//! script navigation authority or the run-wide failure and timeout budgets.
use super::*;
mod batch;
mod interaction;
mod schedule;
pub(super) use batch::Batch;
pub(super) use interaction::BackdropState;
use interaction::SurfaceHit;
pub(super) use schedule::Schedule;

const MAX_POPUPS: usize = 4;
const BAR: f32 = 26.;

pub(super) struct Parent {
    pub(super) screen: usize,
    popup: Option<(usize, Popup)>,
    redirect: Option<Transition>,
    resume_focus: Option<Address>,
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

impl Session {
    fn sync_failures(&mut self, root: usize) {
        if self.failures.is_empty() {
            return;
        }
        // A popup can revisit the same screen. Don't resurrect a handler
        // disabled while running there under a different popup name.
        let failed = self
            .instances
            .iter()
            .filter_map(|(&i, slot)| {
                if self.disabled.contains(&i) {
                    return None;
                }
                self.failures
                    .get(&(root, slot.index))
                    .is_some_and(|routes| routes.contains(&slot.window))
                    .then_some(i)
            })
            .collect::<Vec<_>>();
        for i in failed {
            self.disable(root, i);
        }
    }
}

impl Parent {
    pub(super) fn target(&self) -> usize {
        self.redirect
            .as_ref()
            .map_or(self.screen, |next| next.target)
    }
}

impl Transition {
    pub(super) fn resume(target: usize, depth: u16) -> Self {
        Self {
            resume: true,
            target,
            focus: None,
            window: None,
            depth,
        }
    }
}

impl Popup {
    pub(super) fn path(&self) -> String {
        format!("{}/{}", self.parent, self.name)
    }

    fn sibling(&self, other: &Popup) -> bool {
        self.group != 0 && self.group == other.group && self.parent == other.parent
    }

    fn header(&self) -> f32 {
        if self.title.is_empty() && self.hide_close {
            0.
        } else {
            BAR
        }
    }
}

impl Scripts {
    pub(super) fn branch(&self) -> String {
        self.popup
            .as_ref()
            .map(|(_, p)| p.path())
            .unwrap_or_default()
    }

    // The active popup can navigate the main display without taking over
    // its suspended worker. Unload the old root when its turn resumes.
    pub(super) fn redirect_root(&mut self, next: Transition) -> Result<()> {
        let root = self
            .parents
            .iter_mut()
            .find(|p| p.popup.is_none())
            .context("No suspended root")?;
        if root.target() != next.target {
            root.texture = None;
            root.redirect = Some(next);
        } else if let Some(address) = next.focus {
            if let Some(redirect) = &mut root.redirect {
                redirect.focus = Some(address);
            } else {
                root.resume_focus = Some(address);
            }
        }
        Ok(())
    }
}

/// Absolute paths include the popup's qualified name. A tilde starts
/// inside this surface and cannot address one of the suspended sessions.
pub(super) fn local_path(path: &str, branch: &str) -> Result<String> {
    let path = path.replace('\\', "/");
    if path.starts_with('/') && !branch.is_empty() {
        let tail = path
            .strip_prefix(branch)
            .filter(|tail| tail.starts_with('/'))
            .context("Object path is outside the active popup")?;
        return Ok(tail.to_string());
    }
    Ok(path)
}

impl Desk {
    /// Resolve a popup identity using the calling window and active branch.
    /// Unlike scene item paths this also accepts a path to the window itself.
    pub(super) fn popup_path(&self, path: &str, window: &Route) -> Result<String> {
        ensure!(
            path.len() <= 1024 && !path.chars().any(char::is_control),
            "Invalid popup path"
        );
        let path = path.replace('\\', "/");
        let mut absolute = if path.starts_with('/') {
            String::new()
        } else {
            self.scripts.branch()
        };
        if !path.starts_with('/') && !path.starts_with("~/") {
            for (i, step) in window.iter().enumerate() {
                let address = Address {
                    route: window[..i].to_vec(),
                    id: step.item_id.clone(),
                };
                let hit = self
                    .scene
                    .find(&address)
                    .context("Popup caller is not mounted")?;
                ensure!(
                    hit.operable
                        && hit.kind == "HmiScreenWindow"
                        && !hit.name.contains(['/', '\\'])
                        && !matches!(hit.name.as_str(), "" | "." | "..")
                        && placements::object_path(&self.scene, &address.route, &hit.name)?
                            == address,
                    "Invalid popup caller"
                );
                absolute.push('/');
                absolute.push_str(&hit.name);
            }
        }
        for part in path.strip_prefix("~/").unwrap_or(&path).split('/') {
            match part {
                "" | "." => (),
                ".." => absolute.truncate(
                    absolute
                        .rfind('/')
                        .context("Popup path leaves the screen tree")?,
                ),
                name => {
                    absolute.push('/');
                    absolute.push_str(name);
                }
            }
        }
        ensure!(absolute.len() <= 1024, "Popup path is too long");
        Ok(absolute)
    }

    pub(super) fn validate_popup(&self, popup: &mut Popup, window: &Route) -> Result<()> {
        ensure!(
            !matches!(popup.name.trim(), "" | "." | "..")
                && !popup.name.contains(['/', '\\'])
                && !popup.name.chars().any(char::is_control)
                && popup.name.len() <= 256
                && popup.title.len() <= 1024
                && popup.left.fract() == 0.
                && popup.top.fract() == 0.
                && popup.left.abs() <= 1_000_000.
                && popup.top.abs() <= 1_000_000.,
            "Invalid popup name, caption or coordinates"
        );
        if !popup.parent.is_empty() {
            let path = self.popup_path(&popup.parent, window)?;
            popup.parent = path.strip_suffix("/Screen").unwrap_or(&path).to_string();
        }
        let path = popup.path();
        ensure!(path.len() <= 1024, "Popup path is too long");
        Ok(())
    }

    fn validate_parent(&self, popup: &Popup) -> Result<()> {
        let branch = self.scripts.branch();
        if !popup.parent.is_empty() && popup.parent != branch {
            let parent = local_path(&popup.parent, &branch)?;
            let address = placements::object_path(&self.scene, &vec![], &parent)?;
            ensure!(
                self.scene
                    .find(&address)
                    .is_some_and(|hit| hit.kind == "HmiScreenWindow" && hit.operable)
                    && self
                        .scene
                        .screens
                        .keys()
                        .any(|route| route.len() == address.route.len() + 1
                            && route.starts_with(&address.route)
                            && route.last().is_some_and(|step| step.item_id == address.id)),
                "Popup parent is not an operable mounted window"
            );
        }
        Ok(())
    }
}

impl Desk {
    fn suspend_surface(&mut self, s: &mut Session) -> Parent {
        let mut caller = std::mem::take(s);
        s.failures = std::mem::take(&mut caller.failures);
        s.interruptions = std::mem::take(&mut caller.interruptions);
        Parent {
            screen: self.screen,
            redirect: None,
            resume_focus: None,
            popup: self.scripts.popup.take(),
            session: caller,
            preview: self.scripts.preview.take(),
            overlays: std::mem::take(&mut self.scripts.overlays),
            texture: self.texture.take().filter(|_| !self.scripts.has_capture()),
            tags: self.tags.clone(),
            language: self.language.clone(),
            user: self.scripts.user.clone(),
            roles: self.scripts.roles.clone(),
            selected: self.selected,
            inspected: self.inspected.take(),
            focused: self.scripts.focused.take(),
            zoom: self.zoom,
        }
    }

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
        let zoom = self.zoom;
        let parent = self.suspend_surface(s);
        self.scripts.parents.push(parent);
        self.scripts.popup_sequence = popup.group;
        self.scripts.popup = Some((self.screen, popup));
        self.enter_screen(
            s,
            Transition {
                resume: false,
                target,
                focus,
                window: None,
                depth,
            },
        )?;
        if self.scripts.nonmodal {
            self.zoom = zoom;
        }
        Ok(())
    }

    pub(crate) fn close_popup(&mut self) {
        let Some((target, popup)) = &self.scripts.popup else {
            return;
        };
        if popup.hide_close || !self.scripts.navigation.is_empty() {
            return;
        }
        let next = Transition::resume(*target, 1);
        if let Some(mut s) = self.scripts.active.take() {
            if s.leaving.is_some() || s.pending.is_some() || self.scripts.schedule.pending() {
                // Don't tear down a pending worker or supersede Unloaded.
                s.dismiss = s.leaving.is_none();
                self.scripts.active = Some(s);
                return;
            }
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
        self.restore_surface(s, parent, depth)
    }

    fn restore_surface(&mut self, s: &mut Session, parent: Parent, depth: u16) -> Result<()> {
        self.scripts.popup = parent.popup;
        // A sibling may have been promoted or retired. The shell directly
        // below this one is now its return destination.
        if let Some((from, _)) = &mut self.scripts.popup
            && let Some(previous) = self.scripts.parents.last()
        {
            *from = previous.target();
        }
        let zoom = self.zoom;
        self.switch_screen(parent.screen);
        self.scripts.preview = parent.preview;
        self.scripts.overlays = parent.overlays;
        self.scripts.focused = parent.focused;
        self.scripts.request_focus = self.scripts.focused.is_some();
        self.selected = parent.selected;
        self.inspected = parent.inspected;
        self.zoom = if self.scripts.nonmodal {
            zoom
        } else {
            parent.zoom
        };
        let child = std::mem::replace(s, parent.session);
        s.failures = child.failures;
        s.interruptions = child.interruptions;
        s.scene_revision = None;
        s.next_depth = depth;
        s.sync_failures(self.screen);
        if let Some(mut next) = parent.redirect {
            next.depth = next.depth.max(depth);
            self.sync_windows(s)?;
            return self.leave_screen(s, next);
        }
        if !self.scripts.schedule.enabled {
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
                    _ => s.records.changed(&name, &parent.tags, &self.tags),
                };
                if changed {
                    s.changed(&name, depth, None)?;
                }
            }
        }
        if let Some(address) = parent.resume_focus {
            self.focus_script_item(s, address, depth)?;
        }
        Ok(())
    }
}

impl Desk {
    pub(crate) fn prepare_backdrops(&mut self, ctx: &egui::Context) -> Result<()> {
        self.refresh_backdrops();
        for i in 0..self.scripts.parents.len() {
            let parent = &self.scripts.parents[i];
            if parent.texture.is_some() {
                continue;
            }
            // A Loaded handler or a property write can open a popup before
            // the caller's first frame has been uploaded.
            let simulation = Simulation {
                document: &self.doc,
                tags: if self.scripts.nonmodal {
                    &self.tags
                } else {
                    &parent.tags
                },
                language: if self.scripts.nonmodal {
                    &self.language
                } else {
                    &parent.language
                },
                alternate: false,
                wireframe: self.wireframe,
            };
            let screen = parent
                .preview
                .as_ref()
                .unwrap_or(&self.doc.screens[parent.screen]);
            let frame = if let Some(next) = &parent.redirect {
                let mut overlays = Overlays::default();
                if let Some(locals) = self.scripts.instance_inputs.get(&next.target) {
                    overlays.locals.clone_from(locals);
                }
                self.simulation()
                    .render_with(&self.doc.screens[next.target], &overlays)?
            } else {
                simulation.render_with(screen, &parent.overlays)?
            };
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
        self.parents
            .iter()
            .filter_map(|p| p.popup.as_ref())
            .chain(self.popup.as_ref())
            .map(|(_, popup)| popup.header())
            .fold(0., f32::max)
    }
    pub(crate) fn stack_size(&self, size: egui::Vec2) -> egui::Vec2 {
        self.parents
            .iter()
            .filter_map(|p| p.texture.as_ref())
            .fold(size, |size, tex| size.max(tex.resolution_vec2()))
    }

    pub(crate) fn draw_popups(
        &mut self,
        ui: &mut egui::Ui,
        area: egui::Rect,
        size: egui::Vec2,
        scale: f32,
    ) -> (egui::Rect, bool, SurfaceHit) {
        let mut hit = SurfaceHit::default();
        if self.popup.is_some() {
            let origin = self.paint_inactive(ui, area, area.min, scale, &mut hit);
            let (_, popup) = self.popup.as_mut().unwrap();
            let (frame, close) = shell(ui, popup, area, origin, size, scale, true);
            let outer = egui::Rect::from_min_max(frame.min - vec2(0., popup.header()), frame.max);
            if ui.input(|i| i.pointer.interact_pos().is_some_and(|p| outer.contains(p))) {
                hit = SurfaceHit::default();
            }
            (frame, close, hit)
        } else {
            (
                egui::Rect::from_center_size(area.center(), size),
                false,
                hit,
            )
        }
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
    let height = popup.header();
    let top = desired
        .max(area.min)
        .min((area.max - size - vec2(0., height)).max(area.min));
    let frame = egui::Rect::from_min_size(top + vec2(0., height), size);
    if height == 0. {
        return (frame, false);
    }
    let mut bar = egui::Rect::from_min_size(top, vec2(size.x, height));
    ui.painter().rect_filled(bar, 0., NAVY);
    ui.painter()
        .rect_stroke(frame, 0., (1., NAVY), egui::StrokeKind::Outside);
    let id = ui.scope_id().with(("popup", popup.group, popup.path()));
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
    ui.painter()
        .with_clip_rect(ui.clip_rect().intersect(bar))
        .text(
            bar.left_center() + vec2(6., 0.),
            egui::Align2::LEFT_CENTER,
            &popup.title,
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
