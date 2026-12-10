import { tagRefKey, type TagRef, type TagStore } from "../render/bindings/tagStore";
import type { ScriptDynamization } from "./scriptCatalog";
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
  pending: boolean;
  readonly changed: Set<string>;
  dependencies: Set<string>;
  inFlightChanges: Set<string> | undefined;
  lastRunId: number | undefined;
  readonly period: number | undefined;
  remaining: number | undefined;
  deadline: number | undefined;
}

export class ScriptTriggerScheduler {
  readonly #schedules = new Map<ScriptTriggerTarget, Schedule>();
  #running = false;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly store: TagStore, private readonly wake: () => void) {}

  add(targets: readonly ScriptTriggerTarget[]): void {
    const now = performance.now();
    for (const target of targets) {
      const { trigger } = target.definition;
      const period = trigger.kind === "cyclic" ? scriptCycleMilliseconds(trigger.cycle) : undefined;
      const dependencies = trigger.kind === "tag" ? new Set(trigger.tags.map((path) =>
        tagRefKey(this.store.resolve({ scope: target.scope, path })))) : new Set<string>();
      this.#schedules.set(target, {
        pending: trigger.kind === "automatic", changed: new Set(), dependencies,
        inFlightChanges: undefined, lastRunId: undefined, period, remaining: period,
        deadline: this.#running && period !== undefined ? now + period : undefined,
      });
    }
    this.#arm();
  }

  removeContext(contextId: string): void {
    for (const target of this.#schedules.keys()) {
      if (target.contextId === contextId) this.#schedules.delete(target);
    }
    this.#arm();
  }

  reset(): void {
    const now = performance.now();
    for (const [target, schedule] of this.#schedules) {
      const automatic = target.definition.trigger.kind === "automatic";
      if (automatic) schedule.dependencies.clear();
      schedule.pending = automatic;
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
    for (const [target, schedule] of this.#schedules) {
      if (schedule.pending) return target;
    }
    return undefined;
  }

  discard(target: ScriptTriggerTarget): void {
    const schedule = this.#schedules.get(target);
    if (!schedule) return;
    schedule.pending = false;
    schedule.changed.clear();
  }

  take(target: ScriptTriggerTarget, startTime: number): readonly ScriptTriggerTag[] | undefined {
    const schedule = this.#schedules.get(target);
    if (!schedule) return undefined;
    const { trigger } = target.definition;
    const data = trigger.kind === "tag" ? trigger.tags.map((name): ScriptTriggerTag => {
      const ref = { scope: target.scope, path: name };
      const sample = this.store.read(ref);
      return {
        name, value: sample?.value, changed: schedule.changed.has(tagRefKey(sample?.ref ?? this.store.resolve(ref))),
        timeStamp: sample && (this.store.tagTimestamp(ref) ?? startTime),
      };
    }) : undefined;
    this.discard(target);
    schedule.inFlightChanges = trigger.kind === "automatic" ? new Set() : undefined;
    // Rotate served entries so a fast recurring trigger cannot starve the rest.
    this.#schedules.delete(target);
    this.#schedules.set(target, schedule);
    return data;
  }

  begin(target: ScriptTriggerTarget, runId: number): void {
    const schedule = this.#schedules.get(target);
    if (schedule) schedule.lastRunId = runId;
  }

  reads(target: ScriptTriggerTarget, refs: readonly TagRef[], runId: number | undefined, background: boolean): void {
    const schedule = this.#schedules.get(target);
    if (!schedule || target.definition.trigger.kind !== "automatic" ||
        runId === undefined || schedule.lastRunId !== runId) return;
    if (!background) {
      schedule.dependencies = new Set();
      schedule.pending = false;
      schedule.changed.clear();
    }
    for (const ref of refs) {
      const sample = this.store.read({ scope: target.scope, path: ref.path });
      if (!sample || sample.ref.scope !== ref.scope || sample.ref.path !== ref.path) continue;
      const key = tagRefKey(sample.ref);
      schedule.dependencies.add(key);
      if (schedule.inFlightChanges?.has(key)) {
        schedule.changed.add(key);
        schedule.pending = true;
      }
    }
  }

  finish(target: ScriptTriggerTarget): void {
    const schedule = this.#schedules.get(target);
    if (schedule) schedule.inFlightChanges = undefined;
  }

  watches(target: ScriptTriggerTarget, ref: TagRef): boolean {
    return this.#schedules.get(target)?.dependencies.has(tagRefKey(this.store.resolve(ref))) ?? false;
  }

  changed(refs: readonly TagRef[], except: ScriptTriggerTarget | undefined): boolean {
    if (!this.#schedules.size || !refs.length) return false;
    let suppressed = false;
    const keys = refs.map(tagRefKey);
    for (const [target, schedule] of this.#schedules) {
      if (target.definition.trigger.kind === "cyclic") continue;
      for (const key of keys) {
        if (target === except) {
          if (schedule.dependencies.has(key)) suppressed = true;
          continue;
        }
        schedule.inFlightChanges?.add(key);
        if (!schedule.dependencies.has(key)) continue;
        schedule.changed.add(key);
        schedule.pending = true;
      }
    }
    return suppressed;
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
      schedule.pending = true;
      // Collapse missed cycles after a delayed browser tick while retaining the original phase.
      schedule.deadline = deadline + (Math.floor((now - deadline) / period) + 1) * period;
    }
    this.#arm();
    this.wake();
  }
}
