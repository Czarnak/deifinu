import type { BundleTagTable } from "../bundle/types";
import { coerceTagInput, type ScalarTagValue } from "../render/bindings/tagInput";
import { tagRefKey, type TagRef, type TagStore } from "../render/bindings/tagStore";
import { compileScriptModule, type CompiledScriptModule } from "./compileScriptFactory";
import type { ScreenScripts, ScriptCatalog, ScriptEvent } from "./scriptCatalog";
import type { ScriptTagSnapshot } from "./scriptTagMirror";
import {
  hashScriptModules, hasProductionScriptPolicy, scriptTrustStore, type ScriptTrustDecision, type ScriptTrustStore,
} from "./scriptTrust";
import { ScriptWorker, ScriptWorkerTimeoutError, type ScriptWorkerObserver } from "./scriptWorker";
import type { ScriptInvocation, ScriptInvocationReport, ScriptSliceOrigin } from "./scriptWorkerProtocol";

export interface ScriptScreenInstance {
  readonly key: string;
  readonly sourcePath: string;
  readonly rootItemId: string;
}

export interface ScriptSessionProblem {
  readonly code: string;
  readonly message: string;
  readonly time: number;
  readonly invocation?: ScriptInvocation;
}

export interface ScriptSessionSnapshot {
  readonly mode: "inspect" | "run";
  readonly trust: "unverified" | "prompt" | "denied" | "allowed";
  readonly starting: boolean;
  readonly pausing: boolean;
  readonly blocked: boolean;
  readonly problems: readonly ScriptSessionProblem[];
  readonly disabled: ReadonlySet<string>;
}

type SessionWorker = Pick<ScriptWorker, "initialize" | "synchronize" | "load" | "invokeScript" | "dropContext" |
  "setPaused" | "terminate">;

interface SessionOptions {
  readonly catalog: ScriptCatalog;
  readonly store: TagStore;
  readonly tables: readonly BundleTagTable[];
  readonly desktopProduced?: boolean;
  readonly hasProductionPolicy?: () => boolean;
  readonly trustStore?: ScriptTrustStore;
  readonly hash?: typeof hashScriptModules;
  readonly createWorker?: (observers: ScriptWorkerObserver) => SessionWorker;
  readonly now?: () => number;
}

interface MountedScreen extends ScriptScreenInstance {
  readonly contextId: string;
  readonly scripts: ScreenScripts | undefined;
  loaded: boolean;
  loading: boolean;
}

type SessionTask =
  | { kind: "invoke"; invocation: ScriptInvocation; loaded?: MountedScreen }
  | { kind: "drop"; contextId: string };

interface WorkerState {
  readonly worker: SessionWorker;
  readonly loadedModules: Set<string>;
  readonly registeredScopes: Set<string>;
  readonly owners: Map<string, ScriptInvocation>;
  readonly background: Map<number, ScriptSliceOrigin>;
  initialized: boolean;
  paused: boolean;
  pauseChange?: boolean;
  draining: boolean;
  language: string;
  current?: { invocation: ScriptInvocation; started: boolean; loaded?: MountedScreen };
}

const restartLimit = 3;
const restartWindowMs = 30_000;
const problemLimit = 2_000;

const idle: ScriptSessionSnapshot = {
  mode: "inspect", trust: "unverified", starting: false, pausing: false, blocked: false, problems: [], disabled: new Set(),
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "The script request could not be completed.";
}

export function scriptHandlerKey(moduleId: string, exportName: string): string {
  return JSON.stringify([moduleId, exportName]);
}

function ownerKey({ contextId, moduleId, exportName, scope }: {
  contextId: string; moduleId: string; exportName: string; scope: string;
}): string {
  return JSON.stringify([contextId, moduleId, exportName, scope]);
}

function scalar(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value));
}

/** Owns one bundle's script runtime, independently of the selected screen. */
export class ScriptSession {
  readonly #options: SessionOptions;
  readonly #now: () => number;
  readonly #trustStore: ScriptTrustStore;
  readonly #listeners = new Set<() => void>();
  readonly #compilations = new Map<string, CompiledScriptModule>();
  readonly #refs = new Map<string, TagRef>();
  #screens = new Map<string, MountedScreen>();
  #tasks: SessionTask[] = [];
  #worker: WorkerState | undefined;
  #snapshot = idle;
  #unsubscribe: (() => void) | undefined;
  #digest: Promise<string | undefined> | undefined;
  #hash: string | undefined;
  #trustRequest = 0;
  #nextMount = 0;
  #scenarioStart = 0;
  #restarts: number[] = [];
  #pauseRequested = true;

