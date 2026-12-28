//! Inspect is the default. Run uses a reviewed, in-memory catalog and a
//! disposable worker. Only the UI thread can apply a validated report.
mod catalog;
mod diagnostics;
pub(crate) use catalog::device;
mod engine;
mod interface;
mod inventory;
mod local_inputs;
mod operator;
mod placements;
mod plate;
mod popups;
mod process;
mod protocol;
mod scenario;
mod scope;
#[cfg(test)]
mod tests;
mod ui;
pub(crate) mod writable;

use super::*;
use anyhow::ensure;
use catalog::{Binding, Catalog, Trigger};
use deifinu::render::Overlays;
use diagnostics::Origin;
use placements::{Mounted, WindowChange};
use protocol::{Popup, Report, Severity, Values};
use serde_json::json;
use std::collections::{BTreeSet, HashMap, HashSet};

pub use process::{ARG as WORKER_ARG, serve};

const MAX_DEPTH: u16 = 256;
const MAX_PENDING: usize = 1024;

#[derive(Default)]
pub(super) struct Scripts {
    operator: operator::Operator,
    catalog: Catalog,
    review: bool,
    review_source: Option<String>,
    inventory: inventory::Panel,
    active: Option<Session>,
    pub(super) preview: Option<Value>,
    pub(super) overlays: Overlays,
    instance_inputs: BTreeMap<usize, BTreeMap<Route, Values>>,
    instance_records: Vec<Value>,
    local_draft: Option<local_inputs::Draft>,
    trace: VecDeque<diagnostics::Entry>,
    problems: VecDeque<diagnostics::Entry>,
    trace_filter: diagnostics::Filter,
    problems_filter: diagnostics::Filter,
    popup: Option<(usize, Popup)>,
    parents: Vec<popups::Parent>,
    nonmodal: bool,
    schedule: popups::Schedule,
    backdrops: Option<popups::BackdropState>,
    navigation: popups::Batch,
    popup_sequence: u64,
    pressed: Option<ui::Press>,
    focused: Option<Address>,
    request_focus: bool,
    key_press: Option<(Address, egui::Key, Vec<Value>)>,
    user: String,
    roles: Vec<String>,
    explicit_user: bool,
    login: Option<(String, String)>,
    panel: Option<ui::Panel>,
}

#[derive(Default)]
struct Session {
    switches: BTreeMap<usize, bool>,
    queue: VecDeque<Request>,
    pending: Option<Pending>,
    leaving: Option<Transition>,
    dismiss: bool,
    unloading: VecDeque<usize>,
    local_inputs: BTreeMap<Route, BTreeSet<String>>,
    local_reads: BTreeMap<usize, BTreeMap<Address, String>>,
    worker: Option<process::Worker>,
    contexts: HashMap<(String, Route), usize>,
    retired: Vec<usize>,
    next_context: usize,
    instances: BTreeMap<usize, Mounted>,
    windows: BTreeMap<Route, usize>,
    next_instance: usize,
    scene_revision: Option<u64>,
    manual_inputs: BTreeMap<Address, Values>,
    next_depth: u16,
    ready: BTreeSet<String>,
    disabled: HashSet<usize>,
    // A runtime slot can be reused after root navigation. Remember failures
    // by their original root, catalog binding and window for this Run.
    failures: BTreeMap<(usize, usize), BTreeSet<Route>>,
    interruptions: VecDeque<Instant>,
    watched: BTreeMap<usize, BTreeSet<String>>,
    deadlines: BTreeMap<usize, Instant>,
    timers: BTreeMap<(usize, u32), Scheduled>,
    prefer_timer: bool,
    types: BTreeMap<String, String>,
    records: scope::Records,
}

#[derive(Clone)]
struct Scheduled {
    owner: usize,
    due: Instant,
    repeat: Option<Duration>,
}

struct Transition {
    resume: bool,
    target: usize,
    focus: Option<Address>,
    window: Option<WindowChange>,
    depth: u16,
}

struct Request {
    timer: Option<u32>,
    index: usize,
    depth: u16,
    args: Vec<Value>,
    changes: BTreeSet<String>,
}

struct Pending {
    context: usize,
    request: Request,
    tags: Values,
    writable: protocol::Writable,
    changed: BTreeSet<String>,
}

