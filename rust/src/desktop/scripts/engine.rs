//! One isolated QuickJS runtime per entry module and displayed instance.
//! No JS-visible Rust callbacks, filesystem loaders, or native modules. The
//! private bridge exchanges JSON with this worker. The desktop independently
//! verifies the resulting effects before committing simulator changes.
use super::protocol::{Call, Report};
use anyhow::{Context as _, Result, bail, ensure};
use rquickjs::context::intrinsic;
use rquickjs::loader::{BuiltinLoader, ImportAttributes, Resolver};
use rquickjs::{Context, Ctx, Function, Module, Object, Persistent, Promise, Runtime};
use std::cell::Cell;
use std::collections::{BTreeMap, BTreeSet};
use std::rc::Rc;
use std::time::{Duration, Instant};

const TIME_LIMIT: Duration = Duration::from_millis(1800);
const HEAP_LIMIT: usize = 32 * 1024 * 1024;
const SESSION_LIMIT: usize = 128 * 1024 * 1024;
const BRIDGE: &str = include_str!("engine/unified.js");

/// QuickJS's default resolvers normalize relative paths. Here even a relative
/// path that would normalize to an allowed name must fail.
struct Globals(BTreeSet<String>);
impl Resolver for Globals {
    fn resolve<'js>(
        &mut self,
        _: &Ctx<'js>,
        base: &str,
        name: &str,
        attributes: Option<ImportAttributes<'js>>,
    ) -> rquickjs::Result<String> {
        if attributes.is_none() && self.0.contains(name) {
            Ok(name.to_owned())
        } else {
            Err(rquickjs::Error::new_resolving(base, name))
        }
    }
}

struct Instance {
    // Drop persistent handles before the context that owns them.
    bridge: Persistent<Object<'static>>,
    context: Context,
    deadline: Rc<Cell<Instant>>,
    rejections: Rc<Cell<usize>>,
    faceplate: bool,
    source_bytes: usize,
    heap_bytes: usize,
}

impl Instance {
    fn new(call: &mut Call, deadline: Instant) -> Result<Self> {
        let runtime = Runtime::new()?;
        runtime.set_memory_limit(HEAP_LIMIT);
        runtime.set_max_stack_size(256 * 1024);
        let deadline = Rc::new(Cell::new(deadline));
        let interrupt = deadline.clone();
        runtime.set_interrupt_handler(Some(Box::new(move || Instant::now() >= interrupt.get())));
        // Promise rejection notifications come in pairs when a handler is
        // attached later in the same turn. Never inspect a user-thrown object.
        let rejections = Rc::new(Cell::new(0usize));
        let count = rejections.clone();
        runtime.set_host_promise_rejection_tracker(Some(Box::new(move |_, _, _, handled| {
            count.set(if handled {
                count.get().saturating_sub(1)
            } else {
                count.get().saturating_add(1)
            });
        })));

        let mut names = BTreeSet::new();
        let mut loader = BuiltinLoader::default();
        let mut source_bytes = 0;
        for (name, source) in std::mem::take(&mut call.globals) {
            ensure!(
                !name.is_empty()
                    && name.len() <= 1024
                    && name.trim() == name
                    && !name.chars().any(char::is_control)
                    && !name.starts_with('.')
                    && !name.contains(['/', '\\', ':']),
                "Invalid global module name"
            );
            source_bytes += name.len() * 2 + source.len();
            names.insert(name.clone());
            loader.add_module(name, source);
        }
        runtime.set_loader(Globals(names), loader);

        // QuickJS needs the compiler intrinsic for ES modules. The trusted
        // bootstrap removes all script-visible compilation entry points before
        // the first line of project code can run.
        let context = Context::custom::<(
            intrinsic::Date,
            intrinsic::Eval,
            intrinsic::RegExpCompiler,
            intrinsic::RegExp,
            intrinsic::Json,
            intrinsic::Proxy,
            intrinsic::MapSet,
            intrinsic::Promise,
        )>(&runtime)?;
        let bridge = context.with(|ctx| ctx.eval(BRIDGE))?;
        Ok(Self {
            bridge,
            heap_bytes: runtime.memory_usage().malloc_size as usize,
            context,
            deadline,
            rejections,
            faceplate: call.faceplate,
            source_bytes,
        })
    }

