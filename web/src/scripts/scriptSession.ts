import type { BundleTagTable } from "../bundle/types";
import { coerceTagInput, type ScalarTagValue } from "../render/bindings/tagInput";
import { tagRefKey, type TagRef, type TagStore } from "../render/bindings/tagStore";
import { compileScriptModule, type CompiledScriptModule } from "./compileScriptFactory";
import type { ScriptApiTarget } from "./scriptApiInventory";
import type { ScreenScripts, ScriptCatalog, ScriptDynamization, ScriptEvent } from "./scriptCatalog";
import { normalizeScriptItemWrite } from "./scriptItemValues";
import type { ScriptTagSnapshot } from "./scriptTagMirror";
import { scriptCycleMilliseconds, ScriptTriggerScheduler, type ScriptTriggerTarget } from "./scriptTriggers";
import {
  hashScriptModules, hasProductionScriptPolicy, scriptTrustStore, type ScriptTrustDecision, type ScriptTrustStore,
} from "./scriptTrust";
import { ScriptWorker, ScriptWorkerTimeoutError, type ScriptWorkerObserver } from "./scriptWorker";
import type {
  ScriptInvocation, ScriptInvocationReport, ScriptItemsSnapshot, ScriptItemWrite, ScriptSliceOrigin, ScriptUiEffect,
} from "./scriptWorkerProtocol";
import { isScriptTraceTime, isScriptUiEffect } from "./scriptWorkerProtocol";

export interface ScriptScreenInstance {
  readonly key: string;
  readonly sourcePath: string;
  readonly rootItemId: string;
  readonly snapshotItems?: (sourceItemId: string) => ScriptItemsSnapshot | undefined;
  readonly applyItemWrites?: (writes: readonly ScriptItemWrite[]) => void;
  readonly recordScriptResult?: (target: ScriptDynamization, result: unknown, time: number) => void | string;
  readonly onRetired?: () => void;
}

export interface ScriptUiOrigin {
  readonly sourcePath: string;
  readonly instanceKey: string;
}

export interface ScriptUiProblem {
  readonly code: string;
  readonly message: string;
}

export type ScriptProblemSeverity = "error" | "warning" | "info";
export type ScriptTraceSeverity = 0 | 1 | 2 | 3 | 4;

export interface ScriptProblemTarget extends ScriptApiTarget {
  readonly instanceKey?: string;
}

export interface ScriptProblem {
  readonly id: string;
  readonly code: string;
  readonly message: string;
  readonly severity: ScriptProblemSeverity;
  readonly time: number;
  readonly count: number;
  readonly stopped: boolean;
  readonly script?: string;
  readonly target?: ScriptProblemTarget;
}

export interface ScriptTraceEntry {
  readonly id: string;
  readonly time: number;
  readonly severity: ScriptTraceSeverity;
  readonly script: string;
  readonly message: string;
  readonly target?: ScriptProblemTarget;
}

export interface ScriptSessionSnapshot {
  readonly mode: "inspect" | "run";
  readonly trust: "unverified" | "prompt" | "denied" | "allowed";
  readonly starting: boolean;
  readonly pausing: boolean;
  readonly blocked: boolean;
  readonly problems: readonly ScriptProblem[];
  readonly stoppedProblemIds: ReadonlySet<string>;
  readonly trace: readonly ScriptTraceEntry[];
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
  readonly applyUiEffects?: (origin: ScriptUiOrigin, effects: readonly ScriptUiEffect[]) => readonly ScriptUiProblem[] | void;
}

interface MountedScreen extends Pick<ScriptScreenInstance, "key" | "sourcePath" | "rootItemId"> {
  readonly contextId: string;
  readonly triggerContextId: string;
  readonly scripts: ScreenScripts | undefined;
  readonly hasUnloadedHandler: boolean;
  scene: ScriptScreenInstance;
  unloadItems?: ScriptItemsSnapshot;
  loaded: boolean;
  loading: boolean;
}

interface InvocationOwner extends Pick<ScriptInvocation, "contextId" | "moduleId" | "exportName" | "scope" | "targetId"> {
  readonly target: ScriptProblemTarget;
  readonly screen: MountedScreen;
  readonly trigger?: ScriptTriggerTarget;
}

