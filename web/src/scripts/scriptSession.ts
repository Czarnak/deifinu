import type { BundleTagTable } from "../bundle/types";
import { coerceTagInput, type ScalarTagValue } from "../render/bindings/tagInput";
import { tagRefKey, type SimulatedUser, type TagRef, type TagStore } from "../render/bindings/tagStore";
import { strings } from "../strings";
import { createAppliedScriptCompiler } from "./appliedScriptCompiler";
import type { CompiledScriptModule } from "./compileScriptFactory";
import type { ScriptApiTarget } from "./scriptApiInventory";
import type { ScriptCatalog, ScriptDynamization, ScriptEvent } from "./scriptCatalog";
import { interfaceArguments } from "./scriptInterfaceEvents";
import { normalizeScriptItemWrite } from "./scriptItemValues";
import type { ScriptTagSnapshot } from "./scriptTagMirror";
import { scriptCycleMilliseconds, ScriptTriggerScheduler, type ScriptTriggerTarget } from "./scriptTriggers";
import {
  hashScriptModules, hasProductionScriptPolicy, pageScriptTrustStore, type ScriptTrustDecision, type ScriptTrustStore,
} from "./scriptTrust";
import { ScriptWorker, ScriptWorkerTimeoutError, type ScriptWorkerObserver } from "./scriptWorker";
import type {
  RaisedInterfaceEvent, ScriptFaceplateProperties, ScriptInvocation, ScriptInvocationReport, ScriptItemsSnapshot, ScriptItemWrite,
  ScriptSliceOrigin, ScriptUiEffect,
} from "./scriptWorkerProtocol";
import { isRaisedEventBatch, isScriptTraceTime, isScriptUiEffect } from "./scriptWorkerProtocol";

const text = strings.inspector.scripts.sessionProblems;

interface ScriptInstanceBase {
  readonly key: string;
  readonly sourcePath: string;
  readonly rootItemId: string;
  readonly mountIdentity?: string;
  readonly snapshotItems?: (sourceItemId: string) => ScriptItemsSnapshot | undefined;
  readonly applyItemWrites?: (writes: readonly ScriptItemWrite[]) => void;
  readonly recordScriptResult?: (target: ScriptDynamization, result: unknown, time: number) => void | string;
  readonly onRetired?: () => void;
}

export interface ScriptScreenInstance extends ScriptInstanceBase {
  readonly kind?: "screen";
}

export interface ScriptFaceplateInstance extends ScriptInstanceBase {
  readonly kind: "faceplate";
  readonly tagScope: string;
  readonly interfaceTarget?: { readonly parentKey: string; readonly itemId: string; readonly disabled?: true };
  readonly snapshotProperties?: () => ScriptFaceplateProperties | undefined;
}

export type ScriptSceneInstance = ScriptScreenInstance | ScriptFaceplateInstance;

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
  "dropInstance" | "setPaused" | "terminate">;

interface SessionOptions {
  readonly catalog: ScriptCatalog;
  readonly store: TagStore;
  readonly tables: readonly BundleTagTable[];
  readonly desktopProduced?: boolean;
  readonly approvedIsolatedHandlers?: boolean;
  readonly hasProductionPolicy?: () => boolean;
  readonly trustStore?: ScriptTrustStore;
  readonly hash?: typeof hashScriptModules;
  readonly createWorker?: (observers: ScriptWorkerObserver) => SessionWorker;
  readonly now?: () => number;
  readonly applyUiEffects?: (origin: ScriptUiOrigin, effects: readonly ScriptUiEffect[]) => readonly ScriptUiProblem[] | void;
}

interface MountedInstance extends Pick<ScriptInstanceBase, "key" | "sourcePath" | "rootItemId"> {
  readonly contextId: string;
  readonly placementId?: string;
  readonly triggerContextId?: string;
  readonly events: readonly ScriptEvent[];
  readonly dynamizations: readonly ScriptDynamization[];
  readonly hasUnloadedHandler: boolean;
  scene: ScriptSceneInstance;
  unloadItems?: ScriptItemsSnapshot;
  unloadProperties?: ScriptFaceplateProperties;
  loaded: boolean;
  loading: boolean;
}

interface InvocationOwner extends Pick<ScriptInvocation,
  "contextId" | "moduleId" | "exportName" | "scope" | "targetId" | "placementId"> {
  readonly target: ScriptProblemTarget;
  readonly mount: MountedInstance;
  readonly trigger?: ScriptTriggerTarget;
}

type ItemAccess = ReadonlyMap<string, ReadonlySet<string>>;

interface ItemGrant {
  readonly id: number;
  readonly access: ItemAccess;
}

