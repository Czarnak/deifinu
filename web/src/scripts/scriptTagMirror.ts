import type { BundleTagTable } from "../bundle/types";
import { TagStore, type ScenarioInstanceAddress, type TagMirrorValue, type TagRef } from "../render/bindings/tagStore";

export interface ScriptTagRegistration {
  readonly scope: string;
  readonly upstream: string;
  readonly localTags: readonly unknown[];
  readonly aliases: Readonly<Record<string, string>>;
  readonly address?: ScenarioInstanceAddress;
  readonly instanceNamespace?: string;
}

export interface ScriptTagDelta {
  readonly language?: string;
  readonly registrations?: readonly ScriptTagRegistration[];
  readonly removedScopes?: readonly string[];
  readonly values?: readonly TagMirrorValue[];
  /** Present on a scenario apply or reset, even when no tag values changed. */
  readonly scenarioStartTime?: number;
}

export interface ScriptTagSnapshot extends Omit<ScriptTagDelta, "scenarioStartTime"> {
  readonly tables: readonly BundleTagTable[];
  readonly startTime: number;
}

export class ScriptTagMirror {
  readonly store: TagStore;
  #startTime: number;
  #synchronized = true;

  constructor(snapshot: ScriptTagSnapshot) {
    this.store = new TagStore(snapshot.tables, snapshot.language);
    this.#startTime = snapshot.startTime;
    this.synchronize(snapshot);
  }

  get startTime(): number {
    this.#checkSynchronized();
    return this.#startTime;
  }

  readonly timestampOf = (ref: TagRef): number => {
    const time = this.startTime;
    return Math.max(time, this.store.tagTimestamp(ref) ?? time);
  };

  synchronize(delta: ScriptTagDelta): void {
    // Registrations can infer alias types needed to validate the incoming leaves. If
    // validation fails, the host must send a full snapshot before another slice starts.
    this.#checkSynchronized();
    this.#synchronized = false;
    if (delta.removedScopes) this.store.retireInstanceScopes(delta.removedScopes);
    for (const registration of delta.registrations ?? []) {
      const { scope, localTags, upstream, aliases, address, instanceNamespace } = registration;
      this.store.registerInstance(scope, localTags, upstream, aliases, address, instanceNamespace);
    }
    if (delta.language !== undefined) this.store.setLanguage(delta.language);
    if (delta.values) {
      const result = this.store.applyScriptValues(delta.values);
      if (!result.ok) throw new Error(result.error);
    }
    this.#startTime = delta.scenarioStartTime ?? this.#startTime;
    this.#synchronized = true;
  }

  #checkSynchronized(): void {
    if (!this.#synchronized) throw new Error("Script tags need a full resynchronization.");
  }
}