impl Session {
    fn dispatch(
        &mut self,
        catalog: &Catalog,
        address: &Address,
        event: &str,
        args: Vec<Value>,
        depth: u16,
    ) -> Result<()> {
        let mut matches = self.instances.iter().filter(|(_, slot)| {
            let b = &catalog.bindings[slot.index];
            slot.address == *address
                && !b.interface_event()
                && matches!(&b.trigger,Trigger::Event(name) if name==event)
        });
        if let Some((&index, _)) = matches.next()
            && matches.next().is_none()
        {
            self.enqueue(index, depth, args, None)?;
        }
        Ok(())
    }

    fn enqueue(
        &mut self,
        index: usize,
        depth: u16,
        args: Vec<Value>,
        change: Option<&str>,
    ) -> Result<()> {
        if self.leaving.is_some() || self.disabled.contains(&index) {
            return Ok(());
        }
        if let Some(name) = change
            && let Some(previous) = self
                .queue
                .iter_mut()
                .find(|r| r.index == index && r.timer.is_none())
        {
            previous.depth = previous.depth.max(depth);
            previous.changes.insert(name.to_owned());
            return Ok(());
        }
        ensure!(
            self.queue.len() < MAX_PENDING,
            "More than {MAX_PENDING} pending script calls. Returned to Inspect."
        );
        self.queue.push_back(Request {
            timer: None,
            index,
            depth,
            args,
            changes: change.into_iter().map(str::to_owned).collect(),
        });
        Ok(())
    }

    fn changed(&mut self, name: &str, depth: u16, except: Option<usize>) -> Result<()> {
        self.notify_tag(name, depth, except)?;
        let mut next = self.records.parent(name).map(str::to_owned);
        while let Some(parent) = next {
            self.ready.insert(parent.clone());
            self.notify_tag(&parent, depth, except)?;
            next = self.records.parent(&parent).map(str::to_owned);
        }
        Ok(())
    }

    fn notify_tag(&mut self, name: &str, depth: u16, except: Option<usize>) -> Result<()> {
        if let Some(pending) = self.pending.as_mut() {
            pending.changed.insert(name.into());
        }
        let targets = self
            .watched
            .iter()
            .filter(|(index, dependencies)| Some(**index) != except && dependencies.contains(name))
            .map(|(&i, _)| i)
            .collect::<Vec<_>>();
        for index in targets {
            self.enqueue(index, depth + 1, vec![], Some(name))?;
        }
        Ok(())
    }

    fn timers(&mut self, p: &Pending, timers: Vec<protocol::Timer>, reserved: usize) -> Result<()> {
        if timers.is_empty() {
            return Ok(());
        }
        ensure!(timers.len() <= 128, "Too many timer requests");
        let mut next = self.timers.clone();
        for timer in timers {
            ensure!(timer.id != 0, "Invalid timer ID");
            let key = (p.context, timer.id);
            if let Some(ms) = timer.delay {
                // Yield one UI tick even for zero-delay timers.
                let period = Duration::from_millis(u64::from(ms.max(10)));
                let schedule = Scheduled {
                    owner: p.request.index,
                    due: Instant::now() + period,
                    repeat: timer.repeat.then_some(period),
                };
                ensure!(next.insert(key, schedule).is_none(), "Duplicate timer ID");
            } else {
                next.remove(&key);
            }
        }
        ensure!(
            reserved + next.len() <= 256
                && next
                    .keys()
                    .filter(|(context, _)| *context == p.context)
                    .count()
                    <= 64,
            "Too many active timers"
        );
        self.timers = next;
        Ok(())
    }

    fn due_timer(&mut self, now: Instant, ctx: &egui::Context) -> Option<Request> {
        let (&key, schedule) = self.timers.iter().min_by_key(|(_, t)| t.due)?;
        if schedule.due > now {
            ctx.request_repaint_after(schedule.due - now);
            return None;
        }
        let index = schedule.owner;
        if let Some(repeat) = schedule.repeat {
            self.timers.get_mut(&key).unwrap().due = now + repeat;
        } else {
            self.timers.remove(&key);
        }
        Some(Request {
            index,
            depth: 1,
            args: vec![],
            changes: Default::default(),
            timer: Some(key.1),
        })
    }

    fn next_request(&mut self, now: Instant, ctx: &egui::Context) -> Option<Request> {
        // Alternate service when both sources are busy.
        let request = if self.prefer_timer {
            self.due_timer(now, ctx).or_else(|| self.queue.pop_front())
        } else {
            self.queue.pop_front().or_else(|| self.due_timer(now, ctx))
        }?;
        self.prefer_timer = request.timer.is_none();
        Some(request)
    }

