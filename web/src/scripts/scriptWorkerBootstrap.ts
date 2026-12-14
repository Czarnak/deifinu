/// <reference lib="webworker" />

import {
  createScriptItemView, createScriptRuntime, type ScriptItemView, type ScriptRuntimeContext, type ScriptRuntimeResult,
  type ScriptRuntimeLease, type ScriptRuntimeSlice, type ScriptTimerRequest,
} from "./scriptRuntime";
import { ScriptTagMirror, type ScriptTagSnapshot } from "./scriptTagMirror";
import { scriptWorkerFatalErrorId } from "./scriptWorkerProtocol";
import type {
  ScriptEffects, ScriptFaceplateProperties, ScriptInvocation, ScriptInvocationReport, ScriptSliceOrigin, ScriptWorkerReply,
  ScriptWorkerRequest,
} from "./scriptWorkerProtocol";

type ModuleExports = Readonly<Record<string, unknown>>;
type Factory = (...endowments: unknown[]) => unknown;

interface LoadedFactory {
  create: Factory;
  dependencies: readonly string[];
  permitsImport: (id: string) => boolean;
}

interface SimulationContext {
  id: string;
  kind: ScriptInvocation["kind"];
  api: ScriptRuntimeContext;
  getExports: (moduleId: string) => ModuleExports;
}

interface SimulationPlacement {
  readonly id: string;
  readonly context: SimulationContext;
  readonly scope: string;
}

interface ScheduledTimer {
  readonly frame: InvocationFrame;
  readonly callback: () => unknown;
  readonly delay: number;
  readonly repeat: boolean;
  remaining: number;
  due: number;
  handle: number | undefined;
  generation: number;
}

interface InvocationState {
  rejection: { reason: unknown } | null;
  reported: boolean;
  resultPending?: true;
}

interface InvocationFrame {
  readonly context: SimulationContext;
  readonly origin: ScriptSliceOrigin;
  readonly state: InvocationState;
  readonly items: ScriptItemView | undefined;
  readonly placement: SimulationPlacement | undefined;
  readonly faceplateProperties: ScriptFaceplateProperties | undefined;
}

interface AwaitValue {
  readonly value: unknown;
}

const scope = globalThis as unknown as DedicatedWorkerGlobalScope;

const removedGlobals = [
  "fetch", "XMLHttpRequest", "WebSocket", "WebSocketStream", "WebTransport", "EventSource", "FontFace", "fonts",
  "Worker", "SharedWorker", "indexedDB", "caches", "BroadcastChannel", "chrome", "postMessage", "onmessage", "close",
  "setTimeout", "clearTimeout", "setInterval", "clearInterval", "requestAnimationFrame", "cancelAnimationFrame",
  "navigator", "webkitRequestFileSystem", "webkitRequestFileSystemSync",
  "webkitResolveLocalFileSystemURL", "webkitResolveLocalFileSystemSyncURL",
  "MessageChannel", "scheduler", "FileReader", "PerformanceObserver", "ReportingObserver", "PressureObserver",
  "Notification", "AudioDecoder", "AudioEncoder", "ImageDecoder", "VideoDecoder", "VideoEncoder",
  "FinalizationRegistry", "AsyncDisposableStack", "Observable", "Subscriber", "OffscreenCanvas",
  "ReadableStream", "WritableStream", "TransformStream", "Response", "Request",
];
const blockedGlobalEvents = [
  "error", "unhandledrejection", "rejectionhandled", "languagechange", "messageerror",
  "securitypolicyviolation", "online", "offline",
];

function disable(target: object, key: string): void {
  // Shadowing just the global would leave the native getter or method available on its prototype.
  for (let owner: object | null = target; owner; owner = Reflect.getPrototypeOf(owner)) {
    if (Object.hasOwn(owner, key)) {
      Object.defineProperty(owner, key, { value: undefined, configurable: false, writable: false });
    }
  }
  Object.defineProperty(target, key, { value: undefined, configurable: false, writable: false });
}

