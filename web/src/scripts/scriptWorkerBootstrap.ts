/// <reference lib="webworker" />

import {
  createScriptRuntime, type ScriptRuntimeContext, type ScriptRuntimeResult, type ScriptTimerRequest,
} from "./scriptRuntime";
import { ScriptTagMirror, type ScriptTagSnapshot } from "./scriptTagMirror";
import type {
  ScriptInvocation, ScriptInvocationReport, ScriptTimerOrigin, ScriptWorkerReply, ScriptWorkerRequest,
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

interface ScheduledTimer {
  context: ScriptRuntimeContext;
  cancel: () => void;
}

interface InvocationValue {
  value: unknown;
  rejection: { reason: unknown } | null;
}

const scope = globalThis as unknown as DedicatedWorkerGlobalScope;

const removedGlobals = [
  "fetch", "XMLHttpRequest", "WebSocket", "WebSocketStream", "WebTransport", "EventSource", "FontFace", "fonts",
  "Worker", "SharedWorker", "indexedDB", "caches", "BroadcastChannel", "chrome", "postMessage", "onmessage", "close",
  "setTimeout", "clearTimeout", "setInterval", "clearInterval", "requestAnimationFrame", "cancelAnimationFrame",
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
  const isPromise = Function.prototype[Symbol.hasInstance].bind(Promise);
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const then = Promise.prototype.then;
  const startTimeout = scope.setTimeout.bind(scope);
  const startInterval = scope.setInterval.bind(scope);
  const cancelTimeout = scope.clearTimeout.bind(scope);
  const cancelInterval = scope.clearInterval.bind(scope);
  const factories = registry<string, LoadedFactory>();
  const probeContexts = registry<string, ModuleExports>();
  let simulation: ReturnType<typeof createSimulation> | undefined;
  let checkpointPending = false;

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

  function invocationValue(value: unknown): InvocationValue {
    if (isPromise(value)) {
      const observed: InvocationValue = { value: undefined, rejection: null };
      void apply(then, value, [undefined, (reason: unknown) => { observed.rejection = { reason }; }]);
      return observed;
    }
    try {
      return { value: copy(value), rejection: null };
    } catch {
      throw new WorkerError("Script returned a value that could not be copied.");
    }
  }

  function report(result: ScriptRuntimeResult<InvocationValue>): ScriptInvocationReport {
    if (!result.ok) return { ok: false, message: failureMessage(result.error), effects: result.effects };
    if (result.value.rejection) {
      return { ok: false, message: failureMessage(result.value.rejection.reason), effects: result.effects };
    }
    return { ok: true, value: result.value.value, effects: result.effects };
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

  function createSimulation(snapshot: ScriptTagSnapshot) {
    const mirror = new ScriptTagMirror(snapshot);
    const contexts = registry<string, SimulationContext>();
    const timerOwners = registry<ScriptRuntimeContext, SimulationContext>();
    const timers = registry<number, ScheduledTimer>();
    let nextTimerId = 0;
    const runtime = createScriptRuntime({
      store: mirror.store,
      timestampOf: mirror.timestampOf,
      schedule(timer: ScriptTimerRequest): number {
        const context = timerOwners.get(timer.context);
        if (!context) throw new WorkerError("Script timer context is unavailable.");
        const timerId = ++nextTimerId;
        const origin: ScriptTimerOrigin = { timerId, contextId: context.id, scope: timer.slice.scope };
        let deferred = false;
        const runTimer = () => {
          if (!timers.get(timerId)) return;
          if (checkpointPending) {
            deferred = true;
            startTimeout(() => {
              deferred = false;
              runTimer();
            }, 0);
            return;
          }
          if (!timer.repeat) timers.delete(timerId);
          send({ kind: "timer-begin", origin });
          const result = context.api.run({ scope: origin.scope, startTime: mirror.startTime },
            () => invocationValue(timer.callback()));
          finishTurn(() => send({ kind: "timer-done", report: { ...origin, result: report(result) } }));
        };
        const tick = () => { if (!deferred) runTimer(); };
        const handle = timer.repeat ? startInterval(tick, timer.delay) : startTimeout(tick, timer.delay);
        timers.set(timerId, { context: timer.context, cancel: () => {
          if (timer.repeat) cancelInterval(handle);
          else cancelTimeout(handle);
        } });
        return timerId;
      },
      clearTimer(id, context) {
        const timer = timers.get(id);
        if (!timer || timer.context !== context) return;
        timer.cancel();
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
          const { Tags, UI, HMIRuntime, Screen, Faceplate } = api.globals;
          const exports = moduleExports(apply(factory.create, undefined, [Tags, UI, HMIRuntime, Screen, Faceplate, imports]));
          exportsByModule.set(moduleId, exports);
          return exports;
        } finally {
          initializing.delete(moduleId);
        }
      }
      const context = { id: contextId, kind, api, getExports };
      contexts.set(contextId, context);
      timerOwners.set(api, context);
      return context;
    }

    function clearContexts(): void {
      timers.forEach((timer) => timer.cancel());
      timers.clear();
      timerOwners.clear();
      contexts.clear();
    }

    return {
      close: clearContexts,
      synchronize(update: Extract<ScriptWorkerRequest, { kind: "synchronize" }>["update"]) {
        try {
          mirror.synchronize(update);
        } catch (error) {
          clearContexts();
          throw error;
        }
        if (update.scenarioStartTime !== undefined) clearContexts();
      },
      invoke(invocation: ScriptInvocation): ScriptRuntimeResult<InvocationValue> {
        const startTime = mirror.startTime;
        const context = contextFor(invocation);
        const receiver = invocation.kind === "screen" ? context.api.globals.Screen : undefined;
        return context.api.run({ scope: invocation.scope, startTime }, () =>
          invocationValue(invoke(context.getExports(invocation.moduleId), invocation.exportName,
            receiver, invocation.args ?? [])));
      },
      dropContext(id: string) {
        const context = contexts.get(id);
        if (!context) return;
        timers.forEach((timer, timerId) => {
          if (timer.context !== context.api) return;
          timer.cancel();
          timers.delete(timerId);
        });
        timerOwners.delete(context.api);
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
      case "drop-context":
        return initializedSimulation().dropContext(request.contextId);
    }
  }

  async function respond(request: ScriptWorkerRequest): Promise<void> {
    if (checkpointPending) {
      startTimeout(() => { void respond(request); }, 0);
      return;
    }
    try {
      if (request.kind === "invoke-script") {
        const result = initializedSimulation().invoke(request.invocation);
        finishTurn(() => sendResult(request.id, report(result)));
        return;
      }
      const result = execute(request);
      const value = request.kind === "load" || request.kind === "invoke" ? await result : result;
      sendResult(request.id, value);
    } catch (error) {
      send({ kind: "error", id: request.id, message: failureMessage(error) });
    }
  }

  for (const key of removedGlobals) disable(scope, key);
  disable(scope.navigator, "storage");
  port.addEventListener("message", (event) => {
    const request = apply(readData, event, []) as ScriptWorkerRequest;
    void respond(request);
  });
  port.start();
}

scope.addEventListener("message", (event) => {
  const port = event.ports[0];
  if (!port) throw new Error("Script worker requires a private message port.");
  connect(port);
}, { once: true });