    fn mount(
        &mut self,
        doc: &Document,
        screen: usize,
        catalog: &Catalog,
        inputs: &Values,
        locals: &BTreeMap<Route, Values>,
        depth: u16,
    ) -> Result<()> {
        *self = Self {
            failures: std::mem::take(&mut self.failures),
            interruptions: std::mem::take(&mut self.interruptions),
            ..Default::default()
        };
        let Some(s) = doc.screens.get(screen) else {
            return Ok(());
        };
        let tags = scope::TagScope::read(doc, s)?;
        self.types = tags.types;
        self.ready = tags.ready;
        self.records = tags.records;
        // A declared leaf start value does not configure its parent. A
        // supplied scenario or operator value does.
        for key in inputs.keys() {
            let mut cursor = key.as_str();
            while let Some(parent) = self.records.parent(cursor) {
                self.ready.insert(parent.to_owned());
                cursor = parent;
            }
        }
        for (route, values) in locals {
            self.local_inputs
                .insert(route.clone(), values.keys().cloned().collect());
        }
        self.next_instance = catalog.bindings.len();
        self.next_depth = depth;
        self.attach(doc, catalog, inputs, screen, &vec![], depth)
    }

    fn disable(&mut self, root: usize, index: usize) {
        if let Some(slot) = self.instances.get(&index) {
            self.disabled.insert(index);
            self.failures
                .entry((root, slot.index))
                .or_default()
                .insert(slot.window.clone());
        }
        self.queue.retain(|r| r.index != index);
        self.timers.retain(|_, t| t.owner != index);
    }

    fn start(&mut self, desk: &mut Desk, r: Request) -> Result<()> {
        let mounted = &self.instances[&r.index];
        let b = &desk.scripts.catalog.bindings[mounted.index];
        let mut call = match scope::snapshot_at(desk, b, &self.types, &mounted.window) {
            Ok(call) => call,
            Err(error) => {
                // Ineligible properties can be queued before an embedded group
                // is resolved. No worker call has started for this binding.
                let origin = Origin::from_call(desk, mounted, r.index, r.timer.is_some());
                self.disable(desk.screen, r.index);
                diagnostics::problem(
                    &mut desk.scripts.problems,
                    Some(origin),
                    Severity::Error,
                    format!("{} disabled until the next Run · {error:#}", b.function),
                );
                return Ok(());
            }
        };
        let key = (b.module.clone(), mounted.address.route.clone());
        call.retired = std::mem::take(&mut self.retired);
        if let std::collections::hash_map::Entry::Vacant(slot) = self.contexts.entry(key.clone()) {
            call.source = Some(
                desk.scripts
                    .catalog
                    .modules
                    .get(&b.module)
                    .context("Missing approved module")?
                    .clone(),
            );
            if b.faceplate.is_none() {
                call.globals = desk.scripts.catalog.globals(b.screen);
            }
            slot.insert(self.next_context);
            self.next_context += 1;
        }
        self.records.expose(&mut call);
        call.context = self.contexts[&key];
        call.timer = r.timer;
        call.args = r.args.clone();
        if let Trigger::Tags(_, names) = &b.trigger {
            for name in names {
                if let Some(value) = call.tags.get(name) {
                    call.samples.insert(
                        name.clone(),
                        json!({"Value":value,"HasChanged":r.changes.contains(scope::tag_name(b,name).unwrap_or(name))}),
                    );
                }
            }
        }
        if self.worker.is_none() {
            self.worker = Some(process::Worker::spawn()?);
        }
        self.pending = Some(Pending {
            context: call.context,
            request: r,
            tags: call.tags.clone(),
            writable: call.writable.clone(),
            changed: BTreeSet::new(),
        });
        self.worker.as_ref().unwrap().start(call)
    }
}

impl Scripts {
    pub(super) fn running(&self) -> bool {
        self.active.is_some()
    }

    pub(super) fn install(doc: &Document) -> Self {
        let catalog = Catalog::read(doc);
        let mut problems = VecDeque::new();
        for message in catalog.problems.iter().take(2000) {
            diagnostics::problem(&mut problems, None, Severity::Error, message.clone());
        }
        Self {
            catalog,
            problems,
            ..Default::default()
        }
    }

