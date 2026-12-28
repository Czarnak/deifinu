//! Inspect is the default. Run uses a reviewed, in-memory catalog and a
//! disposable worker. Only the UI thread can apply a validated report.
mod catalog;
mod engine;
mod interface;
mod process;
mod protocol;
mod scope;
#[cfg(test)]
mod tests;
mod ui;

use super::*;
use anyhow::ensure;
use catalog::{Binding, Catalog, Trigger};
use protocol::{Popup, Report, Values};
use serde_json::json;
use std::collections::{BTreeSet, HashMap, HashSet};

pub use process::{ARG as WORKER_ARG, serve};

const MAX_DEPTH: u16 = 256;
const MAX_PENDING: usize = 1024;

#[derive(Default)]
pub(super) struct Scripts {
    catalog: Catalog,
    review: bool,
    review_source: Option<String>,
    active: Option<Session>,
    pub(super) preview: Option<Value>,
    trace: VecDeque<String>,
    problems: VecDeque<String>,
    popup: Option<(usize, Popup)>,
    pressed: Option<(String, egui::Pos2)>,
    focused: Option<String>,
    key_press: Option<(String, egui::Key, Vec<Value>)>,
    user: String,
    roles: Vec<String>,
    explicit_user: bool,
    login: Option<(String, String)>,
    panel: Option<ui::Panel>,
}

#[derive(Default)]
struct Session {
    queue: VecDeque<Request>,
    pending: Option<Pending>,
    leaving: Option<Transition>,
    worker: Option<process::Worker>,
    contexts: HashMap<(String, Option<String>), usize>,
    disabled: HashSet<usize>,
    interruptions: VecDeque<Instant>,
    watched: BTreeMap<usize, BTreeSet<String>>,
    deadlines: BTreeMap<usize, Instant>,
    timers: BTreeMap<(usize, u32), Scheduled>,
    prefer_timer: bool,
    types: BTreeMap<String, String>,
}

#[derive(Clone)]
struct Scheduled {
    owner: usize,
    due: Instant,
    repeat: Option<Duration>,
}

struct Transition {
    target: usize,
    focus: Option<usize>,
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
    items: BTreeSet<String>,
    changed: BTreeSet<String>,
}

impl Session {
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

    fn timers(&mut self, p: &Pending, timers: Vec<protocol::Timer>) -> Result<()> {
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
            next.len() <= 256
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
        depth: u16,
    ) -> Result<()> {
        *self = Self {
            disabled: std::mem::take(&mut self.disabled),
            interruptions: std::mem::take(&mut self.interruptions),
            ..Default::default()
        };
        let Some(s) = doc.screens.get(screen) else {
            return Ok(());
        };
        let (types, ready) = scope::tag_types(doc, s);
        self.types = types;
        for (i, b) in catalog
            .bindings
            .iter()
            .enumerate()
            .filter(|(_, b)| b.screen == screen)
        {
            match &b.trigger {
                Trigger::Event(e) if e != "Loaded" => continue,
                Trigger::Cyclic(_, ms) => {
                    self.deadlines
                        .insert(i, Instant::now() + Duration::from_millis(*ms));
                    continue;
                }
                Trigger::Tags(_, tags) => {
                    self.watched.insert(i, tags.iter().cloned().collect());
                    if !tags.iter().any(|tag| {
                        self.types.contains_key(tag)
                            && (inputs.contains_key(tag) || ready.contains(tag))
                            || matches!(tag.as_str(), "@UserName" | "@CurrentLanguage")
                    }) {
                        continue;
                    }
                }
                _ => {}
            }
            self.enqueue(i, depth, vec![], None)?;
        }
        Ok(())
    }

    fn start(&mut self, desk: &Desk, b: &Binding, r: Request) -> Result<()> {
        let mut call = scope::snapshot(desk, b, &self.types)?;
        let key = (
            b.module.clone(),
            b.faceplate.as_ref().map(|_| b.item.clone()),
        );
        let context = self.contexts.len();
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
            slot.insert(context);
        }
        call.context = self.contexts[&key];
        call.timer = r.timer;
        call.args = r.args.clone();
        if let Trigger::Tags(_, names) = &b.trigger {
            for name in names {
                if let Some(value) = call.tags.get(name) {
                    call.samples.insert(
                        name.clone(),
                        json!({"Value":value,"HasChanged":r.changes.contains(name)}),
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
            items: call.items.keys().cloned().collect(),
            changed: BTreeSet::new(),
        });
        self.worker.as_ref().unwrap().start(call)
    }
}

fn log(entries: &mut VecDeque<String>, message: String) {
    if entries.len() >= 1000 {
        entries.pop_front();
    }
    entries.push_back(message.chars().take(4096).collect());
}

impl Scripts {
    pub(super) fn running(&self) -> bool {
        self.active.is_some()
    }

    pub(super) fn install(doc: &Document) -> Self {
        let catalog = Catalog::read(doc);
        let problems = catalog.problems.iter().take(1000).cloned().collect();
        Self {
            catalog,
            problems,
            ..Default::default()
        }
    }

