//! A binding describes source. A mounted binding also identifies the *one*
//! screen window and faceplate placement that owns its queue and JS state.
use super::*;
use deifinu::render::resolve_screen;
use protocol::Property;

pub(super) struct Mounted {
    pub index: usize,
    pub window: Route,
    pub address: Address,
}

impl Mounted {
    /// A property script may reveal a hidden item, but the placement that
    /// owns it must itself be mounted and enabled in the current scene.
    pub(super) fn live(&self, scene: &Scene) -> bool {
        if !scene.screens.contains_key(&self.window) {
            return false;
        }
        if self.address.route.len() == self.window.len() {
            return true;
        }
        let (step, parent) = self.address.route.split_last().unwrap();
        let host = Address {
            route: parent.to_vec(),
            id: step.item_id.clone(),
        };
        scene
            .find(&host)
            .is_some_and(|h| h.operable && h.kind == "HmiFaceplateContainer")
    }
}

pub(super) struct WindowChange {
    pub host: Address,
    pub target: usize,
}

impl WindowChange {
    // Update the addressed window only. A different item, including one in
    // a currently hidden branch, can have the same display name.
    fn apply(&self, doc: &Document, owner: usize, overlays: &mut Overlays) {
        let target = &doc.screens[self.target];
        let name = text(&target["name"]);
        let reference = if resolve_screen(doc, owner, name) == Some(self.target) {
            name
        } else {
            text(&target["sourcePath"])
        };
        overlays
            .properties
            .entry(self.host.clone())
            .or_insert_with(|| json!({}))["Screen"] = json!(reference);
    }

    pub(super) fn focus(&self, desk: &Desk, origin: &Route, path: &str) -> Result<Address> {
        // Resolve combined navigation and focus before admitting either.
        let mut overlays = desk.scripts.overlays.clone();
        let owner = desk
            .scene
            .screens
            .get(&self.host.route)
            .context("Unknown window owner")?;
        self.apply(&desk.doc, *owner, &mut overlays);
        let root = scope::screen(desk, &vec![], desk.screen);
        let scene = desk.simulation().scene(root, &overlays)?;
        let mut from = origin.clone();
        if self.contains(&from) {
            from.truncate(self.host.route.len() + 1);
            from.last_mut().unwrap().target_path =
                text(&desk.doc.screens[self.target]["sourcePath"]).to_owned();
        }
        object_path(&scene, &from, path)
    }

    fn contains(&self, path: &Route) -> bool {
        path.starts_with(&self.host.route)
            && path
                .get(self.host.route.len())
                .is_some_and(|s| s.item_id == self.host.id)
    }
}

/// UI object paths start at the calling placement. A slash or tilde starts
/// at the root. Intermediate names must identify mounted, operable windows.
pub(super) fn object_path(scene: &Scene, origin: &Route, path: &str) -> Result<Address> {
    let path = path.replace('\\', "/");
    let mut route = if path.starts_with('/') || path.starts_with("~/") {
        vec![]
    } else {
        origin.clone()
    };
    let mut parts = path
        .strip_prefix("~/")
        .unwrap_or(&path)
        .split('/')
        .filter(|s| !s.is_empty() && *s != ".")
        .peekable();
    while let Some(part) = parts.next() {
        if part == ".." {
            route
                .pop()
                .context("Object path leaves the current screen tree")?;
            continue;
        }
        let mut matches = scene
            .items
            .iter()
            .filter(|h| h.address.route == route && h.name == part);
        let hit = matches.next().context("Object path does not resolve")?;
        ensure!(
            matches.next().is_none()
                && scene.find(&hit.address).is_some()
                && hit.operable
                && hit.interaction_target(),
            "Ambiguous or inoperable object"
        );
        if parts.peek().is_none() {
            return Ok(hit.address.clone());
        }
        ensure!(
            hit.kind == "HmiScreenWindow",
            "Expected a screen window in object path"
        );
        route = scene
            .screens
            .keys()
            .find(|r| {
                r.len() == route.len() + 1
                    && r.starts_with(&route)
                    && r.last().is_some_and(|s| s.item_id == hit.address.id)
            })
            .context("Window has no mounted screen")?
            .clone();
    }
    anyhow::bail!("Incomplete object path")
}