    fn problem(&mut self, message: String) {
        diagnostics::problem(&mut self.problems, None, Severity::Error, message);
    }
}

impl Desk {
    pub(super) fn stop_scripts(&mut self) {
        if self.scripts.active.take().is_some() || self.scripts.operator.manual {
            self.status = "Inspect".into();
        }
        if let Some(parent) = self.scripts.root_surface() {
            self.switch_screen(parent.target());
        }
        self.scripts.parents.clear();
        self.scripts.backdrops = None;
        self.scripts.nonmodal = false;
        self.scripts.schedule = Default::default();
        self.scripts.navigation = Default::default();
        self.scripts.operator.manual = false;
        self.scripts.review = false;
        self.scripts.pressed = None;
        self.scripts.focused = None;
        self.scripts.request_focus = false;
        self.scripts.key_press = None;
        self.scripts.login = None;
        self.scripts.popup = None;
        self.scripts.preview = None;
        self.scripts.reset_overlays(self.screen);
        self.invalidate();
    }

    fn script_failure(&mut self, e: anyhow::Error) {
        self.stop_scripts();
        self.scripts.problem(format!("{e:#}"));
        self.status = "Inspect · Script stopped".into();
    }

    fn allow_scripts(&mut self) -> Result<()> {
        ensure!(
            self.scripts.review
                && self.edit.is_none()
                && !self.editing()
                && !self.workspace_modal(),
            "Review the current scripts before running"
        );
        ensure!(
            !self.scripts.catalog.bindings.is_empty(),
            "No runnable handlers"
        );
        // Project saves and all document replacements discard this dialog.
        // Confirm even an in-memory change did not invalidate the review.
        let current = Catalog::read(&self.doc);
        ensure!(
            current.digest == self.scripts.catalog.digest,
            "Scripts or bindings changed during review"
        );
        let nonmodal = self.scripts.nonmodal;
        let background = nonmodal && self.scripts.schedule.enabled;
        self.stop_scripts();
        let mut session = Session::default();
        session.mount(
            &self.doc,
            self.screen,
            &self.scripts.catalog,
            &self.inputs,
            &self.scripts.overlays.locals,
            1,
        )?;
        self.sync_windows(&mut session)?;
        self.scripts.active = Some(session);
        self.scripts.nonmodal = nonmodal;
        self.scripts.schedule.enabled = background;
        self.status = "Run · Offline simulation".into();
        Ok(())
    }

    pub(super) fn mount_scripts(&mut self, depth: u16) {
        self.scripts.preview = None;
        self.scripts.reset_overlays(self.screen);
        self.scripts.pressed = None;
        self.scripts.focused = None;
        self.scripts.request_focus = false;
        self.scripts.key_press = None;
        if self.scripts.active.is_some() {
            self.scripts.navigation = Default::default();
        }
        if let Some(session) = &mut self.scripts.active
            && let Err(e) = session.mount(
                &self.doc,
                self.screen,
                &self.scripts.catalog,
                &self.inputs,
                &self.scripts.overlays.locals,
                depth,
            )
        {
            self.script_failure(e);
        }
    }

    pub(super) fn tag_changed(&mut self, name: &str) {
        if let Some(s) = &mut self.scripts.active
            && let Err(e) = s
                .changed(name, 0, None)
                .and_then(|_| self.scripts.notify_background(name, 0))
        {
            self.script_failure(e);
        }
    }

    pub(super) fn fire_at(&mut self, address: &Address, event: &str, args: Vec<Value>) {
        if !self.scripts.running()
            || !self.scripts.navigation.is_empty()
            || !self.scene.find(address).is_some_and(|hit| hit.operable)
        {
            return;
        }
        let Some(session) = &mut self.scripts.active else {
            return;
        };
        if let Err(e) = session.dispatch(&self.scripts.catalog, address, event, args, 1) {
            self.script_failure(e);
        }
    }

    /// The original synthetic demo tests name the outer container. Never
    /// translate ambiguous owner IDs or use this shortcut for canvas input.
    #[cfg(test)]
    fn fire(&mut self, id: &str, event: &str, args: Vec<Value>) {
        let mut targets = self.scripts.catalog.bindings.iter().filter(|b| {
            b.screen == self.screen
                && b.item == id
                && !b.interface_event()
                && matches!(&b.trigger,Trigger::Event(e) if e==event)
        });
        if let Some(b) = targets.next()
            && targets.next().is_none()
        {
            self.fire_at(&b.address(&vec![]), event, args);
        }
    }