type ItemAccess = ReadonlyMap<string, ReadonlySet<string>>;

interface ItemGrant {
  readonly id: number;
  readonly access: ItemAccess;
}

interface AdmittedOwner {
  readonly owner: InvocationOwner;
  readonly itemAccess?: ItemAccess;
  readonly runId?: number;
}

interface InvokeTask {
  readonly kind: "invoke";
  readonly invocation: ScriptInvocation;
  readonly owner: InvocationOwner;
  readonly loaded?: MountedScreen;
}

type SessionTask = InvokeTask | { kind: "drop"; contextId: string } | { kind: "retire"; screen: MountedScreen };

interface WorkerState {
  readonly worker: SessionWorker;
  readonly loadedModules: Set<string>;
  readonly registeredScopes: Set<string>;
  readonly owners: Map<string, AdmittedOwner>;
  readonly background: Map<number, ScriptSliceOrigin>;
  readonly itemGrants: Map<string, Map<string, ItemGrant>>;
  nextItemGrant: number;
  initialized: boolean;
  paused: boolean;
  pauseChange?: boolean;
  draining: boolean;
  language: string;
  current?: { invocation: ScriptInvocation; admitted: AdmittedOwner; started: boolean; loaded?: MountedScreen };
}

const restartLimit = 3;
const restartWindowMs = 30_000;
const problemLimit = 2_000;
const traceLimit = 2_000;

const warnings = new Set(["unresolved-tag", "invalid-tag-value", "own-trigger-write", "script-invocations-dropped"]);
const info = new Set(["not-simulated", "ui-call-ignored"]);
const stoppedCodes = new Set([
  "script-compilation-error", "script-error", "script-worker-timeout", "script-worker-error", "script-mirror-diverged",
  "script-item-write-rejected", "script-ui-effect-rejected",
]);

const idle: ScriptSessionSnapshot = {
  mode: "inspect", trust: "unverified", starting: false, pausing: false, blocked: false, problems: [], trace: [],
  disabled: new Set(), stoppedProblemIds: new Set(),
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : "The script request could not be completed.";
}

export function scriptHandlerKey(moduleId: string, exportName: string): string {
  return JSON.stringify([moduleId, exportName]);
}

function ownerKey({ contextId, moduleId, exportName, scope, targetId }: Pick<ScriptInvocation,
  "contextId" | "moduleId" | "exportName" | "scope" | "targetId">): string {
  return JSON.stringify([contextId, moduleId, exportName, scope, targetId]);
}

function scalar(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value));
}

function problemKey({ code, message, script, target }: Pick<ScriptProblem, "code" | "message" | "script" | "target">): string {
  return JSON.stringify([code, message, script, target?.kind, target?.sourcePath, target?.itemId, target?.instanceKey,
    target?.event, target?.property]);
}

function traceSeverity(value: number): value is ScriptTraceSeverity {
  return Number.isInteger(value) && value >= 0 && value <= 4;
}

/** Owns one bundle's script runtime, independently of the selected screen. */
export class ScriptSession {
  readonly #options: SessionOptions;
  readonly #now: () => number;
  readonly #trustStore: ScriptTrustStore;
  readonly #listeners = new Set<() => void>();
  readonly #compilations = new Map<string, CompiledScriptModule>();
  readonly #refs = new Map<string, TagRef>();
  readonly #activeStops = new Map<string, { problemId: string; contextId: string }>();
  readonly #triggers: ScriptTriggerScheduler;
  readonly #retirements = new Map<MountedScreen, () => void>();
  #applyUiEffects: SessionOptions["applyUiEffects"];
  #replayingTrigger: { readonly target: ScriptTriggerTarget; ownChange: boolean } | undefined;
  #screens = new Map<string, MountedScreen>();
  #tasks: SessionTask[] = [];
  #worker: WorkerState | undefined;
  #snapshot = idle;
  #unsubscribe: (() => void) | undefined;
  #digest: Promise<string | undefined> | undefined;
  #hash: string | undefined;
  #trustRequest = 0;
  #nextMount = 0;
  #nextDiagnostic = 0;
  #scenarioStart = 0;
  #restarts: number[] = [];
  #pauseRequested = true;