interface AdmittedOwner {
  readonly owner: InvocationOwner;
  readonly triggerDepth?: number;
  readonly itemAccess?: ItemAccess;
  readonly runId?: number;
}

interface InvokeTask {
  readonly kind: "invoke";
  readonly emitter?: MountedInstance;
  readonly triggerDepth?: number;
  readonly invocation: ScriptInvocation;
  readonly owner: InvocationOwner;
  readonly loaded?: MountedInstance;
}

type SessionTask = InvokeTask | { kind: "drop"; contextId: string; placementId?: string } |
  { kind: "retire"; mount: MountedInstance };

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
  mirroring: boolean;
  language: string;
  user: SimulatedUser | undefined;
  current?: { invocation: ScriptInvocation; admitted: AdmittedOwner; started: boolean; loaded?: MountedInstance };
}

const restartLimit = 3;
const restartWindowMs = 30_000;
const problemLimit = 2_000;
const traceLimit = 2_000;
const interfaceQueueLimit = 1_024;
const triggerDepthLimit = 256;

const warnings = new Set(["unresolved-tag", "invalid-tag-value", "own-trigger-write", "script-invocations-dropped"]);
const info = new Set(["not-simulated", "ui-call-ignored", "tag-write-conversion-ignored", "invalid-line-end-write"]);
const stoppedCodes = new Set([
  "script-compilation-error", "script-error", "script-worker-timeout", "script-worker-error", "script-mirror-diverged",
  "script-item-write-rejected", "script-ui-effect-rejected",
  "script-trigger-feedback-limit",
]);

const idle: ScriptSessionSnapshot = {
  mode: "inspect", trust: "unverified", starting: false, pausing: false, blocked: false, problems: [], trace: [],
  disabled: new Set(), stoppedProblemIds: new Set(),
};

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : text.requestFailed;
}

export function scriptHandlerKey(moduleId: string, exportName: string): string {
  return JSON.stringify([moduleId, exportName]);
}

function ownerKey({ contextId, moduleId, exportName, scope, targetId, placementId }: Pick<ScriptInvocation,
  "contextId" | "moduleId" | "exportName" | "scope" | "targetId" | "placementId">): string {
  return JSON.stringify([contextId, moduleId, exportName, scope, targetId, placementId]);
}

function stoppedHandlerKey({ moduleId, exportName, placementId }: Pick<ScriptInvocation,
  "moduleId" | "exportName" | "placementId">): string {
  return placementId === undefined ? scriptHandlerKey(moduleId, exportName) : JSON.stringify([moduleId, exportName, placementId]);
}

function scalar(value: unknown): value is string | number | boolean {
  return typeof value === "string" || typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value));
}

function sameUser(first: SimulatedUser | undefined, second: SimulatedUser | undefined): boolean {
  return first === second || (first !== undefined && second !== undefined && first.name === second.name &&
    first.roles.length === second.roles.length && first.roles.every((role, index) => role === second.roles[index]));
}