    fn replay(&mut self, session: &mut Session, p: Pending, mut report: Report) -> Result<()> {
        let index = p.request.index;
        let depth = p.request.depth;
        let slot = &session.instances[&index];
        let b = &self.scripts.catalog.bindings[slot.index];
        let window = slot.window.clone();
        if self.scripts.schedule.servicing {
            ensure!(
                report.navigation.is_empty()
                    && report.focus.is_none()
                    && report.language.is_none()
                    && !report.login
                    && !report.logoff
                    && !report.properties.iter().any(|p| p.property == "Screen"),
                "Background scripts cannot navigate, change focus, language or login"
            );
        }
        let effects = scope::validate_at(self, &p, b, &session.types, &mut report, &window)?;
        ensure!(
            !self.scripts.schedule.servicing || effects.navigation.is_empty(),
            "Background scripts cannot change screen windows"
        );
        if session.leaving.is_some() {
            ensure!(
                effects.navigation.is_empty()
                    && report.timers.is_empty()
                    && !report.login
                    && !report.logoff,
                "Unloaded cannot redirect a pending screen change, change login or schedule timers"
            );
        }
        // The worker does not select a receiver or a target screen. Route
        // typed events only to this placement's approved container handler.
        ensure!(report.raised.len() <= 64, "Too many faceplate events");
        let mut receivers = Vec::new();
        for event in &report.raised {
            let args = interface::resolve(&self.doc, b, event)?;
            let mut candidates = session.instances.iter().filter(|(_, slot)| {
                let other = &self.scripts.catalog.bindings[slot.index];
                slot.window == window
                    && other.receiver_for(b)
                    && matches!(&other.trigger, Trigger::Event(name) if name==&event.name)
            });
            if let Some((receiver, _)) = candidates.next() {
                ensure!(
                    candidates.next().is_none(),
                    "Ambiguous interface event receiver"
                );
                receivers.push((*receiver, args));
            }
        }
        ensure!(
            self.scripts.reserved_calls() + session.queue.len() + receivers.len() <= MAX_PENDING,
            "Too many pending faceplate events"
        );
        session.timers(
            &p,
            std::mem::take(&mut report.timers),
            self.scripts.reserved_timers(),
        )?;
        for (receiver, args) in receivers {
            session.enqueue(receiver, depth + 1, args, None)?;
        }
        let except = p.request.timer.is_none().then_some(index);
        if p.request.timer.is_none() && matches!(b.trigger, Trigger::Automatic(_)) {
            let reads = report
                .reads
                .iter()
                .filter_map(|r| scope::tag_name(b, r).map(str::to_owned))
                .collect::<BTreeSet<_>>();
            let changed = p.changed.intersection(&reads).cloned().collect::<Vec<_>>();
            let locals = report
                .reads
                .iter()
                .filter_map(|name| {
                    placements::local_address(&self.doc, b, &window, name)
                        .map(|address| (address, name.clone()))
                })
                .collect();
            session.local_reads.insert(index, locals);
            session.watched.insert(index, reads);
            for name in changed {
                session.enqueue(index, 1, vec![], Some(&name))?;
            }
        }
        if !report.trace.is_empty() || !report.issues.is_empty() {
            let origin = Origin::from_call(
                self,
                &session.instances[&index],
                index,
                p.request.timer.is_some(),
            );
            for message in report.trace {
                diagnostics::trace(&mut self.scripts.trace, origin.clone(), message);
            }
            for issue in report.issues {
                diagnostics::problem(
                    &mut self.scripts.problems,
                    Some(origin.clone()),
                    Severity::Warning,
                    issue,
                );
            }
        }
        let owner_screen = b.screen;
        let origin = if p.request.timer.is_some() {
            "Timer"
        } else {
            "Script"
        };
        let source = format!("{origin} · {:.128}", b.function);
        for (name, value) in effects.writes {
            if self.tags.get(&name) != Some(&value) {
                // Script writes are transient and never become scenario inputs.
                self.record_tag(name.clone(), value, &source);
                session.changed(&name, depth, except)?;
                self.scripts.notify_background(&name, depth)?;
            }
        }
        for (address, value) in effects.locals {
            let tags = self
                .scripts
                .overlays
                .locals
                .entry(address.route.clone())
                .or_default();
            if tags.get(&address.id) != Some(&value) {
                tags.insert(address.id.clone(), value);
                session.changed_local(&address, depth, except)?;
                self.invalidate();
            }
        }
        if !effects.compiled.is_empty() {
            for (address, key, value) in effects.compiled {
                let props = self
                    .scripts
                    .overlays
                    .properties
                    .entry(address)
                    .or_insert_with(|| json!({}));
                props[key] = value;
            }
            self.invalidate();
        }
        if !report.properties.is_empty() {
            self.patch_screen(&window, owner_screen, report.properties);
        }
        if let Some(lang) = effects.language {
            self.language = lang;
            self.invalidate();
            session.changed("@CurrentLanguage", depth, except)?;
            self.scripts.notify_background("@CurrentLanguage", depth)?;
        }
        if report.logoff {
            self.scripts.explicit_user = true;
            self.scripts.user.clear();
            self.scripts.roles.clear();
            session.changed("@UserName", depth, except)?;
            self.scripts.notify_background("@UserName", depth)?;
        }
        if report.login {
            self.scripts.login = Some(Default::default());
        }
        if self.scene_dirty {
            session.next_depth = depth + 1;
        }
        if !effects.navigation.is_empty() {
            self.scripts.navigation = effects.navigation;
        }
        Ok(())
    }

