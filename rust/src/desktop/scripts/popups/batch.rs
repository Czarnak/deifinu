//! Preflight every destination and popup identity before admitting a report.
//! Queued actions contain host-resolved screen indices. No operation can
//! choose an arbitrary paused worker, session, or device.
use super::*;
use protocol::Navigation;

#[derive(Default)]
pub(in crate::scripts) struct Batch {
    actions: VecDeque<Action>,
    depth: u16,
    startup: bool,
}

type PopupPlan = (VecDeque<Action>, Option<(String, usize)>);

enum Action {
    Open(Popup, usize),
    Close(String),
    Navigate(Transition),
    Redirect(Transition),
    Focus(Address),
}

impl Scripts {
    /// Only uninterrupted siblings from one invocation and one qualified
    /// parent can exchange foreground ownership or retire one another.
    pub(in crate::scripts) fn siblings(&self) -> impl Iterator<Item = (usize, &Popup)> {
        let active = self.popup.as_ref().map(|(_, p)| p);
        self.parents
            .iter()
            .enumerate()
            .rev()
            .map_while(move |(i, parent)| {
                let (_, popup) = parent.popup.as_ref()?;
                active?.sibling(popup).then_some((i, popup))
            })
    }
}

impl Batch {
    pub(in crate::scripts) fn is_empty(&self) -> bool {
        self.actions.is_empty()
    }

    pub(in crate::scripts) fn prepare(
        desk: &Desk,
        binding: &Binding,
        window: &Route,
        change: Option<WindowChange>,
        navigation: Vec<Navigation>,
        focus: Option<&str>,
        depth: u16,
    ) -> Result<Self> {
        if navigation.is_empty() && focus.is_none() && change.is_none() {
            return Ok(Self::default());
        }
        ensure!(
            desk.scripts.navigation.is_empty(),
            "A popup transition is already in progress"
        );
        ensure!(
            depth <= MAX_DEPTH && navigation.len() <= 64,
            "Too many navigation requests"
        );
        ensure!(
            change.is_none() || navigation.is_empty(),
            "Conflicting window assignments"
        );
        let mut batch = Self {
            depth,
            ..Self::default()
        };
        let mut branch = desk.scripts.branch();
        let mut destination = None;
        let mut window_change = change;
        let mut redirect = false;
        let mut popups = Vec::new();
        // Replacing a popup twice in one batch must retire the original
        // mount even if the final target is the original screen.
        let mut changed_screen = false;
        for event in navigation {
            if let Navigation::Change {
                screen,
                window: path,
            } = event
            {
                ensure!(
                    screen.len() <= 1024
                        && path.len() <= 1024
                        && popups.is_empty()
                        && window_change.is_none(),
                    "Conflicting navigation requests"
                );
                let target = scope::target(&desk.doc, binding.screen, &screen)?;
                let path = path.replace('\\', "/");
                let root = matches!(path.as_str(), "" | "//");
                if root || matches!(path.as_str(), "~" | "~/") || (path == "." && window.is_empty())
                {
                    let is_redirect = root && desk.scripts.popup.is_some();
                    ensure!(
                        destination.is_none() || is_redirect == redirect,
                        "Mixed screen surfaces"
                    );
                    redirect = is_redirect;
                    if redirect {
                        ensure!(!desk.scripts.parents.is_empty(), "Missing popup caller");
                        branch.clear();
                    }
                    changed_screen |= target != desk.screen;
                    destination = Some(target);
                } else {
                    ensure!(destination.is_none(), "Conflicting window requests");
                    let path = local_path(&path, &branch)?;
                    window_change = Some(placements::window_change(desk, window, &path, target)?);
                }
            } else {
                popups.push(event);
            }
        }

        if !redirect && !changed_screen {
            destination = None;
        }
        let mut popup_ops = VecDeque::new();
        if !popups.is_empty() {
            ensure!(
                window_change.is_none()
                    && (destination.is_none()
                        || (redirect && matches!(popups.as_slice(), [Navigation::Close(_)]))),
                "Conflicting navigation requests"
            );
            let (ops, remaining) = Self::popup_plan(desk, binding, window, popups)?;
            if redirect {
                ensure!(
                    matches!(ops.front(),Some(Action::Close(path)) if *path == desk.scripts.branch()),
                    "Root navigation may only dismiss its caller"
                );
            } else if let Some((path, index)) = remaining {
                branch = path;
                destination = Some(index);
            }
            popup_ops = ops;
        }

        let changing = changed_screen || window_change.is_some() || redirect;
        let mut address = if let Some(path) = focus {
            ensure!(
                path.len() <= 1024 && !path.chars().any(char::is_control),
                "Invalid focus path"
            );
            let name = local_path(path, &branch)?;
            if let Some(change) = &window_change {
                Some(change.focus(desk, window, &name)?)
            } else if let Some(index) = destination {
                let mut overlays = Overlays::default();
                if branch.is_empty()
                    && let Some(values) = desk.scripts.instance_inputs.get(&index)
                {
                    overlays.locals.clone_from(values);
                }
                let scene = desk.simulation().scene_at(
                    &desk.doc.screens[index],
                    &overlays,
                    None,
                    desk.flash_phases(),
                )?;
                Some(placements::object_path(&scene, &vec![], &name)?)
            } else {
                Some(placements::object_path(
                    &desk.scene,
                    &binding.address(window).route,
                    &name,
                )?)
            }
        } else {
            None
        };
        if changing {
            let transition = Transition {
                resume: false,
                target: destination.unwrap_or(desk.screen),
                window: window_change,
                focus: address.take(),
                depth,
            };
            batch.actions.push_back(if redirect {
                Action::Redirect(transition)
            } else {
                Action::Navigate(transition)
            });
        }
        batch.actions.extend(popup_ops);
        if let Some(address) = address {
            batch.actions.push_back(Action::Focus(address));
        }
        Ok(batch)
    }

