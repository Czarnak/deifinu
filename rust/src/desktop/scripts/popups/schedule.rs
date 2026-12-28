//! Optional cooperative scheduling. The UI thread alternates eligible
//! surfaces. An asynchronous reply keeps the only execution slot until
//! its owning screen and placement have been revalidated.
use super::*;
use std::mem::{swap, take};

#[derive(Default)]
pub(in crate::scripts) struct Schedule {
    pub(in crate::scripts) enabled: bool,
    pub(in crate::scripts) servicing: bool,
    cursor: usize,
    owner: Option<Owner>,
}

#[derive(PartialEq)]
struct Owner {
    index: usize,
    screen: usize,
    popup: Option<(u64, String)>,
    context: usize,
    binding: usize,
    instance: usize,
    address: Address,
}

impl Schedule {
    pub(in crate::scripts) fn pending(&self) -> bool {
        self.owner.is_some()
    }
}

impl Parent {
    fn owner(&self, index: usize) -> Result<Option<Owner>> {
        let Some(p) = &self.session.pending else {
            return Ok(None);
        };
        let slot = self
            .session
            .instances
            .get(&p.request.index)
            .context("Retired background handler")?;
        Ok(Some(Owner {
            index,
            screen: self.screen,
            popup: self
                .popup
                .as_ref()
                .map(|(_, shell)| (shell.group, shell.path())),
            context: p.context,
            binding: slot.index,
            instance: p.request.index,
            address: slot.address.clone(),
        }))
    }
}

impl Session {
    fn due(&self, ctx: &egui::Context, now: Instant) -> bool {
        if self.scene_revision.is_none() || !self.queue.is_empty() {
            return true;
        }
        let earliest = self
            .deadlines
            .iter()
            .filter(|(index, _)| !self.disabled.contains(index))
            .map(|(_, t)| *t)
            .chain(self.timers.values().map(|t| t.due))
            .min();
        earliest.is_some_and(|t| {
            if t <= now {
                return true;
            }
            ctx.request_repaint_after(t - now);
            false
        })
    }
}

impl Scripts {
    pub(in crate::scripts) fn notify_background(&mut self, name: &str, depth: u16) -> Result<()> {
        if self.schedule.enabled {
            for parent in &mut self.parents {
                if parent.redirect.is_none() {
                    let s = &mut parent.session;
                    s.next_depth = s.next_depth.max(depth + 1);
                    s.scene_revision = None;
                    s.changed(name, depth, None)?;
                }
            }
        }
        Ok(())
    }

    pub(in crate::scripts) fn reserved_calls(&self) -> usize {
        if self.schedule.enabled {
            self.parents.iter().map(|p| p.session.queue.len()).sum()
        } else {
            0
        }
    }

    pub(in crate::scripts) fn reserved_timers(&self) -> usize {
        if self.schedule.enabled {
            self.parents.iter().map(|p| p.session.timers.len()).sum()
        } else {
            0
        }
    }

    fn check_schedule(&self, active: &Session) -> Result<()> {
        ensure!(
            self.nonmodal && self.parents.len() <= MAX_POPUPS,
            "Invalid popup schedule"
        );
        let mut queued = active.queue.len() + active.unloading.len();
        let mut bindings = active.instances.len();
        let mut owner = None;
        let mut surfaces = BTreeSet::new();
        surfaces.insert(self.branch());
        for (index, parent) in self.parents.iter().enumerate() {
            ensure!(
                surfaces.insert(
                    parent
                        .popup
                        .as_ref()
                        .map_or_else(String::new, |(_, shell)| shell.path())
                ),
                "Duplicate popup identity"
            );
            let s = &parent.session;
            ensure!(s.leaving.is_none() && !s.dismiss, "Suspended transition");
            queued += s.queue.len();
            bindings += s.instances.len();
            if let Some(key) = parent.owner(index)? {
                ensure!(
                    owner.is_none()
                        && active.pending.is_none()
                        && parent.redirect.is_none()
                        && self.navigation.is_empty(),
                    "Multiple script operations in flight"
                );
                owner = Some(key);
            }
        }
        ensure!(
            surfaces.contains("") && owner == self.schedule.owner,
            "Stale background script identity"
        );
        ensure!(
            queued <= MAX_PENDING
                && bindings <= 16_384
                && active.timers.len() + self.reserved_timers() <= 256,
            "Combined script queue, binding or timer budget exceeded"
        );
        Ok(())
    }
}