  constructor(options: SessionOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#trustStore = options.trustStore ?? scriptTrustStore;
    this.#triggers = new ScriptTriggerScheduler(options.store, () => this.#schedule());
    this.#applyUiEffects = options.applyUiEffects;
  }

  readonly getSnapshot = (): ScriptSessionSnapshot => this.#snapshot;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  };

  setUiEffectHandler(handler: SessionOptions["applyUiEffects"]): void {
    this.#applyUiEffects = handler;
  }

  connect(): void {
    if (this.#unsubscribe) return;
    this.#scenarioStart = this.#now();
    this.#unsubscribe = this.#options.store.subscribe((refs) => {
      const replay = this.#replayingTrigger;
      if (this.#triggers.changed(refs, replay?.target) && replay) replay.ownChange = true;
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
    this.#triggers.setRunning(false);
    this.#clearWork();
    this.#shutdownWorker();
    this.#refs.clear();
    this.#activeStops.clear();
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
    this.#triggers.setRunning(false);
    this.dismissTrust();
    this.#tasks = this.#tasks.filter((task) => {
      if (task.kind !== "invoke") return true;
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
    const retired: { screen: MountedScreen; callback: () => void }[] = [];
    for (const instance of instances) {
      const current = this.#screens.get(instance.key);
      if (current?.sourcePath === instance.sourcePath && current.rootItemId === instance.rootItemId) {
        current.scene = instance;
        this.#rememberUnloadItems(current);
        next.set(instance.key, current);
        continue;
      }
      const scripts = this.#options.catalog.screens.get(instance.sourcePath);
      const mountId = ++this.#nextMount;
      const mounted: MountedScreen = { key: instance.key, sourcePath: instance.sourcePath, rootItemId: instance.rootItemId,
        scene: instance, contextId: `screen:${mountId}:events`, triggerContextId: `screen:${mountId}:dynamizations`,
        scripts, loaded: false, loading: false,
        hasUnloadedHandler: scripts?.events.some(({ event, itemId, source }) =>
          event === "Unloaded" && itemId === instance.rootItemId && source !== undefined) ?? false };
      this.#rememberUnloadItems(mounted);
      next.set(instance.key, mounted);
    }
    for (const [key, previous] of this.#screens) {
      if (next.get(key) === previous) continue;
      if (!this.#pauseRequested && previous.loaded) this.#appendEvent(previous, previous.rootItemId, "Unloaded");
      if (this.#worker) this.#tasks.push({ kind: "drop", contextId: previous.contextId });
      if (this.#worker && previous.scripts?.dynamizations.length) {
        this.#tasks.push({ kind: "drop", contextId: previous.triggerContextId });
      }
      if (previous.scene.onRetired) {
        retired.push({ screen: previous, callback: previous.scene.onRetired });
      }
      this.#retireStops(previous.contextId);
      this.#retireStops(previous.triggerContextId);
      this.#triggers.removeContext(previous.triggerContextId);
    }
    for (const [key, mounted] of next) {
      if (this.#screens.get(key) !== mounted) this.#registerTriggers(mounted);
    }
    this.#screens = next;
    // A popup can own scopes used by other placements removed in the same update.
    // Their Unloaded and context-drop tasks must finish before the popup retires.
    for (const { screen, callback } of retired) {
      this.#retirements.set(screen, callback);
      if (this.#worker) this.#tasks.push({ kind: "retire", screen });
      else this.#finishRetirement(screen);
    }
    if (!this.#pauseRequested) this.#queueLoaded();
    this.#schedule();
  }

  invokeEvent(instanceKey: string, itemId: string, event: string, args?: readonly unknown[]): void {
    if (this.#pauseRequested || this.#snapshot.starting) return;
    const instance = this.#screens.get(instanceKey);
    if (instance) this.#appendEvent(instance, itemId, event, args);
    this.#schedule();
  }

  #rememberUnloadItems(screen: MountedScreen): void {
    if (!screen.hasUnloadedHandler || !screen.scene.snapshotItems) return;
    const snapshot = screen.scene.snapshotItems(screen.rootItemId);
    if (snapshot) screen.unloadItems = snapshot;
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
    this.#activeStops.clear();
    this.#patch({ mode: "run", trust: "allowed", starting: true, pausing: false, disabled: new Set(),
      stoppedProblemIds: new Set() });
    this.#resumeWorker();
  }

  #resumeWorker(): void {
    if (!this.#worker) {
      if (!(this.#options.hasProductionPolicy ?? hasProductionScriptPolicy)()) {
        this.#pauseRequested = true;
        this.#triggers.setRunning(false);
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
          background: new Map(), itemGrants: new Map(), nextItemGrant: 0,
          initialized: false, paused: false, draining: false, language: "" };
        this.#worker = construction.state;
      } catch (error) {
        this.#pauseRequested = true;
        this.#triggers.setRunning(false);
        this.#patch({ mode: "inspect", starting: false, pausing: false });
        this.#problem("script-worker-error", errorText(error));
        return;
      }
    }
    this.#queueLoaded();
    this.#triggers.setRunning(true);
    this.#schedule();
  }

  #handler(instance: MountedScreen, event: ScriptEvent, args?: readonly unknown[]): InvokeTask | undefined {
    if (!event.moduleId || !event.source) return undefined;
    const origin = { contextId: instance.contextId, moduleId: event.moduleId,
      scope: this.#options.store.screenScope(instance.sourcePath), exportName: event.functionName,
      targetId: JSON.stringify([event.itemId, event.event]) };
    const target: ScriptProblemTarget = { sourcePath: instance.sourcePath, itemId: event.itemId, itemPath: event.itemPath,
      kind: "screen", event: event.event, instanceKey: instance.key };
    const invocation: ScriptInvocation = { ...origin, kind: "screen", ...(args && { args }) };
    return { kind: "invoke", invocation, owner: { ...origin, target, screen: instance } };
  }

  #appendEvent(instance: MountedScreen, itemId: string, eventName: string, args?: readonly unknown[]): void {
    for (const event of instance.scripts?.events ?? []) {
      if (event.itemId !== itemId || event.event !== eventName) continue;
      const task = this.#handler(instance, event, args);
      if (task) this.#tasks.push(task);
    }
  }
  #registerTriggers(instance: MountedScreen): void {
    const scope = this.#options.store.screenScope(instance.sourcePath);
    const targets: ScriptTriggerTarget[] = [];
    for (const definition of instance.scripts?.dynamizations ?? []) {
      const entry = { instanceKey: instance.key, contextId: instance.triggerContextId, scope, definition };
      const task = this.#triggerInvocation(instance, entry);
      if (!task) continue;
      const { trigger } = definition;
      if (trigger.kind === "unknown" || (trigger.kind === "cyclic" && scriptCycleMilliseconds(trigger.cycle) === undefined)) {
        this.#problem("script-trigger-unknown", trigger.kind === "cyclic"
          ? `Unsupported script cycle ${JSON.stringify(trigger.cycle)}.` : "Unsupported script trigger.", task.owner);
      } else {
        targets.push(entry);
      }
    }
    if (targets.length) this.#triggers.add(targets);
  }
  #triggerInvocation(screen: MountedScreen, trigger: ScriptTriggerTarget): InvokeTask | undefined {
    const { definition } = trigger;
    if (!definition.moduleId || !definition.source) return undefined;
    const origin = { contextId: trigger.contextId, moduleId: definition.moduleId, scope: trigger.scope,
      exportName: definition.functionName, targetId: JSON.stringify([definition.itemId, definition.propertyPath]) };
    const target: ScriptProblemTarget = { sourcePath: screen.sourcePath, itemId: definition.itemId,
      itemPath: definition.itemPath, kind: "screen", property: definition.propertyPath.join("."), instanceKey: screen.key };
    return {
      kind: "invoke", invocation: { ...origin, kind: "screen", kindOfEntry: "trigger" },
      owner: { ...origin, target, screen, trigger },
    };
  }
  #nextTrigger(): InvokeTask | undefined {
    for (let trigger = this.#triggers.next(); trigger; trigger = this.#triggers.next()) {
      const screen = this.#screens.get(trigger.instanceKey);
      if (screen?.triggerContextId === trigger.contextId) {
        const task = this.#triggerInvocation(screen, trigger);
        if (task) return task;
      }
      this.#triggers.discard(trigger);
    }
  }

  #queueLoaded(): void {
    for (const instance of this.#screens.values()) {
      if (instance.loading || instance.loaded) continue;
      const event = instance.scripts?.events.find((candidate) =>
        candidate.itemId === instance.rootItemId && candidate.event === "Loaded");
      const task = event && this.#handler(instance, event);
      if (!task) instance.loaded = true;
      else {
        instance.loading = true;
        this.#tasks.push({ ...task, loaded: instance });
      }
    }
  }

  #clearWork(): void {
    this.#tasks = [];
    this.#triggers.reset();
    for (const instance of this.#screens.values()) {
      instance.loaded = false;
      instance.loading = false;
    }
  }

  #shutdownWorker(): void {
    const state = this.#worker;
    this.#worker = undefined;
    try { state?.worker.terminate(); }
    finally {
      for (const screen of this.#retirements.keys()) this.#finishRetirement(screen);
    }
  }

  #finishRetirement(screen: MountedScreen): void {
    const callback = this.#retirements.get(screen);
    if (!callback) return;
    this.#retirements.delete(screen);
    try { callback(); }
    catch (error) { this.#problem("script-retirement-error", errorText(error)); }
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
          state.paused !== this.#pauseRequested || this.#triggers.next() !== undefined)) this.#schedule();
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
      const task = this.#tasks.shift() ?? (!paused ? this.#nextTrigger() : undefined);
      if (!task) return;
      if (task.kind === "drop") {
        await state.worker.dropContext(task.contextId);
        if (state !== this.#worker) return;
        for (const [key, { owner }] of state.owners) {
          if (owner.contextId === task.contextId) state.owners.delete(key);
        }
        state.itemGrants.delete(task.contextId);
        this.#retireStops(task.contextId);
      } else if (task.kind === "retire") {
        this.#finishRetirement(task.screen);
      } else if (!paused) {
        try { await this.#invoke(state, task); }
        finally { if (task.loaded && state === this.#worker) task.loaded.loading = false; }
      }
    }
  }

  async #mirror(state: WorkerState): Promise<void> {
    const { store, tables } = this.#options;
    const placements = store.snapshotScriptRegistrations();
    const scopes = new Set(placements.map(({ scope }) => scope));
    const registrations = placements.filter(({ scope }) => !state.registeredScopes.has(scope));
    const removedScopes = [...state.registeredScopes].filter((scope) => !scopes.has(scope));
    const refs = [...this.#refs.values()];
    this.#refs.clear();
    const language = store.language;
    if (!state.initialized) {
      const snapshot: ScriptTagSnapshot = { tables, language, registrations, values: store.snapshotScriptValues(),
        startTime: this.#scenarioStart };
      await state.worker.initialize(snapshot);
      state.initialized = true;
    } else if (refs.length || registrations.length || removedScopes.length || language !== state.language) {
      await state.worker.synchronize({ language, registrations, values: store.snapshotScriptValues(refs),
        ...(removedScopes.length > 0 && { removedScopes }) });
    }
    state.language = language;
    for (const scope of removedScopes) state.registeredScopes.delete(scope);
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

  #grantItems(state: WorkerState, contextId: string, snapshot: ScriptItemsSnapshot): ItemGrant {
    const shape = snapshot.items.map(({ nodeId, writable }) => [nodeId, [...writable].sort()] as const)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    const signature = JSON.stringify(shape);
    const grants = state.itemGrants.get(contextId) ?? new Map<string, ItemGrant>();
    const previous = grants.get(signature);
    if (previous) return previous;

    const access = new Map(shape.map(([nodeId, properties]) => [nodeId, new Set(properties)]));
    const grant = { id: ++state.nextItemGrant, access };
    grants.set(signature, grant);
    state.itemGrants.set(contextId, grants);
    return grant;
  }

  async #invoke(state: WorkerState, { invocation, owner, loaded }: InvokeTask): Promise<void> {
    const { trigger } = owner;
    if (this.#snapshot.disabled.has(scriptHandlerKey(invocation.moduleId, invocation.exportName))) {
      if (loaded) loaded.loaded = true;
      if (trigger) this.#triggers.discard(trigger);
      return;
    }
    let programs: Map<string, CompiledScriptModule>;
    try { programs = this.#programs(invocation.moduleId); }
    catch (error) {
      if (loaded) loaded.loaded = true;
      if (trigger) {
        this.#triggers.discard(trigger);
        this.#disable(owner);
      }
      this.#problem("script-compilation-error", errorText(error), owner);
      return;
    }
    const current: NonNullable<WorkerState["current"]> = { invocation, admitted: { owner }, started: false,
      ...(loaded && { loaded }) };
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
      const { screen, target } = owner;
      const isUnloading = target.event === "Unloaded";
      if (!isUnloading && this.#screens.get(screen.key) !== screen) return;
      const { snapshotItems } = screen.scene;
      const snapshot = isUnloading ? screen.unloadItems : snapshotItems?.(target.itemId);
      if (!isUnloading && snapshotItems && !snapshot?.items.some(({ nodeId }) => nodeId === snapshot.itemId)) {
        if (trigger) this.#triggers.discard(trigger);
        return;
      }
      if (snapshot) {
        const grant = this.#grantItems(state, owner.contextId, snapshot);
        current.invocation = { ...invocation, targetId: JSON.stringify([invocation.targetId, grant.id]), items: snapshot };
        current.admitted = { owner, itemAccess: grant.access };
      }
      if (trigger) {
        const triggerData = this.#triggers.take(trigger, this.#scenarioStart);
        if (triggerData) current.invocation = { ...current.invocation, triggerData };
      }
      const result = await state.worker.invokeScript(current.invocation);
      if (state === this.#worker && current.started) {
        const accepted = this.#applyReport(state, current.admitted, result, "script");
        if (accepted && result.ok && state === this.#worker && this.#activeStops.delete(ownerKey(owner))) {
          this.#patch({ stoppedProblemIds: this.#stoppedIds() });
        }
      }
    } catch (error) {
      this.#stopped(state, error instanceof Error ? error : new Error(errorText(error)));
    } finally {
      if (trigger && state === this.#worker) this.#triggers.finish(trigger);
      delete state.current;
    }
  }

  #begin(state: WorkerState, origin: ScriptSliceOrigin): void {
    if (state !== this.#worker) return;
    const key = ownerKey(origin);
    if (origin.kind === "invoke" || origin.kind === "trigger") {
      if (!state.current || state.current.started || ownerKey(state.current.invocation) !== key ||
          (state.current.invocation.kindOfEntry ?? "invoke") !== origin.kind) return;
      state.current.started = true;
      if (state.current.loaded) state.current.loaded.loaded = true;
      const { trigger } = state.current.admitted.owner;
      if (trigger) {
        this.#triggers.begin(trigger, origin.id);
        state.current.admitted = { ...state.current.admitted, runId: origin.id };
      }
      state.owners.set(key, state.current.admitted);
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
    const admitted = state.owners.get(ownerKey(origin));
    if (admitted) this.#applyReport(state, admitted, report, origin.source, origin);
  }

  #applyReport(state: WorkerState, { owner, itemAccess, runId }: AdmittedOwner, report: ScriptInvocationReport,
    source: "script" | "timer", background?: ScriptSliceOrigin): boolean {
    const { store } = this.#options;
    const { screen, trigger } = owner;
    const itemWrites = this.#prepareItemWrites(owner, itemAccess, report.effects.itemWrites ?? []);
    const uiEffects = this.#prepareUiEffects(owner, report.effects.ui);
    if (!itemWrites || !uiEffects) {
      if (report.effects.writes.length > 0) {
        // The worker has already applied these writes to its mirror. Rebuild it
        // from the simulator when any invalid effect causes the batch to be rejected.
        if (!uiEffects) this.#disable(owner);
        this.#resynchronize();
      }
      return false;
    }
    const staged = new Map<string, ScalarTagValue>();
    const writes: { ref: TagRef; value: ScalarTagValue }[] = [];
    for (const effect of report.effects.writes) {
      if (!effect || typeof effect.path !== "string" || !effect.ref || !scalar(effect.value) ||
          !scalar(effect.previousValue)) {
        this.#mirrorDiverged(owner);
        return false;
      }
      const ref = { scope: owner.scope, path: effect.path };
      const current = store.read(ref);
      const key = current && tagRefKey(current.ref);
      if (!current || key === undefined || current.ref.scope !== effect.ref.scope || current.ref.path !== effect.ref.path ||
          current.ref.path === "@UserName" || current.ref.path === "@CurrentLanguage" ||
          (staged.get(key) ?? current.value) !== effect.previousValue ||
          coerceTagInput(current.dataType, effect.value) !== effect.value) {
        this.#mirrorDiverged(owner);
        return false;
      }
      staged.set(key, effect.value);
      writes.push({ ref, value: effect.value });
    }
    this.#appendTrace(owner, report.effects.traces);
    this.#recordProblems(report.effects.problems, owner);
    if (trigger && this.#screens.get(screen.key) === screen && (!background || background.kind === "continuation")) {
      this.#triggers.reads(trigger, report.effects.reads, background ? background.runId : runId, background !== undefined);
    }
    let ownTriggerWrite = false;
    for (const { ref, value } of writes) {
      if (state !== this.#worker) return false;
      const replay = trigger && { target: trigger, ownChange: this.#triggers.watches(trigger, ref) };
      this.#replayingTrigger = replay;
      let applied: ReturnType<TagStore["write"]>;
      try { applied = store.write(ref, value, source, owner.exportName); }
      finally { this.#replayingTrigger = undefined; }
      ownTriggerWrite ||= replay?.ownChange === true;
      if (!applied.ok || store.read(ref)?.value !== value) {
        this.#mirrorDiverged(owner);
        return false;
      }
    }
    if (ownTriggerWrite) this.#problem("own-trigger-write",
      "The script wrote to one of its trigger tags. This write did not retrigger the script.", owner);
    if (itemWrites.length > 0 && state === this.#worker && this.#screens.get(screen.key) === screen) {
      screen.scene.applyItemWrites?.(itemWrites);
    }
    if (!report.ok) this.#problem("script-error", report.message, owner);
    else if (trigger && !background && state === this.#worker && this.#screens.get(screen.key) === screen) {
      const invalid = screen.scene.recordScriptResult?.(trigger.definition, report.value, this.#now());
      if (typeof invalid === "string") this.#problem("script-result-rejected", invalid, owner);
    }
    if (uiEffects.length && state === this.#worker && this.#screens.get(screen.key) === screen) {
      const problems = this.#applyUiEffects?.({ sourcePath: screen.sourcePath, instanceKey: screen.key }, uiEffects);
      if (problems) this.#recordProblems(problems, owner);
    }
    return true;
  }

  #prepareUiEffects(owner: InvocationOwner, effects: unknown): readonly ScriptUiEffect[] | undefined {
    const { screen, target } = owner;
    if (effects === undefined || target.kind !== "screen" || this.#screens.get(screen.key) !== screen) return [];
    const batch = Array.isArray(effects) ? Array.from<unknown>(effects) : undefined;
    if (!batch?.every(isScriptUiEffect)) {
      this.#problem("script-ui-effect-rejected", "A script emitted an invalid UI operation.", owner);
      return undefined;
    }
    return batch;
  }

  #prepareItemWrites(owner: InvocationOwner, itemAccess: ItemAccess | undefined,
    effects: readonly ScriptItemWrite[]): readonly ScriptItemWrite[] | undefined {
    const { screen } = owner;
    // An unload may write tags, but it no longer has a render scene to update.
    if (effects.length === 0 || this.#screens.get(screen.key) !== screen) return [];

    const writes: ScriptItemWrite[] = [];
    for (const effect of effects) {
      const value = effect && normalizeScriptItemWrite(effect.property, effect.value);
      if (!effect || !itemAccess?.get(effect.nodeId)?.has(effect.property) || value === undefined ||
          !Object.is(value, effect.value) || !screen.scene.applyItemWrites) {
        this.#problem("script-item-write-rejected", "A script tried to write an item property outside its snapshot.", owner);
        return undefined;
      }
      writes.push({ nodeId: effect.nodeId, property: effect.property, value });
    }
    return writes;
  }

  #mirrorDiverged(owner: InvocationOwner): void {
    this.#disable(owner);
    this.#problem("script-mirror-diverged", "A script write disagreed with the simulator. The worker was resynchronized.", owner);
    this.#resynchronize();
  }

  #stopped(state: WorkerState, error: Error, origin?: ScriptSliceOrigin): void {
    if (state !== this.#worker) return;
    const owner = (origin ? state.owners.get(ownerKey(origin)) : state.current?.started ? state.current.admitted : undefined)
      ?.owner;
    const dropped = this.#tasks.filter(({ kind }) => kind === "invoke").length +
      (state.current && !state.current.started ? 1 : 0);
    const time = this.#now();
    this.#restarts = this.#restarts.filter((prior) => time - prior < restartWindowMs);
    this.#restarts.push(time);
    this.#shutdownWorker();
    this.#clearWork();
    if (owner) this.#disable(owner);
    this.#problem(error instanceof ScriptWorkerTimeoutError ? "script-worker-timeout" : "script-worker-error",
      errorText(error), owner);
    if (dropped > 0) this.#problem("script-invocations-dropped", `${dropped} queued script invocation${dropped === 1 ? " was" : "s were"} dropped.`);
    if (this.#restarts.length >= restartLimit) {
      this.#pauseRequested = true;
      this.#triggers.setRunning(false);
      this.#patch({ mode: "inspect", starting: false, pausing: false, blocked: true });
      this.#problem("script-worker-restart-limit", "Run stopped after three worker interruptions within 30 seconds.");
    } else if (!this.#pauseRequested) {
      this.#patch({ starting: true });
      this.#resumeWorker();
    } else if (this.#snapshot.pausing) this.#patch({ mode: "inspect", pausing: false });
  }

  #disable({ moduleId, exportName }: InvocationOwner): void {
    this.#patch({ disabled: new Set([...this.#snapshot.disabled, scriptHandlerKey(moduleId, exportName)]) });
  }

  #appendTrace(owner: InvocationOwner, batch: ScriptInvocationReport["effects"]["traces"]): void {
    if (!batch.length) return;
    const rows = batch.slice(-traceLimit).flatMap((entry): ScriptTraceEntry[] => {
      if (!entry) return [];
      const { message, severity, time } = entry;
      return typeof message === "string" && traceSeverity(severity) && isScriptTraceTime(time) ? [{
        id: `script-trace-${++this.#nextDiagnostic}`, message, severity, time, script: owner.exportName, target: owner.target,
      }] : [];
    });
    if (rows.length) this.#patch({ trace: [...this.#snapshot.trace, ...rows].slice(-traceLimit) });
  }

  #problem(code: string, message: string, owner?: InvocationOwner): void {
    this.#recordProblems([{ code, message }], owner);
  }

  #recordProblems(batch: readonly { code: string; message: string }[], owner?: InvocationOwner): void {
    if (!batch.length) return;
    const time = this.#now();
    const indexed = new Map(this.#snapshot.problems.map((problem) => [problemKey(problem), problem]));
    for (const problem of batch) {
      if (!problem || typeof problem.code !== "string" || typeof problem.message !== "string") continue;
      const { code, message } = problem;
      const details = { code, message, ...(owner && { script: owner.exportName, target: owner.target }) };
      const key = problemKey(details);
      const prior = indexed.get(key);
      const severity = warnings.has(code) ? "warning" : info.has(code) ? "info" : "error";
      const id = prior?.id ?? `script-problem-${++this.#nextDiagnostic}`;
      const stopped = owner !== undefined && stoppedCodes.has(code);
      indexed.delete(key);
      indexed.set(key, { ...details, severity, id, count: (prior?.count ?? 0) + 1, time, stopped });
      if (stopped) this.#activeStops.set(ownerKey(owner), { problemId: id, contextId: owner.contextId });
      if (indexed.size > problemLimit) indexed.delete(indexed.keys().next().value!);
    }
    const problems = [...indexed.values()];
    const ids = new Set(problems.map(({ id }) => id));
    for (const [key, { problemId }] of this.#activeStops) {
      if (!ids.has(problemId)) this.#activeStops.delete(key);
    }
    this.#patch({ problems, stoppedProblemIds: this.#stoppedIds() });
  }

  #retireStops(contextId: string): void {
    let changed = false;
    for (const [key, stop] of this.#activeStops) {
      if (stop.contextId !== contextId) continue;
      this.#activeStops.delete(key);
      changed = true;
    }
    if (changed) this.#patch({ stoppedProblemIds: this.#stoppedIds() });
  }

  #stoppedIds(): ReadonlySet<string> {
    return new Set(Array.from(this.#activeStops.values(), ({ problemId }) => problemId));
  }
}