    fn popup_plan(
        desk: &Desk,
        binding: &Binding,
        window: &Route,
        events: Vec<Navigation>,
    ) -> Result<PopupPlan> {
        let scripts = &desk.scripts;
        let caller = scripts.branch();
        let group = scripts
            .popup_sequence
            .checked_add(1)
            .context("Popup sequence exhausted")?;
        let mut mounted: Vec<_> = scripts
            .parents
            .iter()
            .map(|p| {
                (
                    p.popup
                        .as_ref()
                        .map_or_else(String::new, |(_, shell)| shell.path()),
                    p.target(),
                )
            })
            .collect();
        mounted.push((caller.clone(), desk.screen));
        let mut actions = VecDeque::new();
        for event in events {
            let close = match event {
                Navigation::Popup(mut popup) => {
                    desk.validate_popup(&mut popup, window)?;
                    ensure!(popup.screen.len() <= 1024, "Invalid popup target");
                    let index = scope::target(&desk.doc, binding.screen, &popup.screen)?;
                    let path = popup.path();
                    if !mounted.iter().any(|(key, _)| key == &path) {
                        ensure!(
                            mounted.iter().any(|(key, _)| key == &caller),
                            "Popup opener would no longer be mounted"
                        );
                        desk.validate_parent(&popup)?;
                        ensure!(
                            mounted.len() <= MAX_POPUPS,
                            "Maximum popup depth is {MAX_POPUPS}"
                        );
                        mounted.push((path, index));
                        popup.group = group;
                        actions.push_back(Action::Open(popup, index));
                        continue;
                    }
                    ensure!(
                        path == caller
                            || scripts.siblings().any(|(_, p)| p.path() == path)
                            || actions
                                .iter()
                                .any(|op| matches!(op,Action::Open(p,_) if p.path()==path)),
                        "A suspended popup cannot be targeted"
                    );
                    if !popup.toggle {
                        continue;
                    }
                    path
                }
                Navigation::Close(path) => {
                    ensure!(!path.is_empty(), "Missing popup path");
                    if scripts.popup.as_ref().is_some_and(|(_, p)| p.name == path) {
                        caller.clone()
                    } else {
                        desk.popup_path(&path, window)?
                    }
                }
                Navigation::Change { .. } => unreachable!(),
            };
            let position = mounted
                .iter()
                .position(|(key, _)| key == &close && !key.is_empty())
                .context("Popup name mismatch")?;
            mounted.remove(position);
            if let Some(i) = actions
                .iter()
                .position(|op| matches!(op,Action::Open(p,_) if p.path()==close))
            {
                // A never-published popup has no lifecycle or timer owners.
                actions.remove(i);
            } else {
                ensure!(
                    close == caller || scripts.siblings().any(|(_, p)| p.path() == close),
                    "A suspended popup cannot be targeted"
                );
                ensure!(
                    !actions.iter().any(|a| matches!(a, Action::Open(..))),
                    "Close mounted popups before opening a new branch"
                );
                actions.push_back(Action::Close(close));
            }
        }
        // A newly published target must resolve to an operable same-device
        // root. Check each surviving destination only once (at most four).
        let mut verified = BTreeSet::new();
        for action in &actions {
            if let Action::Open(_, index) = action
                && verified.insert(*index)
            {
                let scene = desk.simulation().scene_at(
                    &desk.doc.screens[*index],
                    &Overlays::default(),
                    None,
                    desk.flash_phases(),
                )?;
                ensure!(
                    scene.screens.get(&Vec::new()) == Some(index),
                    "Popup target is unavailable or restricted"
                );
            }
        }
        let top = mounted.pop().context("Missing root display")?;
        let changed = top.0 != caller || actions.iter().any(|a| matches!(a, Action::Open(..)));
        Ok((actions, changed.then_some(top)))
    }
}

