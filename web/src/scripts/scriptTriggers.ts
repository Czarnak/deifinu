import { tagRefKey, type TagRef, type TagStore } from "../render/bindings/tagStore";
import type { ScriptDynamization } from "./scriptCatalog";
import type { ScriptTagRead } from "./scriptRuntime";
import type { ScriptTriggerTag } from "./scriptWorkerProtocol";

const cycleMilliseconds: Readonly<Record<string, number>> = {
  T100ms: 100, T150ms: 150, T250ms: 250, T500ms: 500, T1s: 1_000,
  T2s: 2_000, T5s: 5_000, T10s: 10_000, T1min: 60_000, T1h: 3_600_000,
};

export function scriptCycleMilliseconds(cycle: string): number | undefined {
  return Object.hasOwn(cycleMilliseconds, cycle) ? cycleMilliseconds[cycle] : undefined;
}

export interface ScriptTriggerTarget {
  readonly instanceKey: string;
  readonly contextId: string;
  readonly scope: string;
  readonly definition: ScriptDynamization;
}

interface Schedule {
  // Only dependencies propagate depth. Independent siblings and periodic
  // deadlines must never spend a shared count of pending invocations.
  pendingDepth: number | undefined;
  readonly changed: Set<string>;
  readonly staticDependencies: ReadonlySet<string>;
  dependencies: Set<string>;
  inFlightChanges: Map<string, number> | undefined;
  lastRunId: number | undefined;
  readonly period: number | undefined;
  remaining: number | undefined;
  deadline: number | undefined;
}

export class ScriptTriggerScheduler {
  // Keep the mounted order stable while rotating service within a run.
  readonly #schedules = new Map<ScriptTriggerTarget, Schedule>();
  #rotation = new Set<ScriptTriggerTarget>();
  #running = false;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly store: TagStore, private readonly wake: () => void) {}