    fn step(&mut self, s: &mut Session, ctx: &egui::Context) -> Result<()> {
        let background = self.scripts.schedule.servicing;
        let completed = self.scripts.schedule.enabled && s.pending.is_some();
        if s.leaving.is_none() && !(background && s.pending.is_some()) {
            self.sync_windows(s)?;
        }
        if let Some(pending) = s.pending.as_ref() {
            let index = pending.request.index;
            let timer = pending.request.timer.is_some();
            let response = s.worker.as_ref().context("Worker stopped")?.poll();
            let result = match response {
                Ok(None) => {
                    ctx.request_repaint_after(Duration::from_millis(12));
                    return Ok(());
                }
                Ok(Some(report)) => {
                    if background {
                        ensure!(
                            !pending.changed.contains("@UserName"),
                            "Simulated user changed before the background script returned"
                        );
                        self.sync_windows(s)?;
                        ensure!(
                            s.instances
                                .get(&index)
                                .is_some_and(|slot| slot.live(&self.scene))
                                && !s.disabled.contains(&index),
                            "Retired background script target"
                        );
                    }
                    let pending = s.pending.take().unwrap();
                    if s.instances.contains_key(&index) {
                        self.replay(s, pending, report)
                    } else {
                        // A bound Screen changed while this call was running.
                        Ok(())
                    }
                }
                Err(e) => Err(e),
            };
            if let Err(e) = result {
                s.worker = None;
                s.contexts.clear();
                s.timers.clear();
                s.pending = None;
                s.disable(self.screen, index);
                let name = s
                    .instances
                    .get(&index)
                    .map(|slot| self.scripts.catalog.bindings[slot.index].function.as_str())
                    .unwrap_or("Retired handler");
                let origin = s
                    .instances
                    .get(&index)
                    .map(|slot| Origin::from_call(self, slot, index, timer));
                diagnostics::problem(
                    &mut self.scripts.problems,
                    origin,
                    Severity::Error,
                    format!("{name} disabled until the next Run · {e:#}"),
                );
                if e.to_string().contains("timed out") {
                    s.interruptions
                        .retain(|t| t.elapsed() < Duration::from_secs(30));
                    s.interruptions.push_back(Instant::now());
                    ensure!(
                        s.interruptions.len() < 3,
                        "Three script interruptions within 30 seconds"
                    );
                }
            }
        }
        if self.scripts.navigation.is_empty()
            && std::mem::take(&mut s.dismiss)
            && s.leaving.is_none()
            && let Some((from, _)) = &self.scripts.popup
        {
            self.leave_screen(s, Transition::resume(*from, 1))?;
        }
        if s.leaving.is_some() && s.pending.is_none() {
            self.advance_transition(s)?;
        }
        if s.pending.is_none() && s.leaving.is_none() {
            self.advance_navigation(s)?;
        }
        if s.pending.is_some() {
            ctx.request_repaint_after(Duration::from_millis(10));
            return Ok(());
        }
        self.sync_windows(s)?;
        // After one call, yield the execution slot for the next eligible
        // surface. Keep navigation and unload handlers serialized.
        if completed && self.scripts.navigation.is_empty() && !self.scripts.parents.is_empty() {
            ctx.request_repaint();
            return Ok(());
        }
        let navigating = !self.scripts.navigation.is_empty();
        if navigating {
            // Complete startup handlers before opening the next sibling.
            // No timer callbacks can interleave the ordered transitions.
            ctx.request_repaint();
        }
        let now = Instant::now();
        let mut due = vec![];
        for (&index, deadline) in &mut s.deadlines {
            if navigating {
                break;
            }
            if s.disabled.contains(&index) {
                continue;
            }
            if *deadline <= now
                && let Trigger::Cyclic(_, ms) =
                    self.scripts.catalog.bindings[s.instances[&index].index].trigger
            {
                *deadline = now + Duration::from_millis(ms);
                if !s
                    .queue
                    .iter()
                    .any(|r| r.index == index && r.timer.is_none())
                {
                    due.push(index);
                }
            }
            ctx.request_repaint_after(deadline.saturating_duration_since(now));
        }
        for i in due {
            s.enqueue(i, 1, vec![], None)?;
        }
        while let Some(r) = if navigating {
            s.queue.pop_front()
        } else {
            s.next_request(now, ctx)
        } {
            let slot = &s.instances[&r.index];
            let b = &self.scripts.catalog.bindings[slot.index];
            ensure!(
                r.depth <= MAX_DEPTH,
                "{} exceeded the 256-call trigger limit",
                b.function
            );
            if s.disabled.contains(&r.index) || !slot.live(&self.scene) {
                continue;
            }
            // Automatic properties such as Visible must still update while
            // hidden. User events need a live, enabled path through every host.
            if r.timer.is_none()
                && matches!(&b.trigger, Trigger::Event(_))
                && !self.scene.find(&slot.address).is_some_and(|h| h.operable)
            {
                continue;
            }
            s.start(self, r)?;
            ctx.request_repaint_after(Duration::from_millis(10));
            break;
        }
        Ok(())
    }