pub(super) fn window_change(
    desk: &Desk,
    origin: &Route,
    path: &str,
    target: usize,
) -> Result<WindowChange> {
    let host = if path == "." {
        let (step, parent) = origin.split_last().context("No containing screen window")?;
        Address {
            route: parent.to_vec(),
            id: step.item_id.clone(),
        }
    } else {
        object_path(&desk.scene, origin, path)?
    };
    let hit = desk.scene.find(&host).context("Unknown window")?;
    ensure!(
        hit.operable && hit.kind == "HmiScreenWindow",
        "Target is not an operable screen window"
    );
    let target_path = text(&desk.doc.screens[target]["sourcePath"]);
    ensure!(
        host.route.len() < 8
            && target != desk.screen
            && !host.route.iter().any(|s| s.target_path == target_path),
        "Cyclic or too deeply nested window target"
    );
    let owner = desk
        .scene
        .screens
        .get(&host.route)
        .context("Invalid window owner")?;
    ensure!(
        resolve_screen(&desk.doc, *owner, target_path) == Some(target),
        "Target is outside the window device"
    );
    Ok(WindowChange { host, target })
}

pub(super) fn local_address(
    doc: &Document,
    b: &Binding,
    window: &Route,
    name: &str,
) -> Option<Address> {
    let (path, id, _, _) = plate::local(doc, b, name)?;
    let mut route = window.clone();
    route.extend(path);
    Some(Address { route, id })
}

/// Implicit simulator zero is readable, but does not prime a named trigger.
/// An interface alias uses the declaration in the owning ancestor, which can
/// differ from both the handler's module and its local spelling.
fn has_local_start(doc: &Document, binding: &Binding, name: &str, address: &Address) -> bool {
    let Some((_, index)) = binding
        .faceplate
        .as_ref()
        .and_then(|fp| fp.locals.get(name))
    else {
        return false;
    };
    address
        .route
        .last()
        .and_then(|step| doc.definitions.get(&step.target_path))
        .and_then(|def| def["localTags"].get(*index))
        .is_some_and(|tag| !tag["startValue"].is_null() || !tag["initialValue"].is_null())
}

impl Session {
    pub(super) fn attach(
        &mut self,
        doc: &Document,
        catalog: &Catalog,
        inputs: &Values,
        screen: usize,
        window: &Route,
        depth: u16,
    ) -> Result<()> {
        self.windows.insert(window.clone(), screen);
        let root = *self.windows.get(&[][..]).context("Missing root screen")?;
        for (index, b) in catalog
            .bindings
            .iter()
            .enumerate()
            .filter(|(_, b)| b.screen == screen)
        {
            ensure!(
                self.instances.len() < 16_384,
                "Too many active script bindings"
            );
            // Root IDs stay stable across screen changes. Child IDs are never
            // reused while a late worker reply could still refer to one.
            let i = if window.is_empty() {
                index
            } else {
                let next = self.next_instance;
                self.next_instance += 1;
                next
            };
            self.instances.insert(
                i,
                Mounted {
                    index,
                    window: window.clone(),
                    address: b.address(window),
                },
            );
            if self
                .failures
                .get(&(root, index))
                .is_some_and(|failed| failed.contains(window))
            {
                self.disabled.insert(i);
                continue;
            }
            match &b.trigger {
                Trigger::Event(e) if e != "Loaded" => continue,
                Trigger::Cyclic(_, ms) => {
                    self.deadlines
                        .insert(i, Instant::now() + Duration::from_millis(*ms));
                    continue;
                }
                Trigger::Tags(_, tags) => {
                    let mut configured = false;
                    for name in tags {
                        if let Some(tag) = scope::tag_name(b, name) {
                            let system = matches!(tag, "@UserName" | "@CurrentLanguage");
                            if system
                                || self.types.contains_key(tag)
                                || b.faceplate.is_none() && self.records.contains(tag)
                            {
                                self.watched.entry(i).or_default().insert(tag.to_owned());
                                configured |=
                                    system || inputs.contains_key(tag) || self.ready.contains(tag);
                            }
                        } else if let Some(address) = local_address(doc, b, window, name) {
                            configured |= self
                                .local_inputs
                                .get(&address.route)
                                .is_some_and(|tags| tags.contains(&address.id))
                                || has_local_start(doc, b, name, &address);
                            self.local_reads
                                .entry(i)
                                .or_default()
                                .insert(address, name.clone());
                        }
                    }
                    if !configured {
                        continue;
                    }
                }
                _ => {}
            }
            self.enqueue(i, depth, vec![], None)?;
        }
        Ok(())
    }