    fn problem(&mut self, message: String) {
        log(&mut self.problems, message);
    }
}

impl Desk {
    pub(super) fn stop_scripts(&mut self) {
        if self.scripts.active.take().is_some() {
            self.status = "Inspect".into();
        }
        self.scripts.review = false;
        self.scripts.pressed = None;
        self.scripts.focused = None;
        self.scripts.key_press = None;
        self.scripts.login = None;
        self.scripts.popup = None;
        if self.scripts.preview.take().is_some() {
            self.invalidate();
        }
    }

    fn script_failure(&mut self, e: anyhow::Error) {
        self.stop_scripts();
        self.scripts.problem(format!("{e:#}"));
        self.status = "Inspect · Script stopped".into();
    }

    fn allow_scripts(&mut self) -> Result<()> {
        ensure!(
            self.scripts.review && self.edit.is_none(),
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
        self.stop_scripts();
        let mut session = Session::default();
        session.mount(
            &self.doc,
            self.screen,
            &self.scripts.catalog,
            &self.inputs,
            1,
        )?;
        self.scripts.active = Some(session);
        self.status = "Run · Offline simulation".into();
        Ok(())
    }

    pub(super) fn mount_scripts(&mut self, depth: u16) {
        self.scripts.preview = None;
        self.scripts.pressed = None;
        self.scripts.focused = None;
        self.scripts.key_press = None;
        if let Some(session) = &mut self.scripts.active
            && let Err(e) = session.mount(
                &self.doc,
                self.screen,
                &self.scripts.catalog,
                &self.inputs,
                depth,
            )
        {
            self.script_failure(e);
        }
    }

    pub(super) fn tag_changed(&mut self, name: &str) {
        if let Some(s) = &mut self.scripts.active
            && let Err(e) = s.changed(name, 0, None)
        {
            self.script_failure(e);
        }
    }

    pub(super) fn fire(&mut self, id: &str, event: &str, args: Vec<Value>) {
        if !self.scripts.running() {
            return;
        }
        let Some(screen) = self
            .scripts
            .preview
            .as_ref()
            .or_else(|| self.doc.screens.get(self.screen))
        else {
            return;
        };
        if !scope::allowed(&self.simulation(), screen, id) {
            return;
        }
        let Some(session) = &mut self.scripts.active else {
            return;
        };
        for (i, b) in self.scripts.catalog.bindings.iter().enumerate() {
            if b.screen == self.screen
                && b.item == id
                && !b.interface_event()
                && matches!(&b.trigger,Trigger::Event(name) if name==event)
                && let Err(e) = session.enqueue(i, 1, args.clone(), None)
            {
                self.script_failure(e);
                break;
            }
        }
    }

    fn replay(&mut self, session: &mut Session, p: Pending, mut report: Report) -> Result<()> {
        let index = p.request.index;
        let depth = p.request.depth;
        let b = &self.scripts.catalog.bindings[index];
        let effects = scope::validate(self, &p, b, &session.types, &mut report)?;
        if session.leaving.is_some() {
            ensure!(
                effects.destination.is_none()
                    && effects.focus.is_none()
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
            let mut candidates =
                self.scripts
                    .catalog
                    .bindings
                    .iter()
                    .enumerate()
                    .filter(|(_, other)| {
                        other.screen == b.screen
                            && other.item == b.item
                            && other.interface_event()
                            && matches!(&other.trigger, Trigger::Event(name) if name==&event.name)
                    });
            if let Some((receiver, _)) = candidates.next() {
                ensure!(
                    candidates.next().is_none(),
                    "Ambiguous interface event receiver"
                );
                receivers.push((receiver, args));
            }
        }
        ensure!(
            session.queue.len() + receivers.len() <= MAX_PENDING,
            "Too many pending faceplate events"
        );
        session.timers(&p, std::mem::take(&mut report.timers))?;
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
            session.watched.insert(index, reads);
            for name in changed {
                session.enqueue(index, 1, vec![], Some(&name))?;
            }
        }
        for message in report.trace {
            log(
                &mut self.scripts.trace,
                format!("{}  ·  {message}", b.function),
            );
        }
        for issue in report.issues {
            log(
                &mut self.scripts.problems,
                format!("{}  ·  {issue}", b.function),
            );
        }
        for (name, value) in effects.writes {
            if self.tags.get(&name) != Some(&value) {
                // Script writes are transient and never become scenario inputs.
                self.record_tag(name.clone(), value);
                session.changed(&name, depth, except)?;
            }
        }
        if !report.properties.is_empty() {
            let screen = self
                .scripts
                .preview
                .get_or_insert_with(|| self.doc.screens[self.screen].clone());
            scope::apply_properties(screen, report.properties);
            self.invalidate();
        }
        if let Some(lang) = effects.language {
            self.language = lang;
            self.invalidate();
            session.changed("@CurrentLanguage", depth, except)?;
        }
        if report.logoff {
            self.scripts.explicit_user = true;
            self.scripts.user.clear();
            self.scripts.roles.clear();
            session.changed("@UserName", depth, except)?;
        }
        if report.login {
            self.scripts.login = Some(Default::default());
        }
        if let Some(target) = effects.destination {
            self.scripts.popup = report.popup.map(|popup| (self.screen, popup));
            self.leave_screen(
                session,
                Transition {
                    target,
                    focus: effects.focus,
                    depth: depth + 1,
                },
            )?;
        } else if let Some(index) = effects.focus {
            self.selected = Some(index);
        }
        Ok(())
    }

    fn enter_screen(&mut self, session: &mut Session, next: Transition) -> Result<()> {
        self.switch_screen(next.target);
        self.selected = next.focus;
        session.mount(
            &self.doc,
            next.target,
            &self.scripts.catalog,
            &self.inputs,
            next.depth,
        )
    }

    fn leave_screen(&mut self, session: &mut Session, next: Transition) -> Result<()> {
        // Keep the old snapshot and module alive for one final call. Inspect
        // and document replacement instead cancel immediately, with no JS.
        if session.leaving.is_some() {
            session.leaving = Some(next);
            return Ok(());
        }
        let root = &self.doc.screens[self.screen]["root"]["id"];
        let handler = self
            .scripts
            .catalog
            .bindings
            .iter()
            .enumerate()
            .find(|(i, b)| {
                b.screen == self.screen
                    && text(root) == b.item
                    && !session.disabled.contains(i)
                    && matches!(&b.trigger, Trigger::Event(e) if e == "Unloaded")
            });
        let Some((index, b)) = handler else {
            return self.enter_screen(session, next);
        };
        // A manual switch cancels any invocation still in flight. Its
        // partial state and late effects must never reach the next screen.
        if session.pending.take().is_some() {
            session.worker = None;
            session.contexts.clear();
        }
        let request = Request {
            index,
            depth: next.depth,
            args: vec![],
            timer: None,
            changes: Default::default(),
        };
        session.queue.clear();
        session.timers.clear();
        session.deadlines.clear();
        session.leaving = Some(next);
        if let Err(e) = session.start(self, b, request) {
            session.pending = None;
            self.scripts.problem(format!("Cannot run Unloaded · {e:#}"));
        }
        Ok(())
    }

    fn step(&mut self, s: &mut Session, ctx: &egui::Context) -> Result<()> {
        if let Some(pending) = s.pending.as_ref() {
            let index = pending.request.index;
            let response = s.worker.as_ref().context("Worker stopped")?.poll();
            let result = match response {
                Ok(None) => {
                    ctx.request_repaint_after(Duration::from_millis(12));
                    return Ok(());
                }
                Ok(Some(report)) => {
                    let pending = s.pending.take().unwrap();
                    self.replay(s, pending, report)
                }
                Err(e) => Err(e),
            };
            if let Err(e) = result {
                s.worker = None;
                s.contexts.clear();
                s.timers.clear();
                s.pending = None;
                s.disabled.insert(index);
                s.queue.retain(|r| r.index != index);
                let name = &self.scripts.catalog.bindings[index].function;
                self.scripts
                    .problem(format!("{name} disabled until the next Run · {e:#}"));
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
        if s.pending.is_some() {
            ctx.request_repaint_after(Duration::from_millis(10));
            return Ok(());
        }
        if let Some(next) = s.leaving.take() {
            self.enter_screen(s, next)?;
        }
        let now = Instant::now();
        let mut due = vec![];
        for (&index, deadline) in &mut s.deadlines {
            if s.disabled.contains(&index) {
                continue;
            }
            if *deadline <= now
                && let Trigger::Cyclic(_, ms) = self.scripts.catalog.bindings[index].trigger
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
        while let Some(r) = s.next_request(now, ctx) {
            let b = &self.scripts.catalog.bindings[r.index];
            ensure!(
                r.depth <= MAX_DEPTH,
                "{} exceeded the 256-call trigger limit",
                b.function
            );
            if b.screen != self.screen || s.disabled.contains(&r.index) {
                continue;
            }
            if r.timer.is_none()
                && matches!(&b.trigger,Trigger::Event(e) if e!="Loaded")
                && !scope::allowed(
                    &self.simulation(),
                    self.scripts
                        .preview
                        .as_ref()
                        .unwrap_or(&self.doc.screens[self.screen]),
                    &b.item,
                )
            {
                continue;
            }
            s.start(self, b, r)?;
            ctx.request_repaint_after(Duration::from_millis(10));
            break;
        }
        Ok(())
    }

    pub(super) fn run_scripts(&mut self, ctx: &egui::Context) {
        if let Some(mut session) = self.scripts.active.take() {
            match self.step(&mut session, ctx) {
                Ok(()) => self.scripts.active = Some(session),
                Err(e) => self.script_failure(e),
            }
        }
    }
}

impl Scripts {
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
        self.scripts.popup = None;
        if let Some(mut session) = self.scripts.active.take() {
            let next = Transition {
                target: index,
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