    pub(super) fn run_scripts(&mut self, ctx: &egui::Context) {
        if let Some(mut session) = self.scripts.active.take() {
            match self.schedule_scripts(&mut session, ctx) {
                Ok(()) => self.scripts.active = Some(session),
                Err(e) => self.script_failure(e),
            }
        }
    }
}

impl Scripts {
    fn reset_overlays(&mut self, screen: usize) {
        self.clear_controls();
        self.overlays = Overlays::default();
        if self.popup.is_none()
            && let Some(values) = self.instance_inputs.get(&screen)
        {
            self.overlays.locals.clone_from(values);
        }
    }

    pub(super) fn set_instances(
        &mut self,
        doc: &Document,
        screen: usize,
        scenario: Option<usize>,
    ) -> bool {
        self.local_draft = None;
        self.instance_records.clear();
        self.instance_inputs.clear();
        let Some(scenario) = scenario.and_then(|i| doc.scenarios.get(i)) else {
            return true;
        };
        match self.load_instances(doc, screen, scenario) {
            Ok(()) => true,
            Err(e) => {
                self.problem(format!("Scenario skipped · {e:#}"));
                false
            }
        }
    }

    pub(super) fn scenario_user(&self) -> Option<Value> {
        self.explicit_user
            .then(|| json!({"name":self.user,"roles":self.roles}))
    }

    pub(super) fn scenario(&mut self, scenario: Option<&Value>) {
        let user = scenario.map(|s| &s["user"]).unwrap_or(&Value::Null);
        self.explicit_user = user.is_object();
        self.user = text(&user["name"]).to_owned();
        self.roles = array(&user["roles"])
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect();
        self.login = None;
    }
}

impl Desk {
    pub(super) fn choose_screen(&mut self, index: usize) {
        if self.scripts.schedule.pending() {
            self.stop_scripts();
            self.switch_screen(index);
            return;
        }
        self.scripts.popup = None;
        self.scripts.parents.clear();
        self.scripts.backdrops = None;
        self.scripts.navigation = Default::default();
        if let Some(mut session) = self.scripts.active.take() {
            let next = Transition {
                resume: false,
                target: index,
                window: None,
                depth: 1,
                focus: None,
            };
            match self.leave_screen(&mut session, next) {
                Ok(()) => self.scripts.active = Some(session),
                Err(e) => self.script_failure(e),
            }
        } else {
            self.switch_screen(index);
        }
    }
}