    pub(super) fn changed_local(
        &mut self,
        address: &Address,
        depth: u16,
        except: Option<usize>,
    ) -> Result<()> {
        let updates = self
            .local_reads
            .iter()
            .filter(|(i, _)| Some(**i) != except)
            .filter_map(|(&i, m)| m.get(address).map(|name| (i, name.clone())))
            .collect::<Vec<_>>();
        for (i, name) in updates {
            self.enqueue(i, depth + 1, vec![], Some(&name))?;
        }
        Ok(())
    }

    /// Keep a manual write until its own regular binding produces a
    /// different, usable value. The first sample sets the baseline, even
    /// when a script changed the tag and the property in the same report.
    fn release_changed(&mut self, scene: &Scene, overlays: &mut Overlays) -> bool {
        let mut changed = false;
        for (address, inputs) in &scene.binding_inputs {
            let Some(writes) = overlays
                .properties
                .get_mut(address)
                .and_then(Value::as_object_mut)
            else {
                continue;
            };
            let prior = self.manual_inputs.entry(address.clone()).or_default();
            for (key, value) in inputs {
                if !scope::valid_property(key, value) {
                    // A missing tag, unsupported converter or invalid value
                    // cannot displace a valid write. Remember resolution was
                    // lost so the next valid sample can take over.
                    prior.insert(key.clone(), Value::Null);
                } else if prior
                    .get(key)
                    .is_some_and(|old| !scope::equivalent(old, value))
                {
                    changed |= writes.remove(key).is_some();
                    prior.remove(key);
                } else {
                    prior.entry(key.clone()).or_insert_with(|| value.clone());
                }
            }
            if writes.is_empty() {
                overlays.properties.remove(address);
            }
            if prior.is_empty() {
                self.manual_inputs.remove(address);
            }
        }
        changed
    }

    fn detach(&mut self, route: &Route) {
        self.windows.remove(route);
        self.manual_inputs
            .retain(|a, _| !a.route.starts_with(route));
        self.instances.retain(|_, slot| slot.window != *route);
        self.queue.retain(|r| self.instances.contains_key(&r.index));
        self.deadlines.retain(|i, _| self.instances.contains_key(i));
        self.disabled.retain(|i| self.instances.contains_key(i));
        self.timers
            .retain(|_, t| self.instances.contains_key(&t.owner));
        self.watched.retain(|i, _| self.instances.contains_key(i));
        self.local_reads
            .retain(|i, _| self.instances.contains_key(i));
        self.contexts.retain(|(_, path), id| {
            if path.starts_with(route) {
                self.retired.push(*id);
                false
            } else {
                true
            }
        });
    }
}