// Runtime code can touch shared prototypes. These operations only use the Map
// methods captured before loading a script and never expose the actual map.
const WorkerMap = Map;
/* eslint-disable @typescript-eslint/unbound-method -- Every method below uses Reflect.apply. */
const mapGet = Map.prototype.get;
const mapSet = Map.prototype.set;
const mapDelete = Map.prototype.delete;
const mapClear = Map.prototype.clear;
const mapForEach = Map.prototype.forEach;
/* eslint-enable @typescript-eslint/unbound-method */
const apply = Reflect.apply;

function registry<Key, Value>() {
  const map = new WorkerMap<Key, Value>();
  return {
    get: (key: Key) => apply(mapGet, map, [key]) as Value | undefined,
    set: (key: Key, value: Value) => { apply(mapSet, map, [key, value]); },
    delete: (key: Key) => { apply(mapDelete, map, [key]); },
    clear: () => { apply(mapClear, map, []); },
    forEach: (visit: (value: Value, key: Key) => void) => {
      // Map.forEach's third argument is the map itself.
      apply(mapForEach, map, [(value: Value, key: Key) => visit(value, key)]);
    },
  };
}

function connect(port: MessagePort): void {
  // Bundle code shares the worker's intrinsics. Retain the native operations without giving
  // bundle code the ability to replace them or observe the private port through a prototype.
  const send = port.postMessage.bind(port) as (reply: ScriptWorkerReply) => void;
  // Both of these methods are called below with an explicit receiver via Reflect.apply.
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const readData = Object.getOwnPropertyDescriptor(MessageEvent.prototype, "data")?.get;
  if (!readData) throw new Error("Script worker message accessor is unavailable.");
  const own = Object.hasOwn;
  const describe = Reflect.getOwnPropertyDescriptor;
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const slice = String.prototype.slice;
  const WorkerError = Error;
  const copy = scope.structuredClone.bind(scope);
  const WorkerPromise = Promise;
  const isPromise = Function.prototype[Symbol.hasInstance].bind(Promise);
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const then = Promise.prototype.then;
  const define = Object.defineProperty;
  const create = Object.create;
  const max = Math.max;
  const min = Math.min;
  const enqueueMicrotask = scope.queueMicrotask.bind(scope);
  const clock = scope.performance.now.bind(scope.performance);
  const startTimeout = scope.setTimeout.bind(scope);
  const cancelTimeout = scope.clearTimeout.bind(scope);
  const factories = registry<string, LoadedFactory>();
  const probeContexts = registry<string, ModuleExports>();
  let simulation: ReturnType<typeof createSimulation> | undefined;
  let checkpointPending = false;
  let workerFailed = false;
  let nextSliceId = 0;

  function failureMessage(error: unknown): string {
    try {
      const message: unknown = typeof error === "object" && error !== null ?
        describe(error, "message")?.value : error;
      if (typeof message === "string") return apply<string, [number, number], string>(slice, message, [0, 400]);
    } catch {
      // Inspecting a thrown proxy can itself throw.
    }
    return "Script failed.";
  }

  function stopWorker(error: unknown): void {
    if (workerFailed) return;
    workerFailed = true;
    // Keep the failure ordered after slice-begin so the host can attribute it
    // and restart from its own snapshot without applying the failed slice.
    send({ kind: "error", id: scriptWorkerFatalErrorId, message: failureMessage(error) });
  }

  async function loadFactory(request: Extract<ScriptWorkerRequest, { kind: "load" }>): Promise<void> {
    if (factories.get(request.moduleId)) return;
    const module: unknown = await import(/* @vite-ignore */ request.url);
    if (!module || typeof module !== "object" || !("default" in module) || typeof module.default !== "function") {
      throw new WorkerError("Script module has no factory.");
    }
    const imports = registry<string, true>();
    function allow(list: readonly string[]): void {
      for (let index = 0; index < list.length; index++) {
        const id = list[index];
        if (id !== undefined) imports.set(id, true);
      }
    }
    allow(request.dependencies);
    allow(request.dynamicDependencies);
    factories.set(request.moduleId, {
      create: module.default as Factory,
      dependencies: request.dependencies,
      permitsImport: (id) => imports.get(id) === true,
    });
  }

  function getFactory(moduleId: string): LoadedFactory {
    const factory = factories.get(moduleId);
    if (!factory) throw new WorkerError("Script module is not loaded.");
    return factory;
  }

  function moduleExports(instance: unknown): ModuleExports {
    if (!instance || typeof instance !== "object") throw new WorkerError("Script factory did not return exports.");
    return instance as ModuleExports;
  }

  function invoke(exports: ModuleExports | undefined, name: string, receiver: unknown, args: readonly unknown[]): unknown {
    if (!exports || !own(exports, name)) throw new WorkerError("Script export is unavailable.");
    const handler = exports[name];
    if (typeof handler !== "function") throw new WorkerError("Script export is not a function.");
    return apply(handler, receiver, args) as unknown;
  }

  function copyInvocationValue(value: unknown): unknown {
    try {
      return copy(value);
    } catch {
      throw new WorkerError("Script returned a value that could not be copied.");
    }
  }

  function report(result: ScriptRuntimeResult<unknown>, state: InvocationState,
    resultState?: "pending" | "settled"): ScriptInvocationReport {
    if (!result.ok) return { ok: false, message: failureMessage(result.error), effects: result.effects };
    if (state.rejection && !state.reported) {
      state.reported = true;
      return { ok: false, message: failureMessage(state.rejection.reason), effects: result.effects };
    }
    return { ok: true, value: result.value, effects: result.effects, ...(resultState && { resultState }) };
  }

  function finishTurn(finish: () => void): void {
    // Let immediate Promise rejections report before completing the slice. An
    // endless microtask still keeps its watchdog armed, while pending Promises
    // leave the queue empty and let this trusted task complete.
    checkpointPending = true;
    startTimeout(() => {
      checkpointPending = false;
      finish();
    }, 0);
  }

  function sendResult(id: number, value: unknown): void {
    try {
      send({ kind: "result", id, value });
    } catch {
      send({ kind: "error", id, message: "Script returned a value that could not be copied." });
    }
  }

  function publish(origin: ScriptSliceOrigin, result: ScriptRuntimeResult<unknown>, state: InvocationState,
    resultState?: "pending" | "settled"): void {
    if (workerFailed) return;
    try {
      send({ kind: "slice-done", id: origin.id, report: report(result, state, resultState) });
    } catch {
      const effects: ScriptEffects = { reads: [], writes: [], traces: [], problems: [] };
      send({ kind: "slice-done", id: origin.id,
        report: { ok: false, message: "Script effects could not be copied.", effects } });
    }
  }

  function backgroundOrigin(previous: ScriptSliceOrigin, kind: "timer" | "continuation"): ScriptSliceOrigin {
    const { contextId, moduleId, exportName, scope, source, targetId, placementId } = previous;
    return { id: ++nextSliceId, kind, contextId, moduleId, exportName, scope,
      runId: previous.runId ?? previous.id,
      ...(targetId === undefined ? {} : { targetId }),
      ...(placementId === undefined ? {} : { placementId }),
      source: kind === "timer" ? "timer" : source };
  }

  function createSimulation(snapshot: ScriptTagSnapshot) {
    const mirror = new ScriptTagMirror(snapshot);
    const contexts = registry<string, SimulationContext>();
    const placements = registry<string, SimulationPlacement>();
    const timers = registry<number, ScheduledTimer>();
    let nextTimerId = 0;
    let activeFrame: InvocationFrame | undefined;
    let paused = false;

    function runtimeSlice({ origin, items, placement, faceplateProperties }: InvocationFrame): ScriptRuntimeSlice {
      return {
        scope: origin.scope,
        startTime: mirror.startTime,
        ...(items === undefined ? {} : { items }),
        ...(placement === undefined ? {} : { placementId: placement.id }),
        ...(faceplateProperties === undefined ? {} : { faceplateProperties }),
      };
    }

    function liveFrame({ context, placement }: InvocationFrame): boolean {
      return contexts.get(context.id) === context && (placement === undefined || placements.get(placement.id) === placement);
    }

    function placementFor(context: SimulationContext, invocation: ScriptInvocation): SimulationPlacement | undefined {
      const { placementId, scope, faceplateProperties } = invocation;
      if (invocation.kind === "screen") {
        if (placementId !== undefined || faceplateProperties !== undefined) {
          throw new WorkerError("A screen invocation cannot have faceplate placement data.");
        }
        return undefined;
      }
      if (!placementId || !scope) throw new WorkerError("Faceplate invocation requires a placement and tag scope.");
      const existing = placements.get(placementId);
      if (existing) {
        if (existing.context !== context || existing.scope !== scope) throw new WorkerError("Faceplate placement scope changed.");
        return existing;
      }
      const placement = { id: placementId, context, scope };
      placements.set(placementId, placement);
      return placement;
    }

    function withFrame<T>(frame: InvocationFrame, callback: () => T): ScriptRuntimeResult<T> | undefined {
      try {
        return frame.context.api.run(runtimeSlice(frame), () => {
          activeFrame = frame;
          try {
            return callback();
          } finally {
            activeFrame = undefined;
          }
        });
      } catch (error) {
        // Handler errors are already captured in the result. A failure from
        // opening or closing a trusted lease requires a fresh worker.
        stopWorker(error);
        return undefined;
      }
    }

    function runFrame(frame: InvocationFrame, callback: () => unknown): ScriptRuntimeResult<unknown> | undefined {
      return withFrame(frame, () => {
        const value = callback();
        if (!isPromise(value)) return copyInvocationValue(value);
        const { state } = frame;
        const deliverResult = frame.origin.kind === "trigger";
        if (deliverResult) state.resultPending = true;
        void apply(then, value, [
          deliverResult ? (value: unknown) => settleTrigger(frame, value) : undefined,
          (reason: unknown) => {
            state.rejection = { reason };
            if (deliverResult) settleTrigger(frame, undefined);
          },
        ]);
        return undefined;
      });
    }

    function whenIdle(run: () => void): void {
      if (workerFailed) return;
      if (checkpointPending) startTimeout(() => whenIdle(run), 0);
      else run();
    }

    function settleTrigger(previous: InvocationFrame, value: unknown): void {
      // The foreground and any active continuation publish their effects before
      // this result. Copying the value in its own slice keeps the watchdog armed.
      startTimeout(() => whenIdle(() => {
        const { state } = previous;
        if (!liveFrame(previous) || state.reported) return;
        const origin = backgroundOrigin(previous.origin, "continuation");
        send({ kind: "slice-begin", origin });
        const result = withFrame({ ...previous, origin }, () => state.rejection ? undefined : copyInvocationValue(value));
        if (result) finishTurn(() => publish(origin, result, state, "settled"));
      }), 0);
    }

    function disarm(timer: ScheduledTimer): void {
      timer.generation++;
      if (timer.handle !== undefined) cancelTimeout(timer.handle);
      timer.handle = undefined;
    }

    function arm(timer: ScheduledTimer, timerId: number): void {
      const generation = ++timer.generation;
      timer.due = clock() + timer.remaining;
      const wait = min(timer.remaining, 0x7fff_ffff);
      timer.handle = startTimeout(() => {
        if (timer.generation !== generation) return;
        timer.handle = undefined;
        timer.remaining = max(0, timer.due - clock());
        if (timer.remaining > 0) {
          arm(timer, timerId);
          return;
        }
        whenIdle(() => {
          if (paused || timers.get(timerId) !== timer || timer.generation !== generation || !liveFrame(timer.frame)) return;
          if (timer.repeat) {
            timer.remaining = timer.delay;
            arm(timer, timerId);
          } else {
            timers.delete(timerId);
          }
          const origin = backgroundOrigin(timer.frame.origin, "timer");
          const state: InvocationState = { rejection: null, reported: false };
          send({ kind: "slice-begin", origin });
          const result = runFrame({ ...timer.frame, origin, state }, timer.callback);
          if (result) finishTurn(() => publish(origin, result, state));
        });
      }, wait);
    }

    function setPaused(next: boolean): void {
      if (paused === next) return;
      paused = next;
      const now = clock();
      timers.forEach((timer, timerId) => {
        if (paused) {
          timer.remaining = max(0, timer.due - now);
          disarm(timer);
        } else {
          arm(timer, timerId);
        }
      });
    }

    function resumeLater(previous: InvocationFrame, resume: () => void): void {
      startTimeout(() => whenIdle(() => {
        const { context, state } = previous;
        if (!liveFrame(previous)) return;
        const origin = backgroundOrigin(previous.origin, "continuation");
        const frame: InvocationFrame = { ...previous, origin };
        send({ kind: "slice-begin", origin });
        let lease: ScriptRuntimeLease;
        try { lease = context.api.begin(runtimeSlice(frame)); }
        catch (error) { stopWorker(error); return; }
        activeFrame = frame;
        let result: ScriptRuntimeResult<unknown>;
        try {
          resume();
          result = { ok: true, value: undefined, effects: lease.effects };
        } catch (error) {
          result = { ok: false, error, effects: lease.effects };
        }
        // The native await reaction was queued by resume(). Keep the lease open
        // for that reaction, then commit its tag writes before unrelated microtasks.
        enqueueMicrotask(() => {
          try { lease.close(); }
          catch (error) { stopWorker(error); }
          finally { activeFrame = undefined; }
        });
        finishTurn(() => publish(origin, result, state));
      }), 0);
    }

    function awaitOperand(operand: unknown): Promise<AwaitValue> {
      const frame = activeFrame;
      if (!frame) throw new WorkerError("Script await has no active invocation.");
      if (frame.context.kind === "faceplate") throw new WorkerError("Await is unavailable in faceplate scripts.");
      const wrapped = new WorkerPromise<AwaitValue>((resolve, reject) => {
        async function settle(caller: InvocationFrame): Promise<void> {
          let value: unknown;
          try {
            value = await operand;
          } catch (error) {
            // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- Await must throw the original reason.
            resumeLater(caller, () => reject(error));
            return;
          }
          const envelope = create(null) as { value: unknown };
          envelope.value = value;
          resumeLater(caller, () => resolve(envelope));
        }
        void settle(frame);
      });
      // Use native await's direct Promise path even if a script changes
      // Promise.prototype.constructor before this invocation.
      void define(wrapped, "constructor", { value: WorkerPromise });
      return wrapped;
    }

    function wrapReaction(candidate: unknown): unknown {
      const previous = activeFrame;
      if (!previous || typeof candidate !== "function") return candidate;
      return (value: unknown) => new WorkerPromise((resolve, reject) => {
        startTimeout(() => whenIdle(() => {
          const { state } = previous;
          if (!liveFrame(previous)) return;
          const origin = backgroundOrigin(previous.origin, "continuation");
          send({ kind: "slice-begin", origin });
          const result = withFrame({ ...previous, origin },
            () => apply(candidate, undefined, [value]) as unknown);
          if (!result) return;
          if (result.ok) resolve(result.value);
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- Preserve what the callback threw.
          else reject(result.error);
          // The outer Promise decides whether a rejection is caught or becomes
          // an invocation error. Publish the effects after that reaction turn.
          finishTurn(() => publish(origin, { ok: true, value: undefined, effects: result.effects }, state));
        }), 0);
      });
    }

    const runtime = createScriptRuntime({
      store: mirror.store,
      commitWrites: mirror.commitWrites,
      timestampOf: mirror.timestampOf,
      schedule(timer: ScriptTimerRequest): number {
        const frame = activeFrame;
        if (!frame || frame.context.api !== timer.context) throw new WorkerError("Script timer context is unavailable.");
        const timerId = ++nextTimerId;
        const scheduled: ScheduledTimer = {
          frame, callback: timer.callback, repeat: timer.repeat, delay: timer.delay, remaining: timer.delay,
          due: 0, handle: undefined, generation: 0,
        };
        timers.set(timerId, scheduled);
        if (!paused) arm(scheduled, timerId);
        return timerId;
      },
      clearTimer(id, context) {
        const timer = timers.get(id);
        if (!timer || !activeFrame || timer.frame.context.api !== context ||
            timer.frame.placement !== activeFrame.placement) return;
        disarm(timer);
        timers.delete(id);
      },
    });

    function contextFor(invocation: ScriptInvocation): SimulationContext {
      const { contextId, kind } = invocation;
      const existing = contexts.get(contextId);
      if (existing) {
        if (existing.kind !== kind) throw new WorkerError("Script context kind changed.");
        return existing;
      }
      const api = runtime.createContext(kind);
      const exportsByModule = registry<string, ModuleExports>();
      const initializing = registry<string, true>();
      function getExports(moduleId: string): ModuleExports {
        const cached = exportsByModule.get(moduleId);
        if (cached) return cached;
        if (initializing.get(moduleId)) throw new WorkerError("Cyclic script imports are unavailable.");

        const factory = getFactory(moduleId);
        initializing.set(moduleId, true);
        try {
          // Static imports initialize before the importing module. Dynamic ones
          // load their context-local namespace only through the factory callback.
          for (let index = 0; index < factory.dependencies.length; index++) {
            const dependency = factory.dependencies[index];
            if (dependency !== undefined) getExports(dependency);
          }
          const imports = (id: string): ModuleExports => {
            if (!factory.permitsImport(id)) throw new WorkerError("Script import is unavailable.");
            return getExports(id);
          };
          const { Tags, UI, HMIRuntime, Screen, Faceplate, Item } = api.globals;
          const exports = moduleExports(apply(factory.create, undefined,
            [Tags, UI, HMIRuntime, Screen, Faceplate, imports, Item, awaitOperand]));
          exportsByModule.set(moduleId, exports);
          return exports;
        } finally {
          initializing.delete(moduleId);
        }
      }
      const context = { id: contextId, kind, api, getExports };
      contexts.set(contextId, context);
      return context;
    }

    function clearContexts(): void {
      timers.forEach(disarm);
      timers.clear();
      placements.clear();
      contexts.clear();
    }

    function cancelTimers(owns: (frame: InvocationFrame) => boolean): void {
      timers.forEach((timer, timerId) => {
        if (!owns(timer.frame)) return;
        disarm(timer);
        timers.delete(timerId);
      });
    }

    return {
      close: clearContexts,
      setPaused,
      wrapReaction,
      synchronize(update: Extract<ScriptWorkerRequest, { kind: "synchronize" }>["update"]) {
        try {
          mirror.synchronize(update);
        } catch (error) {
          clearContexts();
          throw error;
        }
        if (update.scenarioStartTime !== undefined) clearContexts();
      },
      invoke(invocation: ScriptInvocation, requestId: number): void {
        const context = contextFor(invocation);
        const placement = placementFor(context, invocation);
        const receiver = invocation.kind === "screen" ? context.api.globals.Screen : undefined;
        const items = invocation.items && createScriptItemView(invocation.items);
        const { contextId, moduleId, exportName, scope, kindOfEntry, targetId, faceplateProperties } = invocation;
        const origin: ScriptSliceOrigin = { id: ++nextSliceId, kind: kindOfEntry ?? "invoke",
          contextId, moduleId, exportName, scope, source: "script", requestId,
          ...(placement === undefined ? {} : { placementId: placement.id }),
          ...(targetId === undefined ? {} : { targetId }) };
        const state: InvocationState = { rejection: null, reported: false };
        send({ kind: "slice-begin", origin });
        const result = runFrame({ context, origin, state, items, placement, faceplateProperties }, () => {
          const eventArgs = invocation.args ?? [];
          let args: readonly unknown[] = eventArgs;
          if (items?.item || invocation.triggerData !== undefined) {
            const withSnapshots = [items?.item ? context.api.itemArgument(items.item.nodeId) : undefined];
            if (invocation.triggerData !== undefined) withSnapshots[1] = context.api.triggerDataArgument(invocation.triggerData);
            const offset = withSnapshots.length;
            for (let index = 0; index < eventArgs.length; index++) withSnapshots[index + offset] = eventArgs[index];
            args = withSnapshots;
          }
          return invoke(context.getExports(moduleId), exportName, receiver, args);
        });
        if (result) finishTurn(() => publish(origin, result, state, state.resultPending && "pending"));
      },
      dropInstance(contextId: string, placementId: string): void {
        const placement = placements.get(placementId);
        if (!placement || placement.context.id !== contextId) return;
        placements.delete(placementId);
        cancelTimers((frame) => frame.placement === placement);
      },
      dropContext(id: string) {
        const context = contexts.get(id);
        if (!context) return;
        cancelTimers((frame) => frame.context === context);
        placements.forEach((placement, placementId) => {
          if (placement.context === context) placements.delete(placementId);
        });
        contexts.delete(id);
      },
    };
  }

  function initializedSimulation(): ReturnType<typeof createSimulation> {
    if (!simulation) throw new WorkerError("Script runtime is not initialized.");
    return simulation;
  }

  function execute(request: Exclude<ScriptWorkerRequest, { kind: "invoke-script" }>): unknown {
    switch (request.kind) {
      case "load":
        return loadFactory(request);
      case "instantiate":
        if (simulation) throw new WorkerError("Probe contexts are unavailable when simulating a bundle.");
        probeContexts.set(request.contextId, moduleExports(getFactory(request.moduleId).create()));
        return undefined;
      case "invoke":
        if (simulation) throw new WorkerError("Probe invocation is unavailable when simulating a bundle.");
        return invoke(probeContexts.get(request.contextId), request.exportName, undefined, request.args);
      case "initialize":
        simulation?.close();
        simulation = undefined;
        probeContexts.clear();
        simulation = createSimulation(request.snapshot);
        return undefined;
      case "synchronize":
        return initializedSimulation().synchronize(request.update);
      case "pause":
        return initializedSimulation().setPaused(request.paused);
      case "drop-instance":
        return initializedSimulation().dropInstance(request.contextId, request.placementId);
      case "drop-context":
        return initializedSimulation().dropContext(request.contextId);
    }
  }

  async function respond(request: ScriptWorkerRequest): Promise<void> {
    if (workerFailed) return;
    if (checkpointPending) {
      startTimeout(() => { void respond(request); }, 0);
      return;
    }
    try {
      if (request.kind === "invoke-script") {
        initializedSimulation().invoke(request.invocation, request.id);
        return;
      }
      const result = execute(request);
      const value = request.kind === "load" || request.kind === "invoke" ? await result : result;
      sendResult(request.id, value);
    } catch (error) {
      send({ kind: "error", id: request.id, message: failureMessage(error) });
    }
  }

  disable(AbortSignal, "timeout");
  disable(Array, "fromAsync");
  disable(EventTarget.prototype, "when");
  disable(Blob.prototype, "stream");
  // Stream instances can still be returned by native APIs. Clear each own link without touching Object.prototype.
  for (const stream of [ReadableStream, WritableStream, TransformStream]) {
    void define(stream.prototype, "constructor", { value: undefined, configurable: false, writable: false });
  }
  for (const key of removedGlobals) disable(scope, key);
  void define(WorkerPromise.prototype, "then", {
    value(this: Promise<unknown>, onFulfilled: unknown, onRejected: unknown): unknown {
      const wrap = simulation?.wrapReaction;
      return apply(then, this, wrap ? [wrap(onFulfilled), wrap(onRejected)] : [onFulfilled, onRejected]) as unknown;
    },
    configurable: false,
    writable: false,
  });
  port.addEventListener("message", (event) => {
    const request = apply(readData, event, []) as ScriptWorkerRequest;
    void respond(request);
  });
  port.start();
}

// Register before scripts can subscribe. Leave default error handling intact so the host sees worker failures.
// eslint-disable-next-line @typescript-eslint/unbound-method -- Reflect.apply supplies the event receiver.
const stopImmediatePropagation = Event.prototype.stopImmediatePropagation;
function stopGlobalEvent(event: Event): void {
  apply(stopImmediatePropagation, event, []);
}
for (const type of blockedGlobalEvents) scope.addEventListener(type, stopGlobalEvent, { capture: true });

scope.addEventListener("message", (event) => {
  const port = event.ports[0];
  if (!port) throw new Error("Script worker requires a private message port.");
  connect(port);
}, { once: true });