    fn invoke(&self, mut call: Call, deadline: Instant) -> Result<Report> {
        self.deadline.set(deadline);
        let source = call.source.take();
        ensure!(
            call.faceplate == self.faceplate && call.globals.is_empty(),
            "Invalid script context"
        );
        let snapshot = serde_json::to_string(&call)?;
        let result = self.context.with(|ctx| -> Result<String> {
            let bridge = self.bridge.clone().restore(&ctx)?;
            let begin: Function = bridge.get("begin")?;
            begin.call::<_, ()>((snapshot,))?;
            if let Some(source) = source {
                let (module, init) = Module::declare(ctx.clone(), "./entry", source)
                    .context("Invalid script module or unavailable import")?
                    .eval()?;
                init.finish::<()>()
                    .context("Script module initialization failed")?;
                bridge.set("exports", module.namespace()?)?;
            }
            let handler: Option<Function> = if call.timer.is_some() {
                None
            } else {
                let exports: Object = bridge.get("exports")?;
                Some(
                    exports
                        .get(call.function.as_str())
                        .context("Missing script handler")?,
                )
            };
            let run: Function = bridge.get("run")?;
            let promise: Promise = run.call((handler,))?;
            // Drain the entire queue, including callbacks attached to
            // already-settled promises. No host event loop can settle a
            // pending promise after this point.
            ctx.drain_jobs()
                .map_err(|_| anyhow::anyhow!("Script callback failed"))?;
            match promise.result::<()>() {
                None => bail!("Script awaited an unavailable operation or unsettled promise"),
                Some(Err(_)) => {
                    let thrown = ctx.catch();
                    if let Some(value) = thrown.as_string()
                        && let Ok(message) = value.to_string()
                        && message.len() <= 256
                        && message.starts_with("Script API ")
                    {
                        bail!(message);
                    }
                    bail!("Script handler failed");
                }
                Some(Ok(())) => {}
            }
            ensure!(
                self.rejections.get() == 0,
                "Unhandled script promise rejection"
            );
            let finish: Function = bridge.get("finish")?;
            Ok(finish.call(())?)
        });
        ensure!(Instant::now() < deadline, "Script timed out");
        let json = result?;
        ensure!(json.len() < 1024 * 1024, "Script report is too large");
        let report: Report = serde_json::from_str(&json)?;
        ensure!(
            report.reads.len() <= 1024
                && report.writes.len() <= 1024
                && report.properties.len() <= 1024
                && report.trace.len() <= 256
                && report.issues.len() <= 256
                && report.timers.len() <= 128
                && report.raised.len() <= 64
                && (self.faceplate || report.raised.is_empty())
                && report
                    .trace
                    .iter()
                    .chain(&report.issues)
                    .all(|s| s.len() <= 2048),
            "Script exceeded the effects limit"
        );
        Ok(report)
    }
}

pub(super) struct Engine {
    instances: BTreeMap<usize, Instance>,
}

impl Engine {
    pub(super) fn new() -> Result<Self> {
        Ok(Self {
            instances: BTreeMap::new(),
        })
    }

    pub(super) fn invoke(&mut self, mut call: Call) -> Result<Report> {
        let deadline = Instant::now() + TIME_LIMIT;
        for retired in call.retired.drain(..) {
            self.instances.remove(&retired);
        }
        let key = call.context;
        // Never reuse a partially initialized or interrupted context.
        let mut instance = match self.instances.remove(&key) {
            Some(instance) => {
                ensure!(
                    call.source.is_none(),
                    "Script context was already initialized"
                );
                instance
            }
            None => {
                ensure!(call.timer.is_none(), "Timer has no script context");
                ensure!(call.source.is_some(), "Unknown script context");
                ensure!(
                    self.instances.len() < 256,
                    "Too many active script contexts"
                );
                Instance::new(&mut call, deadline)?
            }
        };
        // Only the active runtime can allocate. Keep the last measurement
        // of each idle heap so a cyclic handler needn't scan every JS object
        // in every other faceplate instance.
        let idle: usize = self
            .instances
            .values()
            .map(|i| i.source_bytes + i.heap_bytes)
            .sum();
        let budget = SESSION_LIMIT.saturating_sub(idle + instance.source_bytes);
        ensure!(
            budget > instance.heap_bytes,
            "Script session memory limit exceeded"
        );
        let runtime = instance.context.runtime();
        runtime.set_memory_limit(budget.min(HEAP_LIMIT));
        let report = instance.invoke(call, deadline)?;
        instance.heap_bytes = runtime.memory_usage().malloc_size as usize;
        ensure!(
            instance.heap_bytes <= budget,
            "Script session memory limit exceeded"
        );
        self.instances.insert(key, instance);
        Ok(report)
    }
}

#[cfg(test)]
mod tests;