  add(targets: readonly ScriptTriggerTarget[]): void {
    const now = performance.now();
    for (const target of targets) {
      const { trigger } = target.definition;
      const period = trigger.kind === "cyclic" ? scriptCycleMilliseconds(trigger.cycle) : undefined;
      const tags = trigger.kind === "tag" ? trigger.tags : trigger.kind === "automatic" ? trigger.staticTags ?? [] : [];
      const staticDependencies = new Set(tags.map((path) => tagRefKey(this.store.resolve({ scope: target.scope, path }))));
      this.#rotation.add(target);
      this.#schedules.set(target, {
        pendingDepth: this.#startsPending(target) ? 1 : undefined, changed: new Set(), staticDependencies,
        dependencies: new Set(staticDependencies),
        inFlightChanges: undefined, lastRunId: undefined, period, remaining: period,
        deadline: this.#running && period !== undefined ? now + period : undefined,
      });
    }
    this.#arm();
  }

  removeInstance(instanceKey: string): void {
    for (const target of this.#schedules.keys()) {
      if (target.instanceKey !== instanceKey) continue;
      this.#schedules.delete(target);
      this.#rotation.delete(target);
    }
    this.#arm();
  }

  reset(): void {
    const now = performance.now();
    this.#rotation = new Set(this.#schedules.keys());
    for (const [target, schedule] of this.#schedules) {
      if (target.definition.trigger.kind === "automatic") schedule.dependencies = new Set(schedule.staticDependencies);
      schedule.pendingDepth = this.#startsPending(target) ? 1 : undefined;
      schedule.changed.clear();
      schedule.lastRunId = undefined;
      schedule.inFlightChanges = undefined;
      schedule.remaining = schedule.period;
      schedule.deadline = this.#running && schedule.period !== undefined ? now + schedule.period : undefined;
    }
    this.#arm();
  }

  setRunning(running: boolean): void {
    if (this.#running === running) return;
    this.#running = running;
    const now = performance.now();
    for (const schedule of this.#schedules.values()) {
      if (running) {
        if (schedule.remaining !== undefined) schedule.deadline = now + schedule.remaining;
      } else if (schedule.deadline !== undefined) {
        schedule.remaining = Math.max(0, schedule.deadline - now);
        schedule.deadline = undefined;
      }
    }
    this.#arm();
  }

  next(): ScriptTriggerTarget | undefined {
    if (!this.#running) return undefined;
    for (const target of this.#rotation) {
      if (this.#schedules.get(target)?.pendingDepth !== undefined) return target;
    }
    return undefined;
  }

  discard(target: ScriptTriggerTarget): void {
    const schedule = this.#schedules.get(target);
    if (!schedule) return;
    schedule.pendingDepth = undefined;
    schedule.changed.clear();
  }

  take(target: ScriptTriggerTarget, startTime: number): {
    depth: number; data: readonly ScriptTriggerTag[] | undefined;
  } | undefined {
    const schedule = this.#schedules.get(target);
    if (schedule?.pendingDepth === undefined) return undefined;
    const depth = schedule.pendingDepth;
    const { trigger } = target.definition;
    const data = trigger.kind === "tag" ? trigger.tags.map((name): ScriptTriggerTag => {
      const ref = { scope: target.scope, path: name };
      const sample = this.store.read(ref);
      return {
        name, value: sample?.value, changed: schedule.changed.has(tagRefKey(sample?.ref ?? this.store.resolve(ref))),
        timeStamp: sample && this.store.scriptTimestamp(ref, startTime),
      };
    }) : undefined;
    this.discard(target);
    schedule.inFlightChanges = trigger.kind === "automatic" ? new Map() : undefined;
    // Rotate served entries so a fast recurring trigger cannot starve the rest.
    this.#rotation.delete(target);
    this.#rotation.add(target);
    return { depth, data };
  }

  begin(target: ScriptTriggerTarget, runId: number): void {
    const schedule = this.#schedules.get(target);
    if (schedule) schedule.lastRunId = runId;
  }

  isCurrentRun(target: ScriptTriggerTarget, runId: number | undefined): boolean {
    return runId !== undefined && this.#schedules.get(target)?.lastRunId === runId;
  }

  reads(target: ScriptTriggerTarget, refs: readonly ScriptTagRead[], runId: number | undefined, background: boolean): void {
    const schedule = this.#schedules.get(target);
    if (!schedule || target.definition.trigger.kind !== "automatic" || !this.isCurrentRun(target, runId)) return;
    if (!background) {
      schedule.dependencies = new Set(schedule.staticDependencies);
      schedule.pendingDepth = undefined;
      schedule.changed.clear();
    }
    for (const ref of refs) {
      const sample = this.store.read({ scope: target.scope, path: ref.accessPath ?? ref.path });
      if (!sample || sample.ref.scope !== ref.scope || sample.ref.path !== ref.path) continue;
      schedule.dependencies.add(tagRefKey(sample.ref));
    }
    for (const [key, depth] of schedule.inFlightChanges ?? []) {
      if (!schedule.dependencies.has(key)) continue;
      schedule.changed.add(key);
      schedule.pendingDepth = Math.max(schedule.pendingDepth ?? 0, depth);
    }
  }

  finish(target: ScriptTriggerTarget): void {
    const schedule = this.#schedules.get(target);
    if (schedule) schedule.inFlightChanges = undefined;
  }

  watches(target: ScriptTriggerTarget, ref: TagRef): boolean {
    return this.#schedules.get(target)?.dependencies.has(tagRefKey(this.store.resolve(ref))) ?? false;
  }

  changed(refs: readonly TagRef[], except: ScriptTriggerTarget | undefined, parentDepth = 0): boolean {
    if (!this.#schedules.size || !refs.length) return false;
    let suppressed = false;
    const keys = refs.map(tagRefKey);
    const depth = parentDepth + 1;
    for (const [target, schedule] of this.#schedules) {
      if (target.definition.trigger.kind === "cyclic") continue;
      for (const key of keys) {
        if (target === except) {
          if (schedule.dependencies.has(key)) suppressed = true;
          continue;
        }
        const changes = schedule.inFlightChanges;
        if (changes) changes.set(key, Math.max(changes.get(key) ?? 0, depth));
        if (!schedule.dependencies.has(key)) continue;
        schedule.changed.add(key);
        // A new input may join a queued change but cannot erase its ancestry.
        schedule.pendingDepth = Math.max(schedule.pendingDepth ?? 0, depth);
      }
    }
    return suppressed;
  }

  #startsPending({ definition: { trigger }, scope }: ScriptTriggerTarget): boolean {
    if (trigger.kind === "automatic") return true;
    return trigger.kind === "tag" && trigger.tags.some((path) => this.store.isTriggerReady({ scope, path }));
  }

  #arm(): void {
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    if (!this.#running) return;
    let earliest = Infinity;
    for (const { deadline } of this.#schedules.values()) {
      if (deadline !== undefined) earliest = Math.min(earliest, deadline);
    }
    if (Number.isFinite(earliest)) this.#timer = setTimeout(() => this.#tick(), Math.max(0, earliest - performance.now()));
  }

  #tick(): void {
    this.#timer = undefined;
    if (!this.#running) return;
    const now = performance.now();
    for (const schedule of this.#schedules.values()) {
      const { deadline, period } = schedule;
      if (deadline === undefined || period === undefined || deadline > now) continue;
      schedule.pendingDepth = 0;
      // Collapse missed cycles after a delayed browser tick while retaining the original phase.
      schedule.deadline = deadline + (Math.floor((now - deadline) / period) + 1) * period;
    }
    this.#arm();
    this.wake();
  }
}