  constructor(options: SessionOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#trustStore = options.trustStore ?? scriptTrustStore;
  }

  readonly getSnapshot = (): ScriptSessionSnapshot => this.#snapshot;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  connect(): void {
    if (this.#unsubscribe) return;
    this.#scenarioStart = this.#now();
    this.#unsubscribe = this.#options.store.subscribe((refs) => {
      if (!this.#worker) return;
      for (const ref of refs) this.#refs.set(tagRefKey(ref), ref);
      this.#schedule();
    });
    if (this.#options.desktopProduced) void this.#checkTrust();
  }

  disconnect(): void {
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    this.#trustRequest++;
    this.#pauseRequested = true;
    this.#clearWork();
    this.#shutdownWorker();
    this.#refs.clear();
    this.#restarts = [];
    this.#patch(idle);
  }

  async requestRun(): Promise<void> {
    if (!this.#canRequestRun()) return;
    const request = ++this.#trustRequest;
    this.#patch({ starting: true });
    const decision = await this.#checkTrust();
    if (request !== this.#trustRequest || !this.#unsubscribe) return;
    if (decision === "allow") this.#enterRun();
    else this.#patch({ trust: decision === "deny" ? "denied" : "prompt", starting: false });
  }

  reviewTrust(): void {
    if (!this.#canRequestRun() || this.#snapshot.trust !== "denied") return;
    this.#patch({ trust: "prompt" });
  }

  answerTrust(allow: boolean): void {
    if (!this.#unsubscribe || this.#snapshot.trust !== "prompt") return;
    if (this.#hash !== undefined) this.#trustStore.write(this.#hash, allow ? "allow" : "deny");
    if (!allow) {
      this.#patch({ trust: this.#hash === undefined ? "unverified" : "denied" });
      return;
    }
    if ((this.#options.hasProductionPolicy ?? hasProductionScriptPolicy)()) this.#enterRun();
    else this.#patch({ trust: "unverified" });
  }

  dismissTrust(): void {
    if (this.#snapshot.trust !== "prompt") return;
    this.#patch({ trust: this.#hash !== undefined && this.#trustStore.read(this.#hash) === "deny" ? "denied" :
      "unverified" });
  }

  inspect(): void {
    this.#trustRequest++;
    this.#pauseRequested = true;
    this.dismissTrust();
    this.#tasks = this.#tasks.filter((task) => {
      if (task.kind === "drop") return true;
      if (task.loaded) task.loaded.loading = false;
      return false;
    });
    const pausing = this.#worker !== undefined && (!this.#worker.paused || this.#worker.pauseChange === false);
    this.#patch({ starting: false, pausing, ...(!pausing && { mode: "inspect" }),
      ...(this.#hash === undefined && { trust: "unverified" }) });
    this.#schedule();
  }

  setInstances(instances: readonly ScriptScreenInstance[]): void {
    const next = new Map<string, MountedScreen>();
    for (const instance of instances) {
      const current = this.#screens.get(instance.key);
      if (current?.sourcePath === instance.sourcePath && current.rootItemId === instance.rootItemId) {
        next.set(instance.key, current);
        continue;
      }
      next.set(instance.key, { ...instance, contextId: `screen:${++this.#nextMount}:events`,
        scripts: this.#options.catalog.screens.get(instance.sourcePath), loaded: false, loading: false });
    }
    for (const [key, previous] of this.#screens) {
      if (next.get(key) === previous) continue;
      if (!this.#pauseRequested && previous.loaded) this.#appendEvent(previous, previous.rootItemId, "Unloaded");
      if (this.#worker) this.#tasks.push({ kind: "drop", contextId: previous.contextId });
    }
    this.#screens = next;
    if (!this.#pauseRequested) this.#queueLoaded();
    this.#schedule();
  }

  invokeEvent(instanceKey: string, itemId: string, event: string, args?: readonly unknown[]): void {
    if (this.#pauseRequested || this.#snapshot.starting) return;
    const instance = this.#screens.get(instanceKey);
    if (instance) this.#appendEvent(instance, itemId, event, args);
    this.#schedule();
  }

  resetFromStore(): void {
    this.#scenarioStart = this.#now();
    this.#resynchronize();
  }

  #patch(changes: Partial<ScriptSessionSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...changes };
    this.#listeners.forEach((listener) => listener());
  }

  #canRequestRun(): boolean {
    if (!this.#unsubscribe || this.#snapshot.mode === "run" || this.#snapshot.starting || this.#snapshot.blocked ||
        this.#snapshot.trust === "prompt") return false;
    if ((this.#options.hasProductionPolicy ?? hasProductionScriptPolicy)()) return true;
    this.#problem("script-policy-unavailable", "Run requires the production build's script security policy.");
    return false;
  }

  async #checkTrust(): Promise<ScriptTrustDecision | undefined> {
    this.#digest ??= (this.#options.hash ?? hashScriptModules)(this.#options.catalog.modules.values());
    this.#hash = await this.#digest;
    if (this.#hash === undefined || !this.#unsubscribe) return undefined;
    const decision = this.#trustStore.read(this.#hash);
    if (decision !== undefined || !this.#options.desktopProduced) return decision;
    this.#trustStore.write(this.#hash, "allow");
    return "allow";
  }

  #enterRun(): void {
    this.#pauseRequested = false;
    this.#patch({ mode: "run", trust: "allowed", starting: true, pausing: false, disabled: new Set() });
    this.#resumeWorker();
  }

  #resumeWorker(): void {
    if (!this.#worker) {
      if (!(this.#options.hasProductionPolicy ?? hasProductionScriptPolicy)()) {
        this.#pauseRequested = true;
        this.#patch({ mode: "inspect", starting: false, pausing: false });
        this.#problem("script-policy-unavailable", "Run requires the production build's script security policy.");
        return;
      }
      try {
        const construction: { state?: WorkerState } = {};
        const worker = (this.#options.createWorker ?? ((observers) => new ScriptWorker(observers)))({
          onBegin: (origin) => { if (construction.state) this.#begin(construction.state, origin); },
          onBackgroundReport: (origin, report) => {
            if (construction.state) this.#backgroundReport(construction.state, origin, report);
          },
          onStopped: (error, origin) => { if (construction.state) this.#stopped(construction.state, error, origin); },
        });
        construction.state = { worker, loadedModules: new Set(), registeredScopes: new Set(), owners: new Map(),
          background: new Map(), initialized: false, paused: false, draining: false, language: "" };
        this.#worker = construction.state;
      } catch (error) {
        this.#pauseRequested = true;
        this.#patch({ mode: "inspect", starting: false, pausing: false });
        this.#problem("script-worker-error", errorText(error));
        return;
      }
    }
    this.#queueLoaded();
    this.#schedule();
  }

  #handler(instance: MountedScreen, event: ScriptEvent, args?: readonly unknown[]): ScriptInvocation | undefined {
    if (!event.moduleId || !event.source) return undefined;
    return { contextId: instance.contextId, moduleId: event.moduleId, kind: "screen",
      scope: this.#options.store.screenScope(instance.sourcePath), exportName: event.functionName,
      ...(args && { args }) };
  }

  #appendEvent(instance: MountedScreen, itemId: string, eventName: string, args?: readonly unknown[]): void {
    for (const event of instance.scripts?.events ?? []) {
      if (event.itemId !== itemId || event.event !== eventName) continue;
      const invocation = this.#handler(instance, event, args);
      if (invocation) this.#tasks.push({ kind: "invoke", invocation });
    }
  }

  #queueLoaded(): void {
    for (const instance of this.#screens.values()) {
      if (instance.loading || instance.loaded) continue;
      const event = instance.scripts?.events.find((candidate) =>
        candidate.itemId === instance.rootItemId && candidate.event === "Loaded");
      const invocation = event && this.#handler(instance, event);
      if (!invocation) instance.loaded = true;
      else {
        instance.loading = true;
        this.#tasks.push({ kind: "invoke", invocation, loaded: instance });
      }
    }
  }

  #clearWork(): void {
    this.#tasks = [];
    for (const instance of this.#screens.values()) {
      instance.loaded = false;
      instance.loading = false;
    }
  }

  #shutdownWorker(): void {
    const state = this.#worker;
    this.#worker = undefined;
    state?.worker.terminate();
  }

  #resynchronize(): void {
    this.#clearWork();
    this.#refs.clear();
    this.#shutdownWorker();
    if (!this.#pauseRequested) {
      this.#patch({ starting: true });
      this.#resumeWorker();
    } else if (this.#snapshot.pausing) this.#patch({ mode: "inspect", pausing: false });
  }

  #schedule(): void {
    const state = this.#worker;
    if (!state || state.draining) return;
    state.draining = true;
    void this.#drain(state).catch((error: unknown) => this.#stopped(state, error instanceof Error ? error :
      new Error(errorText(error)))).finally(() => {
      state.draining = false;
      if (state === this.#worker && (this.#tasks.length > 0 || this.#refs.size > 0 ||
          state.paused !== this.#pauseRequested)) this.#schedule();
    });
  }

  async #drain(state: WorkerState): Promise<void> {
    while (state === this.#worker) {
      await this.#mirror(state);
      if (state !== this.#worker) return;
      const paused = this.#pauseRequested;
      if (state.paused !== paused) {
        state.pauseChange = paused;
        await state.worker.setPaused(paused);
        if (state !== this.#worker) return;
        state.paused = paused;
        delete state.pauseChange;
        if (paused) this.#patch({ mode: "inspect", pausing: false });
        continue;
      }
      if (this.#refs.size > 0) continue;
      if (this.#snapshot.starting && !paused) this.#patch({ starting: false });
      const task = this.#tasks.shift();
      if (!task) return;
      if (task.kind === "drop") {
        await state.worker.dropContext(task.contextId);
        for (const [key, invocation] of state.owners) {
          if (invocation.contextId === task.contextId) state.owners.delete(key);
        }
      } else if (!paused) {
        try { await this.#invoke(state, task); }
        finally { if (task.loaded && state === this.#worker) task.loaded.loading = false; }
      }
    }
  }

  async #mirror(state: WorkerState): Promise<void> {
    const { store, tables } = this.#options;
    const registrations = store.snapshotScriptRegistrations().filter(({ scope }) => !state.registeredScopes.has(scope));
    const refs = [...this.#refs.values()];
    this.#refs.clear();
    const language = store.language;
    if (!state.initialized) {
      const snapshot: ScriptTagSnapshot = { tables, language, registrations, values: store.snapshotScriptValues(),
        startTime: this.#scenarioStart };
      await state.worker.initialize(snapshot);
      state.initialized = true;
    } else if (refs.length || registrations.length || language !== state.language) {
      await state.worker.synchronize({ language, registrations, values: store.snapshotScriptValues(refs) });
    }
    state.language = language;
    for (const { scope } of registrations) state.registeredScopes.add(scope);
  }

  #compile(moduleId: string): CompiledScriptModule {
    let program = this.#compilations.get(moduleId);
    if (program) return program;
    const { catalog } = this.#options;
    const module = catalog.modules.get(moduleId);
    if (!module) throw new Error("Script module is unavailable.");
    program = compileScriptModule(module.source, (name) => catalog.globals.get(name)?.id, { instrumentAwait: true });
    this.#compilations.set(moduleId, program);
    return program;
  }

  #programs(moduleId: string) {
    const programs = new Map<string, CompiledScriptModule>();
    const pending = [moduleId];
    while (pending.length > 0) {
      const id = pending.pop()!;
      if (programs.has(id)) continue;
      const program = this.#compile(id);
      programs.set(id, program);
      for (const dependency of program.dependencies) pending.push(dependency);
      for (const dependency of program.dynamicDependencies) pending.push(dependency);
    }
    return programs;
  }

  async #invoke(state: WorkerState, task: Extract<SessionTask, { kind: "invoke" }>): Promise<void> {
    const { invocation, loaded } = task;
    if (this.#snapshot.disabled.has(scriptHandlerKey(invocation.moduleId, invocation.exportName))) {
      if (loaded) loaded.loaded = true;
      return;
    }
    let programs: Map<string, CompiledScriptModule>;
    try { programs = this.#programs(invocation.moduleId); }
    catch (error) {
      if (loaded) loaded.loaded = true;
      this.#problem("script-compilation-error", errorText(error), invocation);
      return;
    }
    const current = { invocation, started: false, ...(loaded && { loaded }) };
    state.current = current;
    try {
      for (const [id, program] of programs) {
        if (state.loadedModules.has(id)) continue;
        await state.worker.load(id, program);
        if (state !== this.#worker) return;
        state.loadedModules.add(id);
      }
      // Tag edits may arrive while the worker is importing factories.
      while (this.#refs.size > 0 && !this.#pauseRequested && state === this.#worker) {
        await this.#mirror(state);
      }
      if (this.#pauseRequested || state !== this.#worker) return;
      const result = await state.worker.invokeScript(invocation);
      if (state === this.#worker && current.started) this.#applyReport(state, invocation, result, "script");
    } catch (error) {
      this.#stopped(state, error instanceof Error ? error : new Error(errorText(error)));
    } finally {
      delete state.current;
    }
  }

  #begin(state: WorkerState, origin: ScriptSliceOrigin): void {
    if (state !== this.#worker) return;
    const key = ownerKey(origin);
    if (origin.kind === "invoke" || origin.kind === "trigger") {
      if (!state.current || state.current.started || ownerKey(state.current.invocation) !== key) return;
      state.current.started = true;
      if (state.current.loaded) state.current.loaded.loaded = true;
      state.owners.set(key, state.current.invocation);
    } else if ((origin.kind !== "timer" || !state.paused) && state.owners.has(key)) {
      state.background.set(origin.id, origin);
    }
  }

  #backgroundReport(state: WorkerState, origin: ScriptSliceOrigin, report: ScriptInvocationReport): void {
    if (state !== this.#worker) return;
    const started = state.background.get(origin.id);
    if (!started || started.kind !== origin.kind || started.source !== origin.source ||
        ownerKey(started) !== ownerKey(origin)) return;
    state.background.delete(origin.id);
    const owner = state.owners.get(ownerKey(origin));
    if (owner) this.#applyReport(state, owner, report, origin.source);
  }

  #applyReport(state: WorkerState, invocation: ScriptInvocation, report: ScriptInvocationReport,
    source: "script" | "timer"): void {
    const { store } = this.#options;
    const staged = new Map<string, ScalarTagValue>();
    const writes: { ref: TagRef; value: ScalarTagValue }[] = [];
    for (const effect of report.effects.writes) {
      if (!effect || typeof effect.path !== "string" || !effect.ref || !scalar(effect.value) ||
          !scalar(effect.previousValue)) {
        this.#mirrorDiverged(invocation);
        return;
      }
      const ref = { scope: invocation.scope, path: effect.path };
      const current = store.read(ref);
      const key = current && tagRefKey(current.ref);
      if (!current || key === undefined || current.ref.scope !== effect.ref.scope || current.ref.path !== effect.ref.path ||
          current.ref.path === "@UserName" || current.ref.path === "@CurrentLanguage" ||
          (staged.get(key) ?? current.value) !== effect.previousValue ||
          coerceTagInput(current.dataType, effect.value) !== effect.value) {
        this.#mirrorDiverged(invocation);
        return;
      }
      staged.set(key, effect.value);
      writes.push({ ref, value: effect.value });
    }
    for (const { ref, value } of writes) {
      if (state !== this.#worker) return;
      const applied = store.write(ref, value, source, invocation.exportName);
      if (!applied.ok || store.read(ref)?.value !== value) {
        this.#mirrorDiverged(invocation);
        return;
      }
    }
    for (const problem of report.effects.problems) {
      if (problem && typeof problem.code === "string" && typeof problem.message === "string") {
        this.#problem(problem.code, problem.message, invocation);
      }
    }
    if (!report.ok) this.#problem("script-error", report.message, invocation);
  }

  #mirrorDiverged(invocation: ScriptInvocation): void {
    this.#disable(invocation);
    this.#problem("script-mirror-diverged", "A script write disagreed with the simulator. The worker was resynchronized.", invocation);
    this.#resynchronize();
  }

  #stopped(state: WorkerState, error: Error, origin?: ScriptSliceOrigin): void {
    if (state !== this.#worker) return;
    const invocation = origin ? state.owners.get(ownerKey(origin)) : state.current?.started ? state.current.invocation : undefined;
    const dropped = this.#tasks.filter(({ kind }) => kind === "invoke").length +
      (state.current && !state.current.started ? 1 : 0);
    const time = this.#now();
    this.#restarts = this.#restarts.filter((prior) => time - prior < restartWindowMs);
    this.#restarts.push(time);
    this.#shutdownWorker();
    this.#clearWork();
    if (invocation) this.#disable(invocation);
    this.#problem(error instanceof ScriptWorkerTimeoutError ? "script-worker-timeout" : "script-worker-error",
      errorText(error), invocation);
    if (dropped > 0) this.#problem("script-invocations-dropped", `${dropped} queued script invocation${dropped === 1 ? " was" : "s were"} dropped.`);
    if (this.#restarts.length >= restartLimit) {
      this.#pauseRequested = true;
      this.#patch({ mode: "inspect", starting: false, pausing: false, blocked: true });
      this.#problem("script-worker-restart-limit", "Run stopped after three worker interruptions within 30 seconds.");
    } else if (!this.#pauseRequested) {
      this.#patch({ starting: true });
      this.#resumeWorker();
    } else if (this.#snapshot.pausing) this.#patch({ mode: "inspect", pausing: false });
  }

  #disable({ moduleId, exportName }: ScriptInvocation): void {
    this.#patch({ disabled: new Set([...this.#snapshot.disabled, scriptHandlerKey(moduleId, exportName)]) });
  }

  #problem(code: string, message: string, invocation?: ScriptInvocation): void {
    const problem: ScriptSessionProblem = { code, message, time: this.#now(), ...(invocation && { invocation }) };
    this.#patch({ problems: [...this.#snapshot.problems.slice(1 - problemLimit), problem] });
  }
}