impl Desk {
    fn promote_sibling(&mut self, s: &mut Session, path: &str, depth: u16) -> Result<()> {
        ensure!(s.pending.is_none() && s.leaving.is_none(), "Popup is busy");
        let index = self
            .scripts
            .siblings()
            .find_map(|(i, p)| (p.path() == path).then_some(i))
            .context("Popup is not an available sibling")?;
        let target = self.scripts.parents.remove(index);
        let current = self.suspend_surface(s);
        self.scripts.parents.push(current);
        self.restore_surface(s, target, depth)?;
        self.sync_windows(s)
    }

    pub(in crate::scripts) fn select_popup(&mut self, path: &str) {
        if !self.scripts.navigation.is_empty()
            || !self.scripts.siblings().any(|(_, p)| p.path() == path)
        {
            return;
        }
        if let Some(mut s) = self.scripts.active.take() {
            if s.pending.is_some() || s.leaving.is_some() || !s.queue.is_empty() {
                self.scripts.active = Some(s);
                return;
            }
            match self.promote_sibling(&mut s, path, 1) {
                Ok(()) => self.scripts.active = Some(s),
                Err(e) => self.script_failure(e),
            }
        }
    }

    pub(in crate::scripts) fn advance_navigation(&mut self, s: &mut Session) -> Result<()> {
        while s.pending.is_none() && s.leaving.is_none() {
            let batch = &mut self.scripts.navigation;
            if batch.startup && !s.queue.is_empty() {
                break;
            }
            let Some(action) = batch.actions.pop_front() else {
                break;
            };
            let depth = batch.depth;
            batch.startup = false;
            match action {
                Action::Open(popup, index) => {
                    self.open_popup(s, popup, index, depth, None)?;
                    self.scripts.navigation.startup = true;
                }
                Action::Close(path) => {
                    if self.scripts.branch() != path {
                        self.promote_sibling(s, &path, depth)?;
                    }
                    let (target, _) = self.scripts.popup.as_ref().context("Missing popup")?;
                    self.leave_screen(s, Transition::resume(*target, depth))?;
                }
                Action::Navigate(next) => self.leave_screen(s, next)?,
                Action::Redirect(next) => self.scripts.redirect_root(next)?,
                Action::Focus(address) => self.focus_script_item(s, address, depth)?,
            }
        }
        Ok(())
    }
}