impl Desk {
    pub(super) fn sync_windows(&mut self, s: &mut Session) -> Result<()> {
        // The script session is taken out of Desk while stepping and
        // mounting, so operating() alone cannot distinguish this call.
        self.refresh_scene_for(false)?;
        if s.scene_revision == Some(self.scene_revision) {
            return Ok(());
        }
        while s.release_changed(&self.scene, &mut self.scripts.overlays) {
            // Removing a visibility write can reveal more masked bindings
            // inside a group. Each pass removes at least one write and
            // cannot add any. Finish before dispatching lifecycle events.
            self.invalidate();
            self.refresh_scene_for(false)?;
        }
        s.scene_revision = Some(self.scene_revision);
        let gone = s
            .windows
            .keys()
            .filter(|r| !r.is_empty() && !self.scene.screens.contains_key(*r))
            .cloned()
            .collect::<Vec<_>>();
        for route in gone {
            s.detach(&route);
            let overlays = &mut self.scripts.overlays;
            overlays.screens.remove(&route);
            overlays
                .properties
                .retain(|a, _| !a.route.starts_with(&route));
            overlays.locals.retain(|r, _| !r.starts_with(&route));
            if self.scripts.popup.is_none()
                && let Some(initial) = self.scripts.instance_inputs.get(&self.screen)
            {
                for (owner, values) in initial.iter().filter(|(r, _)| r.starts_with(&route)) {
                    overlays.locals.insert(owner.clone(), values.clone());
                }
            }
            if self
                .scripts
                .focused
                .as_ref()
                .is_some_and(|a| a.route.starts_with(&route))
            {
                self.scripts.focused = None;
                self.scripts.key_press = None;
            }
            if self
                .scripts
                .pressed
                .as_ref()
                .is_some_and(|p| p.id.route.starts_with(&route))
            {
                self.scripts.pressed = None;
            }
        }
        for (route, &index) in &self.scene.screens {
            if route.is_empty() || s.windows.contains_key(route) {
                continue;
            }
            let owner = catalog::device(text(&self.doc.screens[index]["sourcePath"]), "screens");
            ensure!(
                owner.is_some()
                    && owner
                        == catalog::device(
                            text(&self.doc.screens[self.screen]["sourcePath"]),
                            "screens"
                        ),
                "Screen window crosses a device boundary"
            );
            s.attach(
                &self.doc,
                &self.scripts.catalog,
                &self.inputs,
                index,
                route,
                s.next_depth,
            )?;
        }
        self.observe_switches(s)?;
        s.next_depth = 1;
        Ok(())
    }

    pub(super) fn patch_screen(&mut self, window: &Route, screen: usize, writes: Vec<Property>) {
        let view = if window.is_empty() {
            self.scripts
                .preview
                .get_or_insert_with(|| self.doc.screens[screen].clone())
        } else {
            self.scripts
                .overlays
                .screens
                .entry(window.clone())
                .or_insert_with(|| self.doc.screens[screen].clone())
        };
        scope::apply_properties(view, writes, window, &mut self.scripts.overlays.properties);
        self.invalidate();
    }

    pub(super) fn focus_script_item(
        &mut self,
        session: &mut Session,
        address: Address,
        depth: u16,
    ) -> Result<()> {
        self.sync_windows(session)?;
        if !self
            .scene
            .find(&address)
            .is_some_and(|hit| hit.operable && hit.interaction_target())
        {
            return Ok(());
        }
        if self.scripts.focused.as_ref() != Some(&address) {
            if let Some((id, _, args)) = self.scripts.key_press.take()
                && self.scene.find(&id).is_some_and(|hit| hit.operable)
            {
                session.dispatch(&self.scripts.catalog, &id, "Up", args, depth)?;
            }
            if let Some(old) = &self.scripts.focused
                && self.scene.find(old).is_some_and(|hit| hit.operable)
            {
                session.dispatch(&self.scripts.catalog, old, "Deactivated", vec![], depth)?;
            }
            session.dispatch(&self.scripts.catalog, &address, "Activated", vec![], depth)?;
        }
        self.select_address(address.clone());
        self.scripts.focused = Some(address);
        self.scripts.request_focus = true;
        Ok(())
    }