impl Desk {
    pub(in crate::scripts) fn schedule_scripts(
        &mut self,
        active: &mut Session,
        ctx: &egui::Context,
    ) -> Result<()> {
        if !self.scripts.schedule.enabled {
            return self.step(active, ctx);
        }
        self.scripts.check_schedule(active)?;
        if let Some(owner) = &self.scripts.schedule.owner {
            self.service_background(active, owner.index, ctx)?;
        } else if active.pending.is_some()
            || active.leaving.is_some()
            || active.dismiss
            || !self.scripts.navigation.is_empty()
            || self.scripts.parents.is_empty()
        {
            self.step(active, ctx)?;
        } else {
            self.sync_windows(active)?;
            let now = Instant::now();
            let count = self.scripts.parents.len() + 1;
            for offset in 0..count {
                let i = (self.scripts.schedule.cursor + offset) % count;
                let ready = if i == 0 {
                    active.due(ctx, now)
                } else {
                    let parent = &self.scripts.parents[i - 1];
                    parent.redirect.is_none() && parent.session.due(ctx, now)
                };
                if !ready {
                    continue;
                }
                self.scripts.schedule.cursor = (i + 1) % count;
                if i == 0 {
                    self.step(active, ctx)?;
                } else {
                    self.service_background(active, i - 1, ctx)?;
                }
                if !self.scripts.schedule.pending() && active.pending.is_none() {
                    ctx.request_repaint();
                }
                break;
            }
        }
        self.scripts.check_schedule(active)
    }

    fn swap_surface(&mut self, session: &mut Session, index: usize) {
        let scripts = &mut self.scripts;
        let parked = &mut scripts.parents[index];
        swap(&mut self.screen, &mut parked.screen);
        swap(&mut self.texture, &mut parked.texture);
        swap(&mut self.selected, &mut parked.selected);
        swap(&mut self.inspected, &mut parked.inspected);
        swap(&mut scripts.focused, &mut parked.focused);
        swap(&mut scripts.preview, &mut parked.preview);
        swap(&mut scripts.overlays, &mut parked.overlays);
        swap(&mut scripts.popup, &mut parked.popup);
        swap(session, &mut parked.session);
        // Keep failures and worker interruptions global across all windows.
        swap(&mut session.failures, &mut parked.session.failures);
        swap(
            &mut session.interruptions,
            &mut parked.session.interruptions,
        );
        session.sync_failures(self.screen);
    }

    fn service_background(
        &mut self,
        active: &mut Session,
        index: usize,
        ctx: &egui::Context,
    ) -> Result<()> {
        let parked = self
            .scripts
            .parents
            .get(index)
            .context("Missing background screen")?;
        let source = self
            .doc
            .screens
            .get(parked.screen)
            .context("Missing background source")?;
        ensure!(
            deifinu::render::resolve_screen(&self.doc, self.screen, text(&source["sourcePath"]))
                == Some(parked.screen)
                && parked.session.windows.get(&Vec::new()) == Some(&parked.screen),
            "Stale or unrelated background screen"
        );

        // Step on the UI thread, with no GUI callbacks or waits. Save the
        // foreground scene and input capture. Only tag values, diagnostics,
        // and run-wide budgets cross this boundary.
        let scene = take(&mut self.scene);
        let revision = self.scene_revision;
        let dirty = self.scene_dirty;
        let failed = self.failed_frame;
        let flash = self.flash.take();
        let phases = take(&mut self.phases);
        let previewing = take(&mut self.view.previewing);
        let last_update = self.view.last_update;
        let pressed = self.scripts.pressed.take();
        let key = self.scripts.key_press.take();
        self.swap_surface(active, index);
        self.scene_dirty = true;
        active.scene_revision = None;
        self.scripts.schedule.servicing = true;
        let result = self.step(active, ctx);
        self.scripts.schedule.servicing = false;
        self.swap_surface(active, index);
        self.scene = scene;
        self.scene_revision = revision;
        self.scene_dirty = dirty;
        self.failed_frame = failed;
        self.flash = flash;
        self.phases = phases;
        self.view.previewing = previewing;
        self.view.last_update = last_update;
        self.scripts.pressed = pressed;
        self.scripts.key_press = key;
        if active.scene_revision.is_none() {
            self.invalidate();
        }
        result?;
        self.scripts.schedule.owner = self.scripts.parents[index].owner(index)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests;