function isLogout(value: unknown): value is Extract<ScriptUiEffect, { kind: "logout" }> {
  return isScriptUiEffect(value) && value.kind === "logout";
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
  readonly #programs: ReturnType<typeof createAppliedScriptCompiler>;
  readonly #refs = new Map<string, TagRef>();
  readonly #activeStops = new Map<string, { problemId: string; contextId: string; placementId?: string }>();
  readonly #triggers: ScriptTriggerScheduler;
  readonly #retirements = new Map<MountedInstance, () => void>();
  #applyUiEffects: SessionOptions["applyUiEffects"];
  #replayingTrigger: { readonly target: ScriptTriggerTarget | undefined; readonly depth: number; ownChange: boolean } | undefined;
  #replayingWorkerWrite = false;
  #mounts = new Map<string, MountedInstance>();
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
    this.#programs = createAppliedScriptCompiler(options.catalog);
    this.#now = options.now ?? Date.now;
    this.#trustStore = options.trustStore ?? pageScriptTrustStore;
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
      if (this.#triggers.changed(refs, replay?.target, replay?.depth) && replay) replay.ownChange = true;
      const state = this.#worker;
      if (!state) return;
      // The worker already has its own write, unless an older mirror update may overwrite it.
      if (!this.#replayingWorkerWrite || state.mirroring) {
        for (const ref of refs) this.#refs.set(tagRefKey(ref), ref);
      }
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

  setInstances(instances: readonly ScriptSceneInstance[]): void {
    const next = new Map<string, MountedInstance>();
    const retired: { mount: MountedInstance; callback: () => void }[] = [];
    for (const instance of instances) {
      const current = this.#mounts.get(instance.key);
      const kind = instance.kind ?? "screen";
      if (current?.sourcePath === instance.sourcePath && current.rootItemId === instance.rootItemId &&
          current.scene.mountIdentity === instance.mountIdentity &&
          (current.scene.kind ?? "screen") === kind && (instance.kind !== "faceplate" ||
            (current.scene.kind === "faceplate" && current.scene.tagScope === instance.tagScope &&
              current.scene.interfaceTarget?.parentKey === instance.interfaceTarget?.parentKey &&
              current.scene.interfaceTarget?.itemId === instance.interfaceTarget?.itemId))) {
        current.scene = instance;
        this.#rememberUnloadSnapshots(current);
        next.set(instance.key, current);
        continue;
      }
      const { sourcePath, rootItemId, key } = instance;
      const scripts = kind === "faceplate" ? this.#options.catalog.faceplates.get(sourcePath)
        : this.#options.catalog.screens.get(sourcePath);
      const events = scripts?.events ?? [];
      const mountId = ++this.#nextMount;
      const contextId = kind === "faceplate" ? `faceplate:${JSON.stringify(sourcePath)}` : `screen:${mountId}:events`;
      const context = kind === "faceplate"
        ? { contextId, triggerContextId: contextId, placementId: `faceplate-placement:${mountId}` }
        : { contextId, triggerContextId: `screen:${mountId}:dynamizations` };
      const mounted: MountedInstance = { key, sourcePath, rootItemId, scene: instance, ...context, events,
        dynamizations: scripts?.dynamizations ?? [], loaded: false, loading: false,
        hasUnloadedHandler: events.some(({ event, itemId, source }) =>
          event === "Unloaded" && itemId === rootItemId && source !== undefined) };
      this.#rememberUnloadSnapshots(mounted);
      next.set(instance.key, mounted);
    }
    for (const [key, previous] of this.#mounts) {
      if (next.get(key) === previous) continue;
      const { contextId, triggerContextId, placementId } = previous;
      if (!this.#pauseRequested && previous.loaded) this.#appendEvent(previous, previous.rootItemId, "Unloaded");
      if (this.#worker) this.#tasks.push({ kind: "drop", contextId, ...(placementId && { placementId }) });
      if (previous.scene.onRetired) {
        retired.push({ mount: previous, callback: previous.scene.onRetired });
      }
      this.#retireStops(contextId, placementId);
      if (triggerContextId !== undefined && triggerContextId !== contextId) {
        if (this.#worker && previous.dynamizations.length) this.#tasks.push({ kind: "drop", contextId: triggerContextId });
        this.#retireStops(triggerContextId);
      }
      this.#triggers.removeInstance(previous.key);
    }
    for (const [key, mounted] of next) {
      if (this.#mounts.get(key) !== mounted) this.#registerTriggers(mounted);
    }
    this.#mounts = next;
    // A popup can own scopes used by other placements removed in the same update.
    // Their Unloaded and context-drop tasks must finish before the popup retires.
    for (const { mount, callback } of retired) {
      this.#retirements.set(mount, callback);
      if (this.#worker) this.#tasks.push({ kind: "retire", mount });
      else this.#finishRetirement(mount);
    }
    if (!this.#pauseRequested) this.#queueLoaded();
    this.#schedule();
  }

  canSimulateEvent(instanceKey: string, itemId: string, event: string): boolean {
    const { mode, trust, starting, pausing, blocked, disabled } = this.#snapshot;
    if (mode !== "run" || trust !== "allowed" || starting || pausing || blocked || this.#pauseRequested) return false;
    const mount = this.#mounts.get(instanceKey);
    if (!mount) return false;
    // The full inspector catalogue can include handlers outside the approved Run scope.
    const matches = mount.events.filter((handler) => handler.itemId === itemId && handler.event === event);
    if (matches.length !== 1) return false;
    const task = this.#handler(mount, matches[0]!);
    return !!task && !disabled.has(stoppedHandlerKey(task.invocation));
  }

  simulateEvent(instanceKey: string, itemId: string, event: string, args: readonly (number | boolean)[]): boolean {
    if (!this.canSimulateEvent(instanceKey, itemId, event) || !this.#mounts.get(instanceKey)?.loaded
      || !this.#worker || this.#worker.current || this.#tasks.length > 0) return false;
    this.invokeEvent(instanceKey, itemId, event, args);
    return true;
  }

  invokeEvent(instanceKey: string, itemId: string, event: string, args?: readonly unknown[]): void {
    if (this.#pauseRequested || this.#snapshot.starting) return;
    const instance = this.#mounts.get(instanceKey);
    if (instance) this.#appendEvent(instance, itemId, event, args);
    this.#schedule();
  }

  #rememberUnloadSnapshots(mount: MountedInstance): void {
    if (!mount.hasUnloadedHandler) return;
    const snapshot = mount.scene.snapshotItems?.(mount.rootItemId);
    if (snapshot) mount.unloadItems = snapshot;
    if (mount.scene.kind === "faceplate") {
      const properties = mount.scene.snapshotProperties?.();
      if (properties !== undefined) mount.unloadProperties = properties;
    }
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
    this.#problem("script-policy-unavailable", text.policyUnavailable);
    return false;
  }

  async #checkTrust(): Promise<ScriptTrustDecision | undefined> {
    if (this.#options.approvedIsolatedHandlers) return "allow";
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
        this.#problem("script-policy-unavailable", text.policyUnavailable);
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
          initialized: false, paused: false, draining: false, mirroring: false, language: "", user: undefined };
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

  #handler(instance: MountedInstance, event: ScriptEvent, args?: readonly unknown[]): InvokeTask | undefined {
    if (!event.moduleId || !event.source) return undefined;
    const { scene, placementId } = instance;
    const kind = scene.kind ?? "screen";
    const origin = { contextId: instance.contextId, moduleId: event.moduleId,
      scope: scene.kind === "faceplate" ? scene.tagScope : this.#options.store.screenScope(instance.sourcePath),
      exportName: event.functionName, targetId: JSON.stringify([event.itemId, event.event]),
      ...(placementId && { placementId }) };
    const target: ScriptProblemTarget = { sourcePath: instance.sourcePath, itemId: event.itemId, itemPath: event.itemPath,
      kind, event: event.event, instanceKey: instance.key };
    const invocation: ScriptInvocation = { ...origin, kind, ...(args && { args }) };
    return { kind: "invoke", invocation, owner: { ...origin, target, mount: instance } };
  }

  #appendEvent(instance: MountedInstance, itemId: string, eventName: string, args?: readonly unknown[]): void {
    for (const event of instance.events) {
      if (event.itemId !== itemId || event.event !== eventName) continue;
      const task = this.#handler(instance, event, args);
      if (task) this.#tasks.push(task);
    }
  }
  #registerTriggers(instance: MountedInstance): void {
    const { scene, triggerContextId: contextId } = instance;
    if (contextId === undefined) return;
    const scope = scene.kind === "faceplate" ? scene.tagScope : this.#options.store.screenScope(instance.sourcePath);
    const targets: ScriptTriggerTarget[] = [];
    for (const definition of instance.dynamizations) {
      const entry = { instanceKey: instance.key, contextId, scope, definition };
      const task = this.#triggerInvocation(instance, entry);
      if (!task) continue;
      const { trigger } = definition;
      if (trigger.kind === "unknown" || (trigger.kind === "cyclic" && scriptCycleMilliseconds(trigger.cycle) === undefined)) {
        this.#problem("script-trigger-unknown", trigger.kind === "cyclic"
          ? text.unsupportedCycle(trigger.cycle) : text.unsupportedTrigger, task.owner);
      } else {
        targets.push(entry);
      }
    }
    if (targets.length) this.#triggers.add(targets);
  }
  #triggerInvocation(mount: MountedInstance, trigger: ScriptTriggerTarget): InvokeTask | undefined {
    const { definition } = trigger;
    if (!definition.moduleId || !definition.source) return undefined;
    const { scene, placementId } = mount;
    const kind = scene.kind ?? "screen";
    const origin = { contextId: trigger.contextId, moduleId: definition.moduleId, scope: trigger.scope,
      exportName: definition.functionName, targetId: JSON.stringify([definition.itemId, definition.propertyPath]),
      ...(placementId && { placementId }) };
    const target: ScriptProblemTarget = { sourcePath: mount.sourcePath, itemId: definition.itemId,
      itemPath: definition.itemPath, kind, property: definition.propertyPath.join("."), instanceKey: mount.key };
    return {
      kind: "invoke", invocation: { ...origin, kind, kindOfEntry: "trigger" },
      owner: { ...origin, target, mount, trigger },
    };
  }
  #nextTrigger(): InvokeTask | undefined {
    for (let trigger = this.#triggers.next(); trigger; trigger = this.#triggers.next()) {
      const mount = this.#mounts.get(trigger.instanceKey);
      if (mount?.triggerContextId === trigger.contextId) {
        const task = this.#triggerInvocation(mount, trigger);
        if (task) return task;
      }
      this.#triggers.discard(trigger);
    }
  }

  #queueLoaded(): void {
    for (const instance of this.#mounts.values()) {
      if (instance.loading || instance.loaded) continue;
      const event = instance.events.find((candidate) =>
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
    for (const instance of this.#mounts.values()) {
      instance.loaded = false;
      instance.loading = false;
    }
  }

  #shutdownWorker(): void {
    const state = this.#worker;
    this.#worker = undefined;
    try { state?.worker.terminate(); }
    finally {
      for (const mount of this.#retirements.keys()) this.#finishRetirement(mount);
    }
  }

  #finishRetirement(mount: MountedInstance): void {
    const callback = this.#retirements.get(mount);
    if (!callback) return;
    this.#retirements.delete(mount);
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
      if (state === this.#worker && (this.#tasks.length > 0 || this.#hasPendingMirror(state) ||
          state.paused !== this.#pauseRequested || this.#triggers.next() !== undefined)) this.#schedule();
    });
  }

  #hasPendingMirror(state: WorkerState): boolean {
    return this.#refs.size > 0 || !sameUser(state.user, this.#options.store.simulatedUser);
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
      if (this.#hasPendingMirror(state)) continue;
      if (this.#snapshot.starting && !paused) this.#patch({ starting: false });
      const task = this.#tasks.shift() ?? (!paused ? this.#nextTrigger() : undefined);
      if (!task) return;
      if (task.kind === "drop") {
        const { contextId, placementId } = task;
        if (placementId === undefined) await state.worker.dropContext(contextId);
        else await state.worker.dropInstance(contextId, placementId);
        if (state !== this.#worker) return;
        for (const [key, { owner }] of state.owners) {
          if (owner.contextId === contextId && owner.placementId === placementId) state.owners.delete(key);
        }
        for (const [id, origin] of state.background) {
          if (origin.contextId === contextId && origin.placementId === placementId) state.background.delete(id);
        }
        state.itemGrants.delete(placementId ?? contextId);
        this.#retireStops(contextId, placementId);
      } else if (task.kind === "retire") {
        this.#finishRetirement(task.mount);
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
    const user = store.simulatedUser;
    const userChanged = !sameUser(state.user, user);
    if (!state.initialized) {
      const snapshot: ScriptTagSnapshot = { tables, language, registrations, values: store.snapshotScriptValues(),
        startTime: this.#scenarioStart, ...(user !== undefined && { user }) };
      await state.worker.initialize(snapshot);
      state.initialized = true;
    } else if (refs.length || registrations.length || removedScopes.length || language !== state.language || userChanged) {
      state.mirroring = true;
      try {
        await state.worker.synchronize({ language, registrations, values: store.snapshotScriptValues(refs),
          ...(removedScopes.length > 0 && { removedScopes }), ...(userChanged && { user: user ?? null }) });
      } finally {
        state.mirroring = false;
      }
    }
    state.language = language;
    state.user = user;
    for (const scope of removedScopes) state.registeredScopes.delete(scope);
    for (const { scope } of registrations) state.registeredScopes.add(scope);
  }

  #grantItems(state: WorkerState, instanceKey: string, snapshot: ScriptItemsSnapshot): ItemGrant {
    const shape = snapshot.items.map(({ nodeId, writable }) => [nodeId, [...writable].sort()] as const)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    const signature = JSON.stringify(shape);
    const grants = state.itemGrants.get(instanceKey) ?? new Map<string, ItemGrant>();
    const previous = grants.get(signature);
    if (previous) return previous;

    const access = new Map(shape.map(([nodeId, properties]) => [nodeId, new Set(properties)]));
    const grant = { id: ++state.nextItemGrant, access };
    grants.set(signature, grant);
    state.itemGrants.set(instanceKey, grants);
    return grant;
  }

  async #invoke(state: WorkerState, { invocation, owner, loaded, emitter, triggerDepth = 0 }: InvokeTask): Promise<void> {
    const { trigger } = owner;
    if (this.#snapshot.disabled.has(stoppedHandlerKey(invocation))) {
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
      while (this.#hasPendingMirror(state) && !this.#pauseRequested && state === this.#worker) {
        await this.#mirror(state);
      }
      if (this.#pauseRequested || state !== this.#worker) return;
      const { mount, target } = owner;
      if (emitter && (this.#mounts.get(emitter.key) !== emitter ||
          emitter.scene.kind !== "faceplate" || emitter.scene.interfaceTarget?.disabled)) return;
      const isUnloading = target.event === "Unloaded";
      if (!isUnloading && this.#mounts.get(mount.key) !== mount) return;
      const { scene } = mount;
      if (scene.kind === "faceplate" && !state.registeredScopes.has(invocation.scope)) {
        this.#problem("script-faceplate-scope-unavailable", text.faceplateScopeUnavailable, owner);
        if (trigger) this.#triggers.discard(trigger);
        return;
      }
      const { snapshotItems } = scene;
      const snapshot = isUnloading ? mount.unloadItems : snapshotItems?.(target.itemId);
      if (!isUnloading && snapshotItems && !snapshot?.items.some(({ nodeId }) => nodeId === snapshot.itemId)) {
        if (trigger) this.#triggers.discard(trigger);
        return;
      }
      if (snapshot) {
        const grant = this.#grantItems(state, owner.placementId ?? owner.contextId, snapshot);
        current.invocation = { ...invocation, targetId: JSON.stringify([invocation.targetId, grant.id]), items: snapshot };
        current.admitted = { owner, itemAccess: grant.access };
      }
      if (scene.kind === "faceplate") {
        const properties = isUnloading ? mount.unloadProperties : scene.snapshotProperties?.();
        if (properties !== undefined) current.invocation = { ...current.invocation, faceplateProperties: properties };
      }
      if (trigger) {
        const pending = this.#triggers.take(trigger, this.#scenarioStart);
        if (!pending) return;
        if (pending.depth > triggerDepthLimit) {
          // Retire this worker instead of leaving a paused loop ready to
          // resume. The next explicit Run starts from the current host state.
          this.#pauseRequested = true;
          this.#triggers.setRunning(false);
          this.#resynchronize();
          this.#patch({ mode: "inspect", starting: false, pausing: false });
          this.#problem("script-trigger-feedback-limit", text.triggerFeedbackLimit(triggerDepthLimit), owner);
          return;
        }
        triggerDepth = pending.depth;
        if (pending.data) current.invocation = { ...current.invocation, triggerData: pending.data };
      }
      if (triggerDepth > 0) {
        // A continuation can arrive after this same handler ran at another
        // depth. The worker echoes the opaque target, so key admission by
        // bounded depth as well as item grant, without retaining every run.
        const targetId = JSON.stringify([current.invocation.targetId, "depth", triggerDepth]);
        current.invocation = { ...current.invocation, targetId };
        current.admitted = { ...current.admitted, triggerDepth };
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

  #applyReport(state: WorkerState, { owner, itemAccess, runId, triggerDepth }: AdmittedOwner, report: ScriptInvocationReport,
    source: "script" | "timer", background?: ScriptSliceOrigin): boolean {
    const { store } = this.#options;
    const { mount, trigger } = owner;
    const itemWrites = this.#prepareItemWrites(owner, itemAccess, report.effects.itemWrites ?? []);
    const uiEffects = this.#prepareUiEffects(owner, report.effects.ui);
    const raised = report.ok ? this.#prepareInterfaceEvents(owner, report.effects.raisedEvents) : [];
    if (!itemWrites || !uiEffects || !raised) {
      const withheldLogout = Array.isArray(report.effects.ui) && report.effects.ui.some(isLogout);
      if (report.effects.writes.length > 0 || withheldLogout) {
        // The worker has already applied process writes and logout to its mirror.
        if (!uiEffects || !raised || withheldLogout) this.#disable(owner);
        this.#resynchronize();
      }
      return false;
    }
    const staged = new Map<string, ScalarTagValue>();
    const stale = new Map<string, TagRef>();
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
          coerceTagInput(current.dataType, effect.value) !== effect.value) {
        this.#mirrorDiverged(owner);
        return false;
      }
      const previous = staged.get(key);
      if ((previous ?? current.value) !== effect.previousValue) {
        // A captured start can differ from the format accepted for writes, such as a Date's typed zero.
        if (previous !== undefined || store.tagTimestamp(current.ref) === undefined ||
            (coerceTagInput(current.dataType, effect.previousValue) !== effect.previousValue &&
            store.tagStartValue(current.ref) !== effect.previousValue)) {
          this.#mirrorDiverged(owner);
          return false;
        }
        stale.set(key, current.ref);
      }
      staged.set(key, effect.value);
      if (!stale.has(key)) writes.push({ ref, value: effect.value });
    }
    this.#appendTrace(owner, report.effects.traces);
    this.#recordProblems(report.effects.problems, owner);
    if (trigger && this.#mounts.get(mount.key) === mount && (!background || background.kind === "continuation")) {
      this.#triggers.reads(trigger, report.effects.reads, background ? background.runId : runId, background !== undefined);
    }
    const depth = source === "timer" ? 0 : triggerDepth ?? 0;
    let ownTriggerWrite = false;
    for (const { ref, value } of writes) {
      if (state !== this.#worker) return false;
      const replay = { target: trigger, depth, ownChange: !!trigger && this.#triggers.watches(trigger, ref) };
      this.#replayingTrigger = replay;
      this.#replayingWorkerWrite = true;
      let applied: ReturnType<TagStore["write"]>;
      try { applied = store.write(ref, value, source, owner.exportName); }
      finally {
        this.#replayingWorkerWrite = false;
        this.#replayingTrigger = undefined;
      }
      ownTriggerWrite ||= replay.ownChange;
      if (!applied.ok || store.read(ref)?.value !== value) {
        this.#mirrorDiverged(owner);
        return false;
      }
    }
    if (ownTriggerWrite) this.#noteOwnTriggerWrite(owner);
    if (itemWrites.length > 0 && state === this.#worker && this.#mounts.get(mount.key) === mount) {
      mount.scene.applyItemWrites?.(itemWrites);
    }
    if (!report.ok) this.#problem("script-error", report.message, owner);
    else {
      const completed = background ? background.kind === "continuation" && report.resultState === "settled"
        : report.resultState === undefined;
      if (trigger && completed && state === this.#worker && this.#mounts.get(mount.key) === mount &&
        this.#triggers.isCurrentRun(trigger, background ? background.runId : runId)) {
        const invalid = mount.scene.recordScriptResult?.(trigger.definition, report.value, this.#now());
        if (typeof invalid === "string") this.#problem("script-result-rejected", invalid, owner);
      }
    }
    if (raised.length && state === this.#worker && !this.#pauseRequested) {
      for (const task of raised) this.#tasks.push({ ...task, triggerDepth: depth });
      this.#schedule();
    }
    if (uiEffects.length && state === this.#worker) {
      this.#applyUiBatch(state, owner, uiEffects, source, depth);
    }
    if (stale.size > 0 && state === this.#worker) {
      for (const [key, ref] of stale) this.#refs.set(key, ref);
      this.#schedule();
    }
    return true;
  }

  #applyUiBatch(state: WorkerState, owner: InvocationOwner, effects: readonly ScriptUiEffect[],
    source: "script" | "timer", depth: number): void {
    const { mount, trigger } = owner;
    // Both logout and the viewer's language router update system tags synchronously.
    const replay = { target: trigger, depth, ownChange: false };
    this.#replayingTrigger = replay;
    try {
      if (effects.some(isLogout)) {
        // Only the admitted UserManagement call can write the simulated system user.
        this.#options.store.setSimulatedUser({ name: "", roles: [] }, source, owner.exportName);
      }
      if (state !== this.#worker || this.#mounts.get(mount.key) !== mount) return;
      const viewerEffects = effects.filter((effect) => effect.kind !== "logout");
      if (viewerEffects.length === 0) return;
      const problems = this.#applyUiEffects?.({ sourcePath: mount.sourcePath, instanceKey: mount.key }, viewerEffects);
      if (problems && state === this.#worker) this.#recordProblems(problems, owner);
    } finally {
      this.#replayingTrigger = undefined;
      if (replay.ownChange && state === this.#worker) this.#noteOwnTriggerWrite(owner);
    }
  }

  #noteOwnTriggerWrite(owner: InvocationOwner): void {
    this.#problem("own-trigger-write", text.ownTriggerWrite, owner);
  }

  #prepareInterfaceEvents(owner: InvocationOwner, events?: readonly RaisedInterfaceEvent[]): InvokeTask[] | undefined {
    const { mount } = owner;
    if (!events?.length || this.#pauseRequested || this.#mounts.get(mount.key) !== mount) return [];
    const reject = () => {
      this.#problem("script-interface-event-rejected", text.invalidInterfaceEvent, owner);
      return undefined;
    };
    const target = mount.scene.kind === "faceplate" && mount.scene.interfaceTarget;
    if (!target || !isRaisedEventBatch(events)) return reject();
    // Keep status and display effects from Loaded, but never relay through a disabled container.
    if (target.disabled) return [];
    const parent = this.#mounts.get(target.parentKey);
    const declarations = this.#options.catalog.faceplates.get(mount.sourcePath)?.interfaceEvents;
    if (!parent || parent === mount || !declarations) return reject();

    // Only the owning container can receive the event. Never use a definition,
    // a tag scope or the first similarly named item to choose the destination.
    const tasks: InvokeTask[] = [];
    for (const event of events) {
      const declaration = declarations.find(entry => entry.name === event.name);
      if (!declaration) return reject();
      const handlers = parent.events.filter(entry => entry.itemId === target.itemId && entry.event === event.name);
      const handler = handlers[0];
      const args = interfaceArguments(declaration, event, handler);
      if (!args || handlers.length > 1) return reject();
      if (!handler) continue;
      const task = this.#handler(parent, handler, args);
      if (!task) return reject();
      tasks.push({ ...task, emitter: mount });
    }
    if (tasks.length && this.#tasks.length + tasks.length > interfaceQueueLimit) {
      this.#problem("script-interface-queue-full", text.interfaceQueueFull, owner);
      return undefined;
    }
    return tasks;
  }

  #prepareUiEffects(owner: InvocationOwner, effects: unknown): readonly ScriptUiEffect[] | undefined {
    const { mount, target } = owner;
    if (effects === undefined) return [];
    const batch = Array.isArray(effects) ? Array.from<unknown>(effects) : undefined;
    if (target.kind !== "screen") {
      if (batch?.some(isLogout)) {
        this.#problem("script-ui-effect-rejected", text.faceplateUserChange, owner);
        return undefined;
      }
      return batch?.filter((effect): effect is Extract<ScriptUiEffect, { kind: "focus" }> =>
        isScriptUiEffect(effect) && effect.kind === "focus") ?? [];
    }
    // Logout changes the shared simulated user in the worker even if its screen
    // has since closed. Navigation and dialog requests still need a live viewer.
    if (this.#mounts.get(mount.key) !== mount) return batch?.filter(isLogout) ?? [];
    if (!batch?.every(isScriptUiEffect)) {
      this.#problem("script-ui-effect-rejected", text.invalidUiOperation, owner);
      return undefined;
    }
    return batch;
  }

  #prepareItemWrites(owner: InvocationOwner, itemAccess: ItemAccess | undefined,
    effects: readonly ScriptItemWrite[]): readonly ScriptItemWrite[] | undefined {
    const { mount } = owner;
    // An unload may write tags, but it no longer has a render scene to update.
    if (effects.length === 0 || this.#mounts.get(mount.key) !== mount) return [];

    const writes: ScriptItemWrite[] = [];
    for (const effect of effects) {
      const value = effect && normalizeScriptItemWrite(effect.property, effect.value);
      if (!effect || !itemAccess?.get(effect.nodeId)?.has(effect.property) || value === undefined ||
          !Object.is(value, effect.value) || !mount.scene.applyItemWrites) {
        this.#problem("script-item-write-rejected", text.itemWriteOutsideSnapshot, owner);
        return undefined;
      }
      writes.push({ nodeId: effect.nodeId, property: effect.property, value });
    }
    return writes;
  }

  #mirrorDiverged(owner: InvocationOwner): void {
    this.#disable(owner);
    this.#problem("script-mirror-diverged", text.mirrorDiverged, owner);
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
    if (dropped > 0) this.#problem("script-invocations-dropped", text.droppedInvocations(dropped));
    if (this.#restarts.length >= restartLimit) {
      this.#pauseRequested = true;
      this.#triggers.setRunning(false);
      this.#patch({ mode: "inspect", starting: false, pausing: false, blocked: true });
      this.#problem("script-worker-restart-limit", text.restartLimit);
    } else if (!this.#pauseRequested) {
      this.#patch({ starting: true });
      this.#resumeWorker();
    } else if (this.#snapshot.pausing) this.#patch({ mode: "inspect", pausing: false });
  }

  #disable(owner: InvocationOwner): void {
    this.#patch({ disabled: new Set([...this.#snapshot.disabled, stoppedHandlerKey(owner)]) });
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
      if (stopped) this.#activeStops.set(ownerKey(owner), { problemId: id, contextId: owner.contextId,
        ...(owner.placementId && { placementId: owner.placementId }) });
      if (indexed.size > problemLimit) indexed.delete(indexed.keys().next().value!);
    }
    const problems = [...indexed.values()];
    const ids = new Set(problems.map(({ id }) => id));
    for (const [key, { problemId }] of this.#activeStops) {
      if (!ids.has(problemId)) this.#activeStops.delete(key);
    }
    this.#patch({ problems, stoppedProblemIds: this.#stoppedIds() });
  }

  #retireStops(contextId: string, placementId?: string): void {
    let changed = false;
    for (const [key, stop] of this.#activeStops) {
      if (stop.contextId !== contextId || stop.placementId !== placementId) continue;
      this.#activeStops.delete(key);
      changed = true;
    }
    if (changed) this.#patch({ stoppedProblemIds: this.#stoppedIds() });
  }

  #stoppedIds(): ReadonlySet<string> {
    return new Set(Array.from(this.#activeStops.values(), ({ problemId }) => problemId));
  }
}