    pub(super) fn enter_screen(&mut self, s: &mut Session, next: Transition) -> Result<()> {
        ensure!(
            next.depth <= MAX_DEPTH,
            "Exceeded the 256-call trigger limit"
        );
        if next.resume {
            self.resume_parent(s, next.depth)?;
            if s.leaving.is_some() {
                return Ok(());
            }
        } else if let Some(change) = next.window {
            let item = self
                .scene
                .find(&change.host)
                .context("Window is no longer available")?;
            ensure!(
                item.operable && item.kind == "HmiScreenWindow",
                "Inoperable screen window"
            );
            let owner = s
                .windows
                .get(&change.host.route)
                .context("Window owner retired")?;
            change.apply(&self.doc, *owner, &mut self.scripts.overlays);
            self.invalidate();
            s.next_depth = next.depth;
        } else {
            self.switch_screen(next.target);
            s.mount(
                &self.doc,
                next.target,
                &self.scripts.catalog,
                &self.inputs,
                &self.scripts.overlays.locals,
                next.depth,
            )?;
        }
        self.sync_windows(s)?;
        if let Some(address) = next.focus
            && self.scene.find(&address).is_some_and(|h| h.operable)
        {
            self.focus_script_item(s, address, next.depth)?;
        }
        Ok(())
    }

    pub(super) fn leave_screen(&mut self, s: &mut Session, next: Transition) -> Result<()> {
        // Only a manually selected root can supersede an in-flight transition.
        if s.leaving.is_some() {
            s.leaving = Some(next);
            return Ok(());
        }
        if let Some(change) = &next.window
            && s.windows.iter().any(|(path, &screen)| {
                path.len() == change.host.route.len() + 1
                    && change.contains(path)
                    && screen == change.target
            })
        {
            if let Some(address) = next.focus {
                self.focus_script_item(s, address, next.depth)?;
            }
            return Ok(());
        }
        // Unload descendants before parents while their old snapshots and
        // module state are still available. Inspect always cancels immediately.
        let mut outgoing = vec![];
        for (&slot, owner) in &s.instances {
            let b = &self.scripts.catalog.bindings[owner.index];
            if !s.disabled.contains(&slot)
                && matches!(&b.trigger, Trigger::Event(e) if e=="Unloaded")
                && next
                    .window
                    .as_ref()
                    .is_none_or(|w| w.contains(&owner.window))
                && b.faceplate.as_ref().map_or_else(
                    || self.doc.screens[b.screen]["root"]["id"] == b.item,
                    |fp| fp.root(),
                )
                && self.scene.find(&owner.address).is_some_and(|h| h.operable)
            {
                outgoing.push((owner.address.route.len(), slot));
            }
        }
        ensure!(
            outgoing.len() <= MAX_PENDING,
            "Too many pending unload handlers"
        );
        outgoing.sort_by_key(|(depth, _)| std::cmp::Reverse(*depth));
        if s.pending.take().is_some() {
            s.worker = None;
            s.contexts.clear();
            s.timers.clear();
        }
        s.unloading = outgoing.into_iter().map(|(_, i)| i).collect();
        s.leaving = Some(next);
        self.advance_transition(s)
    }

    pub(super) fn advance_transition(&mut self, s: &mut Session) -> Result<()> {
        while let Some(index) = s.unloading.pop_front() {
            let request = Request {
                index,
                depth: s.leaving.as_ref().unwrap().depth,
                args: vec![],
                timer: None,
                changes: Default::default(),
            };
            match s.start(self, request) {
                Ok(()) if s.pending.is_some() => return Ok(()),
                Ok(()) => continue,
                Err(e) => {
                    s.pending = None;
                    self.scripts.problem(format!("Cannot run Unloaded · {e:#}"));
                }
            }
        }
        if let Some(next) = s.leaving.take() {
            self.enter_screen(s, next)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use deifinu::render::Step;

    fn local_trigger(tag: Value) -> (Document, Catalog) {
        let mut doc = super::super::tests::demo().doc;
        let def = doc.definitions.values_mut().next().unwrap();
        def["localTags"].as_array_mut().unwrap().push(tag);
        let mut catalog = Catalog::read(&doc);
        catalog
            .bindings
            .retain(|b| b.item == "toggle-left" && b.faceplate.is_some());
        assert_eq!(catalog.bindings.len(), 1);
        catalog.bindings[0].trigger = Trigger::Tags("Text".into(), vec!["Private".into()]);
        (doc, catalog)
    }

    #[test]
    fn named_local_triggers_wait_for_input_unless_an_explicit_start_is_present() {
        for (tag, ready) in [
            (json!({"name":"Private","dataType":"Int"}), false),
            (
                json!({"name":"Private","dataType":"Int","startValue":null}),
                false,
            ),
            (
                json!({"name":"Private","dataType":"Int","startValue":0}),
                true,
            ),
            (
                json!({"name":"Private","dataType":"Bool","initialValue":false}),
                true,
            ),
        ] {
            let (doc, catalog) = local_trigger(tag);
            let mut session = Session::default();
            let device = Values::from([("Private".into(), json!(1))]);
            session
                .attach(&doc, &catalog, &device, 0, &vec![], 1)
                .unwrap();
            assert_eq!(session.queue.len(), usize::from(ready));
            if !ready {
                let owner = local_address(&doc, &catalog.bindings[0], &vec![], "Private").unwrap();
                session.changed_local(&owner, 1, None).unwrap();
                assert!(
                    session
                        .queue
                        .pop_front()
                        .unwrap()
                        .changes
                        .contains("Private")
                );
            }
        }
    }

    #[test]
    fn nested_alias_checks_the_parent_start_and_exact_window_scenario_address() {
        let (mut doc, mut catalog) = local_trigger(json!({"name":"Private","dataType":"Int"}));
        let binding = &mut catalog.bindings[0];
        let fp = binding.faceplate.as_mut().unwrap();
        let owner = fp.route[0].target_path.clone();
        let source = fp.locals.remove("Private").unwrap();
        fp.locals.insert("Alias".into(), source);
        fp.route.push(Step {
            item_id: "inner".into(),
            target_path: "child".into(),
        });
        binding.trigger = Trigger::Tags("Text".into(), vec!["Alias".into()]);
        binding.module = "child".into();
        doc.definitions.insert(
            "child".into(),
            json!({"localTags":[{"name":"Alias","dataType":"Int","startValue":2}]}),
        );
        let window = |id: &str| {
            vec![Step {
                item_id: id.into(),
                target_path: text(&doc.screens[0]["sourcePath"]).to_owned(),
            }]
        };
        let a = window("one");
        let b = window("two");
        let mut session = Session::default();
        let mut scenario_route = a.clone();
        scenario_route.push(fp.route[0].clone());
        let scenario =
            BTreeMap::from([(scenario_route, Values::from([("Private".into(), json!(0))]))]);
        session
            .mount(&doc, 1, &catalog, &Values::new(), &scenario, 1)
            .unwrap();
        for path in [&a, &b] {
            session
                .attach(&doc, &catalog, &Values::new(), 0, path, 1)
                .unwrap();
        }
        assert_eq!(session.queue.len(), 1);
        assert_eq!(session.instances[&session.queue[0].index].window, a);
        doc.definitions.get_mut(&owner).unwrap()["localTags"][source.1]["initialValue"] = json!(0);
        session
            .attach(&doc, &catalog, &Values::new(), 0, &window("three"), 1)
            .unwrap();
        assert_eq!(session.queue.len(), 2);
    }
}
