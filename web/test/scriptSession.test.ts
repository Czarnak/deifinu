import { parse } from "acorn";
import { describe, expect, it, vi } from "vitest";
import type { BundleFaceplate, BundleTagTable } from "../src/bundle/types";
import type { Bundle } from "../src/generated/types";
import { TagStore } from "../src/render/bindings/tagStore";
import { analyzeScriptApi } from "../src/scripts/scriptApiInventory";
import { readScriptCatalog, type FaceplateScripts, type ScriptCatalog, type ScriptDynamization, type ScriptModule,
  type ScriptTrigger } from "../src/scripts/scriptCatalog";
import {
  ScriptSession, scriptHandlerKey, type ScriptFaceplateInstance, type ScriptUiOrigin, type ScriptUiProblem,
} from "../src/scripts/scriptSession";
import { createScriptRuntime } from "../src/scripts/scriptRuntime";
import { interfaceArguments } from "../src/scripts/scriptInterfaceEvents";
import { hashScriptModules, type ScriptTrustDecision, type ScriptTrustStore } from "../src/scripts/scriptTrust";
import { ScriptTagMirror, type ScriptTagDelta, type ScriptTagSnapshot } from "../src/scripts/scriptTagMirror";
import { ScriptWorkerTimeoutError, type ScriptWorkerObserver } from "../src/scripts/scriptWorker";
import type {
  RaisedInterfaceEvent, ScriptInvocation, ScriptInvocationReport, ScriptItemsSnapshot, ScriptItemWrite, ScriptSliceOrigin, ScriptUiEffect,
} from "../src/scripts/scriptWorkerProtocol";
import { readExampleJson } from "./helpers";

const path = "Demo/Screens/Main.screen.hmi.yml";
const moduleId = "source/Demo/Screens/Main.screen.VirtualEventModule.hmi.js";
const instance = { key: "root", sourcePath: path, rootItemId: "root" };
const events = [["root", "Loaded"], ["root", "Unloaded"], ["button", "Down"], ["button", "Up"]] as const;
const source = events.map(([, event]) => `export function ${event}() {}`).join("\n");
const catalog: ScriptCatalog = {
  modules: new Map([[moduleId, { id: moduleId, path: moduleId, kind: "event", source, imports: [], api: [],
    functions: new Map(events.map(([, event]) => [event, `export function ${event}() {}`])) }]]),
  screens: new Map([[path, { events: events.map(([itemId, event]) => ({ itemId, itemPath: [itemId], event,
    functionName: event, moduleId, source: `export function ${event}() {}` })), dynamizations: [] }]]),
  globals: new Map(), faceplates: new Map(), diagnostics: [],
  roleNames: [],
  apiInventory: { scripts: [], totals: [], willStopBySource: new Map() },
};
const tag = { scope: "", path: "Bit" };
const otherTag = { scope: "", path: "OtherBit" };
const tables: BundleTagTable[] = [{ name: "Demo", path: "Demo.hmi.yml", tags: [
  { name: "Bit", dataType: "Bool", members: [] },
] }];
const triggerTables: BundleTagTable[] = [{ name: "Demo", path: "Demo.hmi.yml", tags: [
  ...tables[0]!.tags, { name: "OtherBit", dataType: "Bool", members: [] },
  { name: "Untouched", dataType: "Bool", members: [] },
] }];

function triggerCatalog(definitions: readonly [name: string, trigger: ScriptTrigger][]): ScriptCatalog {
  const triggerModule = "source/Demo/Screens/Main.screen.VirtualTriggerModule.hmi.js";
  const functions = new Map(definitions.map(([name]) => [name, `export function ${name}() {}`]));
  return {
    ...catalog,
    modules: new Map([...catalog.modules, [triggerModule, {
      id: triggerModule, path: triggerModule, kind: "trigger", source: [...functions.values()].join("\n"),
      imports: [], api: [], functions,
    }]]),
    screens: new Map([[path, { events: catalog.screens.get(path)!.events,
      dynamizations: definitions.map(([name, trigger]) => ({
        itemId: name, itemPath: [name], property: "Text", propertyPath: ["Text"], trigger,
        functionName: name, moduleId: triggerModule, source: functions.get(name)!,
      })) }]]),
  };
}

const faceplateType = "faceplates/SyntheticSwitch-1.0.json";
const faceplateVersion = "faceplates/SyntheticSwitch-2.0.json";

function faceplateCatalog(): ScriptCatalog {
  const modules = new Map(catalog.modules);
  const faceplates = new Map<string, FaceplateScripts>();
  for (const definition of [faceplateType, faceplateVersion]) {
    const functions = new Map(["Loaded", "Unloaded", "Down"].map((event) => [event, `export function ${event}() {}`]));
    const module: ScriptModule = { id: definition, path: definition, kind: "faceplate", functions, imports: [], api: [],
      source: [...functions.values()].join("\n") };
    modules.set(definition, module);
    faceplates.set(definition, { module, rootItemId: definition, events: [...functions].map(([event, source]) => ({
      itemId: event === "Down" ? "control" : definition, itemPath: ["Synthetic faceplate", event],
      moduleId: definition, functionName: event, event, source,
    })) });
  }
  return { ...catalog, modules, faceplates };
}

function result(writes: ScriptInvocationReport["effects"]["writes"] = []): ScriptInvocationReport {
  return { ok: true, value: undefined, effects: { writes, reads: [], traces: [], problems: [] } };
}

function faceplate(key: string, sourcePath = faceplateType): ScriptFaceplateInstance {
  return { kind: "faceplate", key, sourcePath, rootItemId: sourcePath, tagScope: `scope:${key}`,
    snapshotProperties: () => ({ Caption: key }), snapshotItems: (sourceItemId) => {
      const root = `node:${key}:root`;
      const item = `node:${key}:control`;
      return { itemId: sourceItemId === sourcePath ? root : item, items: [
        { nodeId: root, name: "Root", writable: [], values: {} },
        { nodeId: item, name: "Control", writable: ["Text"], values: { Text: key } },
      ] };
    } };
}

class WorkerFixture {
  #id = 0;
  readonly invocationOrigins: ScriptSliceOrigin[] = [];
  pending: { origin: ScriptSliceOrigin; resolve: (report: ScriptInvocationReport) => void } | undefined;
  finishLoad: (() => void) | undefined;
  delay: string | undefined;
  readonly initialize = vi.fn<(snapshot: ScriptTagSnapshot) => Promise<void>>(() => Promise.resolve());
  readonly synchronize = vi.fn<(update: ScriptTagDelta) => Promise<void>>(() => Promise.resolve());
  readonly load = vi.fn(() => Promise.resolve());
  readonly setPaused = vi.fn<(paused: boolean) => Promise<void>>(() => Promise.resolve());
  readonly dropContext = vi.fn(() => Promise.resolve());
  readonly dropInstance = vi.fn<(contextId: string, placementId: string) => Promise<void>>(() => Promise.resolve());
  readonly terminate = vi.fn();
  readonly invokeScript = vi.fn((invocation: ScriptInvocation): Promise<ScriptInvocationReport> => {
    const origin = this.origin(invocation, invocation.kindOfEntry ?? "invoke");
    this.invocationOrigins.push(origin);
    this.observers.onBegin?.(origin);
    if (invocation.exportName !== this.delay) return Promise.resolve(this.createReport(invocation));
    return new Promise((resolve) => { this.pending = { origin, resolve }; });
  });

  constructor(readonly observers: ScriptWorkerObserver, holdFirstLoad = false,
    private readonly createReport: (invocation: ScriptInvocation) => ScriptInvocationReport = () => result()) {
    if (holdFirstLoad) this.load.mockImplementationOnce(() => new Promise<void>((resolve) => {
      this.finishLoad = resolve;
    }));
  }

  origin(invocation: ScriptInvocation | ScriptSliceOrigin, kind: ScriptSliceOrigin["kind"]): ScriptSliceOrigin {
    return { ...invocation, kind, id: ++this.#id, source: kind === "timer" ? "timer" : "script" };
  }

  invocations() { return this.invokeScript.mock.calls.map(([invocation]) => invocation.exportName); }

  finish(report: ScriptInvocationReport): void {
    const pending = this.pending;
    this.pending = undefined;
    pending?.resolve(report);
  }

  stop(origin?: ScriptSliceOrigin): void {
    this.observers.onStopped?.(new ScriptWorkerTimeoutError(), origin ?? this.pending?.origin);
    this.finish(result());
    this.finishLoad?.();
  }
}

function fixture(options: { decisions?: Map<string, ScriptTrustDecision>; desktopProduced?: boolean;
  policy?: boolean; hash?: string | null; realHash?: boolean; now?: () => number; holdFirstLoad?: boolean;
  scriptCatalog?: ScriptCatalog;
  observeMirror?: (mirror: ScriptTagMirror) => void;
  tagTables?: readonly BundleTagTable[]; report?: (invocation: ScriptInvocation) => ScriptInvocationReport;
  applyUiEffects?: (origin: ScriptUiOrigin, effects: readonly ScriptUiEffect[]) => readonly ScriptUiProblem[] | void } = {}) {
  const decisions = options.decisions ?? new Map<string, ScriptTrustDecision>();
  const trustStore: ScriptTrustStore = { read: (hash) => decisions.get(hash), write: (hash, decision) => {
    decisions.set(hash, decision);
  } };
  const tagTables = options.tagTables ?? tables;
  const store = new TagStore(tagTables);
  const workers: WorkerFixture[] = [];
  const session = new ScriptSession({ catalog: options.scriptCatalog ?? catalog, store, tables: tagTables, trustStore,
    desktopProduced: options.desktopProduced ?? false, hasProductionPolicy: () => options.policy ?? true,
    ...(!options.realHash && {
      hash: () => Promise.resolve(options.hash === null ? undefined : options.hash ?? "synthetic-digest"),
    }),
    ...(options.now && { now: options.now }),
    ...(options.applyUiEffects && { applyUiEffects: options.applyUiEffects }),
    createWorker(observers) {
      const worker = new WorkerFixture(observers, workers.length === 0 && options.holdFirstLoad === true, options.report);
      if (options.observeMirror) {
        let mirror: ScriptTagMirror;
        worker.initialize.mockImplementation((snapshot) => {
          mirror = new ScriptTagMirror(snapshot);
          options.observeMirror?.(mirror);
          return Promise.resolve();
        });
        worker.synchronize.mockImplementation((delta) => {
          mirror.synchronize(delta);
          return Promise.resolve();
        });
      }
      workers.push(worker);
      return worker;
    },
  });
  session.connect();
  session.setInstances([instance]);
  return { session, decisions, store, workers };
}

async function enter(session: ScriptSession): Promise<void> {
  await session.requestRun();
  if (session.getSnapshot().trust === "prompt") session.answerTrust(true);
  await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ mode: "run", starting: false }));
}

async function inspect(session: ScriptSession): Promise<void> {
  session.inspect();
  await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ mode: "inspect", pausing: false }));
}

describe("bundle script trust", () => {
  it("hashes the sorted paths and actual compiler input, including names with delimiter characters", async () => {
    const a = { path: "b.js", source: "// a" };
    const b = { path: "a.js", source: "/* :; */" };
    const digest = await hashScriptModules([a, b]);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(await hashScriptModules([b, a])).toBe(digest);
    expect(await hashScriptModules([{ ...a, path: "other.js" }, b])).not.toBe(digest);
    expect(await hashScriptModules([{ ...a, source: "// changed" }, b])).not.toBe(digest);
  });

  it("remembers a denial and lets a user reconsider it explicitly", async () => {
    const first = fixture();
    await first.session.requestRun();
    expect(first.session.getSnapshot().trust).toBe("prompt");
    first.session.answerTrust(false);
    first.session.disconnect();
    const reopened = fixture({ decisions: first.decisions, desktopProduced: true });
    await reopened.session.requestRun();
    expect(reopened.session.getSnapshot()).toMatchObject({ mode: "inspect", trust: "denied" });
    expect(reopened.workers).toHaveLength(0);
    reopened.session.reviewTrust();
    reopened.session.dismissTrust();
    expect(reopened.session.getSnapshot().trust).toBe("denied");
    reopened.session.reviewTrust();
    reopened.session.answerTrust(true);
    expect(reopened.decisions.get("synthetic-digest")).toBe("allow");
    reopened.session.disconnect();
    const saved = fixture({ decisions: first.decisions });
    await saved.session.requestRun();
    expect(saved.session.getSnapshot().mode).toBe("run");
    saved.session.disconnect();
    const changed = fixture({ decisions: first.decisions, hash: "changed-digest" });
    await changed.session.requestRun();
    expect(changed.session.getSnapshot().trust).toBe("prompt");
    changed.session.disconnect();
  });

  it.each(["faceplate", "global"] as const)("prompts again when only a %s module changes source", async (kind) => {
    const shared = "source/Demo/GlobalModules/Shared.hmi.js";
    const sharedSource = "export function read() { return 7; }";
    const globalModule: ScriptModule = { id: shared, path: shared, kind: "global", source: sharedSource,
      functions: new Map([["read", sharedSource]]), imports: [], api: [] };
    const base = faceplateCatalog();
    const scriptCatalog: ScriptCatalog = { ...base,
      globals: new Map([["Shared", globalModule]]), modules: new Map(base.modules).set(shared, globalModule) };
    const first = fixture({ realHash: true, scriptCatalog });
    await first.session.requestRun();
    expect(first.session.getSnapshot().trust).toBe("prompt");
    first.session.answerTrust(true);
    first.session.disconnect();

    const reopen = { decisions: first.decisions, realHash: true };
    const unchanged = fixture({ ...reopen, scriptCatalog });
    await unchanged.session.requestRun();
    expect(unchanged.session.getSnapshot()).toMatchObject({ mode: "run", trust: "allowed" });
    unchanged.session.disconnect();

    const original = kind === "faceplate" ? scriptCatalog.modules.get(faceplateType)! : globalModule;
    const changedModule = { ...original, source: original.source + "\n// One source-only edit." };
    const changedCatalog: ScriptCatalog = {
      ...scriptCatalog, modules: new Map(scriptCatalog.modules).set(original.id, changedModule),
      ...(kind === "faceplate" ? {
        faceplates: new Map(scriptCatalog.faceplates).set(faceplateType, {
          ...scriptCatalog.faceplates.get(faceplateType)!, module: changedModule,
        }),
      } : { globals: new Map(scriptCatalog.globals).set("Shared", changedModule) }),
    };
    const changed = fixture({ ...reopen, scriptCatalog: changedCatalog });
    await changed.session.requestRun();
    expect(changed.session.getSnapshot()).toMatchObject({ mode: "inspect", trust: "prompt" });
    expect(changed.workers).toHaveLength(0);
    changed.session.disconnect();
    expect([...first.decisions]).toEqual([[await hashScriptModules(scriptCatalog.modules.values()), "allow"]]);
  });

  it("prompts every time without crypto and requires the production policy independently", async () => {
    const noCrypto = fixture({ hash: null, desktopProduced: true });
    await enter(noCrypto.session);
    await inspect(noCrypto.session);
    await noCrypto.session.requestRun();
    expect(noCrypto.session.getSnapshot().trust).toBe("prompt");
    expect(noCrypto.decisions.size).toBe(0);
    noCrypto.session.disconnect();

    const noPolicy = fixture({ policy: false, desktopProduced: true });
    await noPolicy.session.requestRun();
    expect(noPolicy.session.getSnapshot().mode).toBe("inspect");
    expect(noPolicy.session.getSnapshot().problems.at(-1)?.code).toBe("script-policy-unavailable");
    expect(noPolicy.workers).toHaveLength(0);
    noPolicy.session.disconnect();
  });
});

describe("peer-trigger feedback", () => {
  const limit = 256;
  function peerFixture(mode: "finite" | "self" | "mutual", ceiling: number, automatic = false) {
    const calls: string[] = [];
    const third = { scope: "", path: "Untouched" };
    const watch = (path: string): ScriptTrigger => automatic
      ? { kind: "automatic", staticTags: [path] } : { kind: "tag", tags: [path] };
    const { session, store, workers } = fixture({
      desktopProduced: true,
      tagTables: triggerTables,
      scriptCatalog: triggerCatalog([
        ["A", watch(tag.path)],
        ["B", watch(otherTag.path)],
        ["C", { kind: "tag", tags: [third.path] }],
        ["Clock", { kind: "cyclic", cycle: "T100ms" }],
      ]),
      report: ({ exportName }) => {
        if (exportName === "Loaded") return result();
        calls.push(exportName);
        // Test harness only. Leave the last handler without a write so even an
        // endless peer loop cannot monopolize the test's microtask queue.
        if (calls.length > ceiling || exportName === "Clock" || exportName === "C") return result();
        const ref = exportName === "A" ? (mode === "self" ? tag : otherTag) : (mode === "mutual" ? tag : third);
        const previousValue = store.read(ref)?.value === true;
        return result([{ path: ref.path, ref, previousValue, value: !previousValue }]);
      },
    });
    return { session, store, workers, calls };
  }

  function separateTasks(worker: WorkerFixture) {
    const invoke = worker.invokeScript.getMockImplementation()!;
    worker.invokeScript.mockImplementation(async (invocation) => {
      const report = await invoke(invocation);
      await new Promise<void>((resolve) => setTimeout(resolve, 1));
      return report;
    });
  }

  it.each(["immediate", "tasks", "automatic"] as const)("stops mutual %s reports before the test ceiling", async (mode) => {
    vi.useFakeTimers({ now: 1_000, toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const { session, store, workers, calls } = peerFixture("mutual", limit + 32, mode === "automatic");
    try {
      await session.requestRun();
      await vi.advanceTimersByTimeAsync(0);
      const worker = workers[0]!;
      if (mode === "tasks") separateTasks(worker);
      let pauseAt = 0;
      if (mode === "immediate") setTimeout(() => {
        pauseAt = calls.length;
        session.inspect();
      }, 0);
      if (mode !== "automatic") store.write(tag, true);
      await vi.advanceTimersByTimeAsync(mode === "tasks" ? 300 : 0);
      if (mode === "immediate") expect(pauseAt).toBe(limit);
      expect(calls.filter((name) => name !== "Clock")).toEqual(
        Array.from({ length: limit }, (_, index) => index % 2 === 0 ? "A" : "B"));
      expect(calls.filter((name) => name === "Clock")).toHaveLength(mode === "tasks" ? 2 : 0);
      expect(worker.terminate).toHaveBeenCalledOnce();
      expect(workers).toHaveLength(1);
      expect(session.getSnapshot()).toMatchObject({
        mode: "inspect", pausing: false, blocked: false, starting: false,
        problems: [{ code: "script-trigger-feedback-limit", stopped: true, script: "A", severity: "error" }],
      });
      expect(session.getSnapshot().problems[0]?.message).toContain(String(limit));
      expect(store.log).toHaveLength(mode === "automatic" ? limit : limit + 1);
      const before = store.revision;
      const late = worker.origin(worker.invocationOrigins[0]!, "timer");
      worker.observers.onBegin?.(late);
      worker.observers.onBackgroundReport?.(late, result([{ path: otherTag.path, ref: otherTag, previousValue: false, value: true }]));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(store.revision).toBe(before);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      session.disconnect();
      vi.useRealTimers();
    }
  });

  it.each(["finite", "mutual"] as const)("services cyclic deadlines and Pause between %s worker tasks", async (mode) => {
    vi.useFakeTimers({ now: 1_000, toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const { session, store, workers, calls } = peerFixture(mode, 256);
    try {
      await session.requestRun();
      await vi.advanceTimersByTimeAsync(0);
      const worker = workers[0]!;
      separateTasks(worker);
      let pauseAt = 0;
      setTimeout(() => {
        pauseAt = calls.length;
        session.inspect();
      }, 220);
      store.write(tag, true);
      await vi.advanceTimersByTimeAsync(225);
      if (mode === "finite") {
        expect(calls).toEqual(["A", "B", "C", "Clock", "Clock"]);
        expect(pauseAt).toBe(5);
      } else {
        expect(calls.flatMap((name, index) => name === "Clock" ? [index] : [])).toEqual([100, 200]);
        expect(pauseAt).toBe(220);
        expect(calls).toHaveLength(pauseAt);
      }
      expect(worker.setPaused).toHaveBeenCalledWith(true);
      expect(session.getSnapshot()).toMatchObject({ mode: "inspect", pausing: false, problems: [] });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(calls).toHaveLength(pauseAt);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      session.disconnect();
      vi.useRealTimers();
    }
  });

  it.each(["finite", "self"] as const)("distinguishes %s writes from scheduled cycles", async (mode) => {
    vi.useFakeTimers({ now: 1_000, toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const ceiling = 64;
    const { session, store, calls } = peerFixture(mode, ceiling);
    try {
      await session.requestRun();
      await vi.advanceTimersByTimeAsync(0);
      store.write(tag, true);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toEqual(mode === "finite" ? ["A", "B", "C"] : ["A"]);
      expect(session.getSnapshot().problems.map(({ code }) => code)).toEqual(mode === "self" ? ["own-trigger-write"] : []);
      const peerCount = calls.length;
      await vi.advanceTimersByTimeAsync(200);
      expect(calls.slice(peerCount)).toEqual(["Clock", "Clock"]);
    } finally {
      session.disconnect();
      vi.useRealTimers();
    }
  });

  it("suppresses a trigger's own language change routed through the viewer", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const { session, store } = fixture({
      desktopProduced: true,
      scriptCatalog: triggerCatalog([["Language", { kind: "tag", tags: ["@CurrentLanguage"] }]]),
      report: ({ exportName }) => {
        if (exportName !== "Language" || ++calls > limit + 32) return result();
        const lcid = store.language === "de-DE" ? 1033 : 1031;
        return { ...result(), effects: { ...result().effects, ui: [{ kind: "language", lcid }] } };
      },
      applyUiEffects: (_, effects) => {
        for (const effect of effects) {
          if (effect.kind === "language") store.setLanguage(effect.lcid === 1031 ? "de-DE" : "en-US");
        }
      },
    });
    try {
      await session.requestRun();
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(1);
      expect(store.language).toBe("de-DE");
      expect(session.getSnapshot().problems.map(({ code }) => code)).toEqual(["own-trigger-write"]);
    } finally {
      session.disconnect();
      vi.useRealTimers();
    }
  });

  it("carries trigger depth through an interface event back to the same device tag", async () => {
    vi.useFakeTimers();
    const scripts = faceplateCatalog();
    const inner = scripts.faceplates.get(faceplateType)!;
    const receive = "export function Receive(item) {}";
    const receiver = { ...scripts.modules.get(moduleId)!, source: receive, functions: new Map([["Receive", receive]]) };
    const scriptCatalog: ScriptCatalog = {
      ...scripts, modules: new Map([...scripts.modules, [moduleId, receiver]]),
      screens: new Map([[path, { events: [{ itemId: "one", itemPath: ["one"], event: "Pulse", moduleId,
        functionName: "Receive", source: receive }], dynamizations: [] }]]),
      faceplates: new Map([[faceplateType, {
        ...inner, events: [], interfaceEvents: [{ name: "Pulse", params: [] }],
        dynamizations: [{ itemId: "control", itemPath: ["Control"], property: "Text", propertyPath: ["Text"],
          trigger: { kind: "tag", tags: ["Alias"] }, moduleId: faceplateType,
          functionName: "Down", source: "export function Down() {}" }],
      }]]),
    };
    const placement = { ...faceplate("one"), interfaceTarget: { parentKey: "root", itemId: "one" } };
    let calls = 0;
    const { session, store } = fixture({ desktopProduced: true, scriptCatalog, report: ({ exportName }) => {
      if (exportName === "Receive") {
        const previousValue = store.read(tag)?.value === true;
        return result([{ path: tag.path, ref: tag, previousValue, value: !previousValue }]);
      }
      if (exportName !== "Down" || ++calls > limit + 32) return result();
      return { ...result(), effects: { ...result().effects, raisedEvents: [{ name: "Pulse", params: {} }] } };
    } });
    store.registerInstance(placement.tagScope, [{ name: "Alias", dataType: "Bool" }], "", { Alias: "Bit" });
    session.setInstances([instance, placement]);
    try {
      await session.requestRun();
      await vi.advanceTimersByTimeAsync(0);
      store.write(tag, true);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(limit);
      expect(session.getSnapshot().problems[0]?.code).toBe("script-trigger-feedback-limit");
    } finally {
      session.disconnect();
      vi.useRealTimers();
    }
  });

  it.each(["shallow", "deep", "timer"] as const)("attributes a late %s write to the originating run", async (mode) => {
    vi.useFakeTimers({ now: 1_000, toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const { session, store, workers, calls } = peerFixture("mutual", limit - 1);
    try {
      await session.requestRun();
      await vi.advanceTimersByTimeAsync(0);
      store.write(tag, true);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(limit);
      const worker = workers[0]!;
      const original = mode === "shallow" ? worker.invocationOrigins[2]! : worker.invocationOrigins.at(-1)!;
      expect(original.exportName).toBe("B");
      if (mode === "deep") {
        store.write(otherTag, !store.read(otherTag)?.value);
        await vi.advanceTimersByTimeAsync(0);
        expect(calls).toHaveLength(limit + 1);
      }
      const late = { ...worker.origin(original, mode === "timer" ? "timer" : "continuation"), runId: original.id };
      const previousValue = store.read(tag)?.value === true;
      worker.observers.onBegin?.(late);
      worker.observers.onBackgroundReport?.(late, result([{ path: tag.path, ref: tag, previousValue, value: !previousValue }]));
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(limit + 1);
      const snapshot = session.getSnapshot();
      if (mode === "deep") expect(snapshot.problems[0]?.code).toBe("script-trigger-feedback-limit");
      else {
        expect(calls.at(-1)).toBe("A");
        expect(snapshot.problems).toEqual([]);
      }
    } finally {
      session.disconnect();
      vi.useRealTimers();
    }
  });

  it("allows a chain that ends at the limit and later independent user writes", async () => {
    vi.useFakeTimers({ now: 1_000, toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const { session, store, calls } = peerFixture("mutual", limit - 1);
    try {
      await session.requestRun();
      await vi.advanceTimersByTimeAsync(0);
      store.write(tag, true);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(limit);
      for (let index = 0; index < limit + 1; index++) {
        store.write(tag, !store.read(tag)?.value);
        await vi.advanceTimersByTimeAsync(0);
      }
      expect(calls).toHaveLength(2 * limit + 1);
      expect(session.getSnapshot()).toMatchObject({ mode: "run", problems: [] });
    } finally {
      session.disconnect();
      vi.useRealTimers();
    }
  });

  it("starts a separate tag chain for each recurring deadline", async () => {
    vi.useFakeTimers({ now: 1_000, toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const { session, store, workers } = fixture({
      desktopProduced: true,
      scriptCatalog: triggerCatalog([
        ["Clock", { kind: "cyclic", cycle: "T100ms" }],
        ["OnBit", { kind: "tag", tags: [tag.path] }],
      ]),
      report: ({ exportName }) => {
        const previousValue = store.read(tag)?.value === true;
        return exportName === "Clock" ? result([{ ref: tag, path: tag.path, previousValue, value: !previousValue }]) : result();
      },
    });
    try {
      await session.requestRun();
      await vi.advanceTimersByTimeAsync((limit + 1) * 100);
      expect(workers[0]?.invocations()).toEqual(["Loaded", ...Array.from({ length: limit + 1 }, () => ["Clock", "OnBit"]).flat()]);
      expect(session.getSnapshot()).toMatchObject({ mode: "run", problems: [] });
    } finally {
      session.disconnect();
      vi.useRealTimers();
    }
  });

  it("does not charge a shared limit for independently ready triggers", async () => {
    const names = Array.from({ length: limit + 16 }, (_, index) => `Independent${index}`);
    const { session, store, workers } = fixture({
      desktopProduced: true,
      scriptCatalog: triggerCatalog(names.map((name) => [name, { kind: "tag", tags: [tag.path] }])),
    });
    try {
      store.write(tag, true);
      await enter(session);
      await vi.waitFor(() => expect(workers[0]?.invocations()).toEqual(["Loaded", ...names]));
      expect(session.getSnapshot()).toMatchObject({ mode: "run", problems: [] });
    } finally {
      session.disconnect();
    }
  });

  it("allows a single script write to wake more siblings than the depth limit", async () => {
    const names = Array.from({ length: limit + 16 }, (_, index) => `Sibling${index}`);
    const siblings: [string, ScriptTrigger][] = names.map((name) => [name, { kind: "tag", tags: [otherTag.path] }]);
    const { session, store, workers } = fixture({
      desktopProduced: true,
      tagTables: triggerTables,
      scriptCatalog: triggerCatalog([["Root", { kind: "tag", tags: [tag.path] }], ...siblings]),
      report: ({ exportName }) => exportName === "Root"
        ? result([{ ref: otherTag, path: otherTag.path, previousValue: false, value: true }]) : result(),
    });
    try {
      await enter(session);
      store.write(tag, true);
      await vi.waitFor(() => expect(workers[0]?.invocations()).toEqual(["Loaded", "Root", ...names]));
      expect(session.getSnapshot()).toMatchObject({ mode: "run", problems: [] });
    } finally {
      session.disconnect();
    }
  });

  it("coalesces independent edits with peer writes without losing the input or erasing feedback depth", async () => {
    vi.useFakeTimers({ now: 1_000, toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const { session, store, workers, calls } = peerFixture("mutual", limit + 32);
    // The edit reaches B after A queues it but before B's worker invocation.
    const unsubscribe = store.subscribe((refs) => {
      if (refs.some((ref) => ref.path === otherTag.path) && store.read(otherTag)?.value === true) {
        queueMicrotask(() => { store.write(otherTag, false); });
      }
    });
    try {
      await session.requestRun();
      await vi.advanceTimersByTimeAsync(0);
      store.write(tag, true);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(limit);
      const peer = workers[0]!.invokeScript.mock.calls.filter(([call]) => call.exportName === "B");
      expect(peer).toHaveLength(limit / 2);
      expect(peer.every(([call]) => call.triggerData?.[0]?.value === false)).toBe(true);
      expect(store.read(otherTag)?.value).toBe(false);
      expect(session.getSnapshot().problems[0]?.code).toBe("script-trigger-feedback-limit");
    } finally {
      unsubscribe();
      session.disconnect();
      vi.useRealTimers();
    }
  });

  it("starts a fresh approved worker after each recovery and ignores reports after disposal", async () => {
    vi.useFakeTimers({ now: 1_000, toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const { session, store, workers, calls } = peerFixture("mutual", limit + 32);
    try {
      for (let run = 1; run <= 2; run++) {
        await session.requestRun();
        await vi.advanceTimersByTimeAsync(0);
        expect(workers).toHaveLength(run);
        expect(workers.at(-1)?.invocations()).toEqual(["Loaded"]);
        expect(session.getSnapshot().stoppedProblemIds.size).toBe(0);
        calls.length = 0;
        store.write(tag, true);
        await vi.advanceTimersByTimeAsync(0);
        expect(calls).toHaveLength(limit);
        expect(session.getSnapshot()).toMatchObject({ mode: "inspect", problems: [{ count: run }] });
        store.reset();
        session.resetFromStore();
        expect(workers).toHaveLength(run);
      }
      await session.requestRun();
      await vi.advanceTimersByTimeAsync(0);
      const final = workers[2]!;
      expect(final.initialize).toHaveBeenCalledOnce();
      expect(final.initialize.mock.calls[0]?.[0].values).toMatchObject([
        { ref: tag, value: false, reset: true }, { ref: otherTag, value: false, reset: true },
      ]);
      final.delay = "B";
      store.write(tag, true);
      await vi.advanceTimersByTimeAsync(0);
      expect(final.pending).toBeDefined();
      const revision = store.revision;
      session.disconnect();
      final.finish(result([{ ref: tag, path: tag.path, previousValue: true, value: false }]));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(store.revision).toBe(revision);
      expect(final.invocations()).toEqual(["Loaded", "A", "B"]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      session.disconnect();
      vi.useRealTimers();
    }
  });
});

describe("script dynamization scheduling", () => {
  function completed(value: unknown = undefined, reads: ScriptInvocationReport["effects"]["reads"] = []):
    Extract<ScriptInvocationReport, { ok: true }> {
    return { ok: true, value, effects: { ...result().effects, reads } };
  }

  it("freezes cyclic phase in Inspect and uses a separate context from Loaded", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const record = vi.fn<(target: ScriptDynamization, result: unknown, time: number) => void>();
    let runs = 0;
    const { session, workers } = fixture({
      desktopProduced: true,
      scriptCatalog: triggerCatalog([["Clock", { kind: "cyclic", cycle: "T150ms" }],
        ["BadCycle", { kind: "cyclic", cycle: "T9ms" }]]),
      report: ({ exportName }) => exportName === "Clock" ? completed(++runs === 1 ? "12:00" : undefined) : result(),
    });
    session.setInstances([{ ...instance, recordScriptResult: record }]);
    try {
      await session.requestRun();
      await vi.advanceTimersByTimeAsync(0);
      const worker = workers[0]!;
      expect(worker.invocations()).toEqual(["Loaded"]);
      await vi.advanceTimersByTimeAsync(50);
      session.inspect();
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(worker.invocations()).toEqual(["Loaded"]);
      await session.requestRun();
      await vi.advanceTimersByTimeAsync(99);
      expect(worker.invocations()).toEqual(["Loaded"]);
      await vi.advanceTimersByTimeAsync(1);
      expect(worker.invocations()).toEqual(["Loaded", "Clock"]);
      const invocations = worker.invokeScript.mock.calls.map(([call]) => call);
      expect(invocations[0]?.contextId).toMatch(/:events$/);
      expect(invocations[1]?.contextId).toMatch(/:dynamizations$/);
      expect(invocations[1]?.kindOfEntry).toBe("trigger");
      await vi.advanceTimersByTimeAsync(150);
      expect(record.mock.calls.map(([, value]) => value)).toEqual(["12:00", undefined]);
      expect(session.getSnapshot().problems.filter(({ code }) => code === "script-trigger-unknown")).toHaveLength(1);
    } finally {
      session.disconnect();
      vi.useRealTimers();
    }
  });

  function readReplayState(mirror: ScriptTagMirror) {
    const context = createScriptRuntime({ store: mirror.store, timestampOf: mirror.timestampOf,
      commitWrites: mirror.commitWrites }).createContext("screen");
    const observed = context.run({ scope: "", startTime: mirror.startTime }, () => {
      const { Tags, HMIRuntime } = context.globals;
      const read = (path: string) => {
        const sample = Tags(path);
        const value = sample.Read();
        return [value, Number(sample.TimeStamp)];
      };
      return { bit: read("Bit"), other: read("OtherBit"), omitted: read("Untouched"),
        language: read("@CurrentLanguage"), user: read("@UserName"), role: HMIRuntime.UserManagement.HasUserRole("Stop") };
    });
    if (!observed.ok) throw observed.error;
    return observed;
  }

  it("replays the same mounted A/B schedule, reads and cyclic deadlines after a prior run", async () => {
    async function replay(reuse: boolean) {
      vi.useFakeTimers({ now: 1_000, toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
      let mirror: ScriptTagMirror;
      const trace: { name: string; time: number; data: ScriptInvocation["triggerData"]; reads: unknown }[] = [];
      const user = { name: "Operator", roles: ["Start"] };
      const { session, store, workers } = fixture({
        desktopProduced: true,
        tagTables: triggerTables,
        scriptCatalog: triggerCatalog([
          ["A", { kind: "tag", tags: ["Bit", "Untouched"] }],
          ["B", { kind: "tag", tags: ["OtherBit"] }],
          ["Clock", { kind: "cyclic", cycle: "T100ms" }],
        ]),
        observeMirror: (active) => { mirror = active; },
        report: ({ exportName, triggerData }) => {
          const observed = readReplayState(mirror);
          trace.push({ name: exportName, time: performance.now(), data: triggerData, reads: observed.value });
          return completed(undefined, observed.effects.reads);
        },
      });
      const flush = () => vi.advanceTimersByTimeAsync(0);
      try {
        if (reuse) {
          // Leave A at the back of the round-robin queue and a timestamp
          // behind for a tag omitted from both replays.
          const omitted = { scope: "", path: "Untouched" };
          store.write(omitted, true);
          store.reset(omitted);
          store.applyScenario("", { Bit: true });
          session.resetFromStore();
          await session.requestRun();
          await flush();
          expect(workers[0]?.invocations()).toEqual(["Loaded", "A"]);
          trace.length = 0;
        }
        await vi.advanceTimersByTimeAsync(50);
        store.setLanguage("pl-PL");
        expect(store.applyScenario("", { Bit: false, OtherBit: false }, [], [], user)).toEqual({ ok: true });
        session.resetFromStore();
        if (!reuse) await session.requestRun();
        await flush();
        const worker = workers.at(-1)!;
        expect(worker.initialize).toHaveBeenCalledOnce();
        expect(worker.invocations()).toEqual(["Loaded", "A", "B"]);
        expect(trace[1]).toMatchObject({
          time: 50, data: [
            { name: "Bit", changed: false, value: false, timeStamp: 1_050 },
            { name: "Untouched", changed: false, value: false, timeStamp: 1_050 },
          ],
          reads: { bit: [false, 1_050], other: [false, 1_050], omitted: [false, 1_050],
            language: [1045, 1_050], user: ["Operator", 1_050], role: false },
        });

        // A requeues while it runs, but B must receive its turn first.
        await vi.advanceTimersByTimeAsync(10);
        worker.delay = "A";
        store.write(tag, true);
        await flush();
        expect(worker.pending?.origin.exportName).toBe("A");
        store.write(tag, false);
        store.write(otherTag, true);
        worker.delay = undefined;
        worker.finish(result());
        await flush();
        expect(worker.invocations().slice(-3)).toEqual(["A", "B", "A"]);
        expect(trace.at(-1)?.data?.[0]).toEqual({ name: "Bit", changed: true, value: false, timeStamp: 1_060 });

        // A same-value write must not move one clock without the other or
        // retrigger A. Its next invocation reads the unchanged Bit as a peer.
        const beforeRepeat = trace.length;
        await vi.advanceTimersByTimeAsync(5);
        store.write(tag, false);
        await flush();
        expect(trace).toHaveLength(beforeRepeat);
        await vi.advanceTimersByTimeAsync(5);
        store.write({ scope: "", path: "Untouched" }, true);
        await flush();
        expect(trace.at(-1)).toMatchObject({
          name: "A", data: [
            { name: "Bit", changed: false, value: false, timeStamp: 1_060 },
            { name: "Untouched", changed: true, value: true, timeStamp: 1_070 },
          ],
          reads: { bit: [false, 1_060], omitted: [true, 1_070] },
        });
        await vi.advanceTimersByTimeAsync(79);
        expect(worker.invocations()).not.toContain("Clock");
        await vi.advanceTimersByTimeAsync(1);
        expect(trace.at(-1)).toMatchObject({ name: "Clock", time: 150 });
        await vi.advanceTimersByTimeAsync(100);
        expect(trace.at(-1)).toMatchObject({ name: "Clock", time: 250 });

        // Repeat a fixed stream of writes and per-leaf resets in both runs.
        // The extra worker starts with a snapshot between two cyclic ticks.
        let seed = 12;
        for (let step = 0; step < 16; step++) {
          seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
          await vi.advanceTimersByTimeAsync(5);
          const target = seed & 1 ? tag : otherTag;
          if (seed % 5 === 0) store.reset(target);
          else expect(store.write(target, (seed & 16) !== 0)).toEqual({ ok: true });
          if (step === 7) session.resetFromStore();
          await flush();
        }
        expect(workers.at(-1)).not.toBe(worker);
        expect(workers.at(-1)?.initialize).toHaveBeenCalledOnce();
        store.reset();
        session.resetFromStore();
        await flush();
        expect(workers.at(-1)?.invocations()).toEqual(["Loaded"]);
        expect(trace.at(-1)?.reads).toMatchObject({ bit: [false, 1_330], other: [false, 1_330],
          language: [1045, 1_330], user: ["", 1_330], role: true });
        expect(session.getSnapshot().problems).toEqual([]);
        return trace;
      } finally {
        session.disconnect();
        vi.useRealTimers();
      }
    }

    const cold = await replay(false);
    expect(await replay(true)).toEqual(cold);
  });

  it("coalesces Inspect changes and reports scenario values as load data", async () => {
    const { session, store, workers } = fixture({
      desktopProduced: true, tagTables: triggerTables, now: () => 100,
      scriptCatalog: triggerCatalog([["OnBits", { kind: "tag", tags: ["Bit", "OtherBit", "Untouched"] }]]),
    });
    try {
      await enter(session);
      const worker = workers[0]!;
      await inspect(session);
      store.write(tag, true);
      store.write(tag, false);
      store.write(otherTag, true);
      expect(worker.invocations()).toEqual(["Loaded"]);
      await enter(session);
      await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded", "OnBits"]));
      const bitTime = store.tagTimestamp(tag);
      const otherTime = store.tagTimestamp(otherTag);
      expect(bitTime).toBeTypeOf("number");
      expect(otherTime).toBeTypeOf("number");
      expect(worker.invokeScript.mock.calls[1]?.[0].triggerData).toEqual([
        { name: "Bit", value: false, changed: true, timeStamp: bitTime },
        { name: "OtherBit", value: true, changed: true, timeStamp: otherTime },
        { name: "Untouched", value: false, changed: false, timeStamp: 100 },
      ]);
      expect(store.applyScenario("", { Bit: true }).ok).toBe(true);
      session.resetFromStore();
      await vi.waitFor(() => expect(workers[1]?.invocations()).toEqual(["Loaded", "OnBits"]));
      const dataset = workers[1]?.invokeScript.mock.calls[1]?.[0].triggerData;
      expect(dataset?.map(({ name, value, changed }) => [name, value, changed])).toEqual([
        ["Bit", true, false], ["OtherBit", false, false], ["Untouched", false, false],
      ]);
    } finally {
      session.disconnect();
    }
  });

  it("keeps an omitted Bool dormant after prior edits without admitting stale writes", async () => {
    const { session, store, workers } = fixture({ desktopProduced: true,
      scriptCatalog: triggerCatalog([["OnBit", { kind: "tag", tags: ["Bit"] }]]) });
    try {
      await enter(session);
      expect(store.write(tag, true).ok).toBe(true);
      await vi.waitFor(() => expect(workers[0]?.invocations()).toEqual(["Loaded", "OnBit"]));
      expect(store.applyScenario("", {}).ok).toBe(true);
      session.resetFromStore();
      const current = workers[1]!;
      await vi.waitFor(() => expect(current.invocations()).toEqual(["Loaded"]));
      current.delay = "Down";
      session.invokeEvent("root", "button", "Down");
      await vi.waitFor(() => expect(current.pending).toBeDefined());
      current.finish(result([{ path: tag.path, ref: tag, previousValue: true, value: true }]));
      await vi.waitFor(() => expect(current.synchronize).toHaveBeenCalledOnce());
      expect(store.read(tag)?.value).toBe(false);
      expect(workers).toHaveLength(2);
      expect(session.getSnapshot().problems).toEqual([]);
      expect(store.applyScenario("", { Bit: false }).ok).toBe(true);
      session.resetFromStore();
      await vi.waitFor(() => expect(workers[2]?.invocations()).toEqual(["Loaded", "OnBit"]));
      expect(workers[2]?.invokeScript.mock.calls[1]?.[0].triggerData).toMatchObject([
        { name: "Bit", value: false, changed: false },
      ]);
    } finally {
      session.disconnect();
    }
  });

  it("loads configured and written type-default values, and waits for an unwritten default", async () => {
    const tagTables: BundleTagTable[] = [{ name: "Demo", path: "Demo.hmi.yml", tags: [
      { name: "Configured", dataType: "DInt", startValue: "0", members: [] },
      ...triggerTables[0]!.tags,
    ] }];
    const onTag = (name: string): ScriptTrigger => ({ kind: "tag", tags: [name] });
    const { session, store, workers } = fixture({
      desktopProduced: true, tagTables,
      scriptCatalog: triggerCatalog([["Start", onTag("Configured")], ["Written", onTag(tag.path)],
        ["Untouched", onTag("Untouched")]]),
    });
    try {
      await enter(session);
      const worker = workers[0]!;
      await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded", "Start"]));
      expect(worker.invokeScript.mock.calls[1]?.[0].triggerData).toMatchObject([
        { name: "Configured", value: 0, changed: false },
      ]);
      expect(store.write(tag, false).ok).toBe(true);
      session.setInstances([]);
      session.setInstances([instance]);
      await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded", "Start", "Unloaded", "Loaded", "Start", "Written"]));
      expect(worker.invokeScript.mock.calls.at(-1)?.[0].triggerData).toMatchObject([
        { name: tag.path, value: false, changed: false, timeStamp: store.tagTimestamp(tag) },
      ]);
    } finally {
      session.disconnect();
    }
  });

  it("replaces automatic dependencies and notices a newly read tag changed in flight", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    let calls = 0;
    const { session, store, workers } = fixture({
      desktopProduced: true, tagTables: triggerTables,
      scriptCatalog: triggerCatalog([["Auto", { kind: "automatic" }]]),
      report: ({ exportName }) => exportName === "Auto" ? completed(1, [calls++ === 0 ? tag : otherTag]) : result(),
    });
    try {
      await session.requestRun();
      await vi.advanceTimersByTimeAsync(0);
      const worker = workers[0]!;
      expect(worker.invocations()).toEqual(["Loaded", "Auto"]);
      worker.delay = "Auto";
      store.write(tag, true);
      await vi.advanceTimersByTimeAsync(0);
      expect(worker.pending?.origin.exportName).toBe("Auto");
      store.write(otherTag, true);
      worker.delay = undefined;
      worker.finish(completed(null, [otherTag]));
      await vi.advanceTimersByTimeAsync(0);
      expect(worker.invocations()).toEqual(["Loaded", "Auto", "Auto", "Auto"]);
      store.write(tag, false);
      await vi.advanceTimersByTimeAsync(0);
      expect(worker.invocations()).toEqual(["Loaded", "Auto", "Auto", "Auto"]);
      store.write(otherTag, false);
      await vi.advanceTimersByTimeAsync(0);
      expect(worker.invocations()).toEqual(["Loaded", "Auto", "Auto", "Auto", "Auto"]);
    } finally {
      session.disconnect();
      vi.useRealTimers();
    }
  });

  it("keeps static automatic dependencies while updating the last run's computed reads", async () => {
    const literal = { scope: "", path: "Untouched" };
    const automatic = { kind: "automatic", staticTags: [literal.path] } as const;
    let runs = 0;
    const { session, store, workers } = fixture({
      desktopProduced: true, tagTables: triggerTables, scriptCatalog: triggerCatalog([["Auto", automatic]]),
      report: ({ exportName }) => exportName === "Auto" ? completed(++runs, [runs === 1 ? tag : otherTag]) : result(),
    });
    try {
      await enter(session);
      const worker = workers[0]!;
      await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded", "Auto"]));
      worker.delay = "Auto";
      store.write(tag, true);
      await vi.waitFor(() => expect(worker.pending?.origin.exportName).toBe("Auto"));
      store.write(literal, true);
      worker.delay = undefined;
      worker.finish(completed(null, [otherTag]));
      await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded", "Auto", "Auto", "Auto"]));
      store.write(literal, false);
      await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded", "Auto", "Auto", "Auto", "Auto"]));
    } finally {
      session.disconnect();
    }
  });

  it("does not rerun for a static tag referenced only by a write in an inactive branch", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const source = 'export function Auto() { if (Tags("Bit").Read()) Tags("OtherBit").Write(false); }';
    const [report] = analyzeScriptApi(parse(source, { ecmaVersion: "latest", sourceType: "module" }), "screen");
    const record = vi.fn<(target: ScriptDynamization, result: unknown, time: number) => void>();
    const { session, store, workers } = fixture({
      desktopProduced: true, tagTables: triggerTables,
      scriptCatalog: triggerCatalog([["Auto", { kind: "automatic", staticTags: report?.tagNames ?? [] }]]),
      report(invocation) {
        if (invocation.kindOfEntry !== "trigger") return result();
        const run = context.run({ scope: invocation.scope, startTime: 0 }, () => {
          if (context.globals.Tags(tag.path).Read()) context.globals.Tags(otherTag.path).Write(false);
          return "inactive";
        });
        if (!run.ok) throw new Error("Synthetic automatic trigger failed.", { cause: run.error });
        expect(run.effects.reads).toEqual([tag]);
        expect(run.effects.writes).toEqual([]);
        return run;
      },
    });
    const context = createScriptRuntime({ store }).createContext("screen");
    session.setInstances([{ ...instance, recordScriptResult: record }]);
    try {
      await session.requestRun();
      await vi.advanceTimersByTimeAsync(0);
      expect(record).toHaveBeenCalledTimes(1);
      expect(store.write(otherTag, true).ok).toBe(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(record).toHaveBeenCalledTimes(1);
      expect(workers[0]?.invocations()).toEqual(["Loaded", "Auto"]);
    } finally {
      session.disconnect();
      vi.useRealTimers();
    }
  });

  it("records the latest Promise result, including undefined, and ignores stale settlements and timer values", async () => {
    const record = vi.fn<(target: ScriptDynamization, result: unknown, time: number) => void>();
    const { session, store, workers } = fixture({
      desktopProduced: true, tagTables: triggerTables,
      scriptCatalog: triggerCatalog([["Tagged", { kind: "tag", tags: [tag.path] }]]),
      report: ({ exportName }) => exportName === "Tagged" ? { ...completed("pending"), resultState: "pending" } : result(),
    });
    session.setInstances([{ ...instance, recordScriptResult: record }]);
    try {
      await enter(session);
      const worker = workers[0]!;
      const origins = () => worker.invocationOrigins.filter(({ exportName }) => exportName === "Tagged");
      store.write(tag, true);
      await vi.waitFor(() => expect(origins()).toHaveLength(1));
      store.write(tag, false);
      await vi.waitFor(() => expect(origins()).toHaveLength(2));
      const [old, latest] = origins() as [ScriptSliceOrigin, ScriptSliceOrigin];
      expect(record).not.toHaveBeenCalled();
      const settled = (run: ScriptSliceOrigin, value: unknown) => {
        const origin = { ...worker.origin(run, "continuation"), runId: run.id };
        worker.observers.onBegin?.(origin);
        worker.observers.onBackgroundReport?.(origin, { ...completed(value), resultState: "settled" });
      };
      const noise = { ...worker.origin(latest, "timer"), runId: latest.id };
      worker.observers.onBegin?.(noise);
      worker.observers.onBackgroundReport?.(noise, completed("ordinary timer"));
      settled(latest, undefined);
      settled(old, "stale");
      expect(record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ functionName: "Tagged" }),
        undefined, expect.any(Number));
    } finally {
      session.disconnect();
    }
  });

  it("records a faceplate result in its owning placement and retains its sibling's trigger on removal", async () => {
    const scriptCatalog = faceplateCatalog();
    const scripts = scriptCatalog.faceplates.get(faceplateType)!;
    scripts.dynamizations = [{ itemId: "control", itemPath: ["Synthetic faceplate", "Control"],
      property: "Text", propertyPath: ["Text"], trigger: { kind: "automatic", staticTags: ["Local"] },
      moduleId: faceplateType, functionName: "Down", source: "export function Down() {}" }];
    const { session, store, workers } = fixture({ desktopProduced: true, scriptCatalog,
      report: (invocation) => invocation.kindOfEntry === "trigger" ? completed(invocation.scope) : result() });
    const a = { ...faceplate("a"), recordScriptResult: vi.fn() };
    const b = { ...faceplate("b"), recordScriptResult: vi.fn() };
    for (const mount of [a, b]) store.registerInstance(mount.tagScope, [{ name: "Local", dataType: "Int" }], "");
    session.setInstances([a, b]);
    try {
      await enter(session);
      const worker = workers[0]!;
      for (const mount of [a, b]) await vi.waitFor(() => expect(mount.recordScriptResult).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ functionName: "Down" }), mount.tagScope, expect.any(Number),
      ));
      const invocations = worker.invokeScript.mock.calls.map(([call]) => call);
      const triggerA = invocations.find(({ kindOfEntry, scope }) => kindOfEntry === "trigger" && scope === a.tagScope);
      expect(triggerA).toMatchObject({ kind: "faceplate", faceplateProperties: { Caption: "a" },
        items: { itemId: "node:a:control" } });
      expect(triggerA?.placementId).toBeDefined();
      session.setInstances([b]);
      store.write({ scope: b.tagScope, path: "Local" }, 2);
      await vi.waitFor(() => expect(b.recordScriptResult).toHaveBeenCalledTimes(2));
      expect(a.recordScriptResult).toHaveBeenCalledTimes(1);
    } finally {
      session.disconnect();
    }
  });

  it("reruns a faceplate trigger for a computed alias on its device tag only", async () => {
    const scriptCatalog = faceplateCatalog();
    scriptCatalog.faceplates.get(faceplateType)!.dynamizations = [{ itemId: "control", itemPath: ["Control"],
      property: "Text", propertyPath: ["Text"], trigger: { kind: "automatic" }, moduleId: faceplateType,
      functionName: "Down", source: "export function Down() {}" }];
    const { session, store } = fixture({
      desktopProduced: true, tagTables: triggerTables, scriptCatalog,
      report(invocation) {
        if (invocation.kindOfEntry !== "trigger") return result();
        const run = context.run({ scope: invocation.scope, startTime: 0 }, () => {
          const name = ["In", "put"].join("");
          return context.globals.Tags(name).Read();
        });
        if (!run.ok) throw new Error("Synthetic faceplate trigger failed.", { cause: run.error });
        return run;
      },
    });
    const context = createScriptRuntime({ store }).createContext("faceplate");
    type RecordResult = NonNullable<ScriptFaceplateInstance["recordScriptResult"]>;
    const a = { ...faceplate("a"), recordScriptResult: vi.fn<RecordResult>() };
    const b = { ...faceplate("b"), recordScriptResult: vi.fn<RecordResult>() };
    store.registerInstance(a.tagScope, [], "", { Input: tag.path });
    store.registerInstance(b.tagScope, [], "", { Input: otherTag.path });
    session.setInstances([a, b]);
    try {
      await enter(session);
      for (const mount of [a, b]) await vi.waitFor(() => expect(mount.recordScriptResult).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ functionName: "Down" }), false, expect.any(Number),
      ));
      expect(store.write(tag, true).ok).toBe(true);
      await vi.waitFor(() => expect(a.recordScriptResult).toHaveBeenCalledTimes(2));
      expect(a.recordScriptResult.mock.calls.map(([, value]) => value)).toEqual([false, true]);
      expect(b.recordScriptResult).toHaveBeenCalledTimes(1);
    } finally {
      session.disconnect();
    }
  });

  it("suppresses own trigger writes to descendants while still admitting a peer trigger", async () => {
    const record = { scope: "", path: "Record" };
    const member = { scope: "", path: "Record.Flag" };
    const tagTables: BundleTagTable[] = [{ name: "Demo", path: "Demo.hmi.yml", tags: [
      { name: record.path, dataType: "Struct", members: [
        { name: "Flag", dataType: "Bool", startValue: "false", members: [] },
      ] },
    ] }];
    const listensToRecord: ScriptTrigger = { kind: "tag", tags: [record.path] };
    const { session, store, workers } = fixture({
      desktopProduced: true, tagTables,
      scriptCatalog: triggerCatalog([["Writer", listensToRecord], ["Peer", listensToRecord]]),
      report: ({ exportName }) => exportName === "Writer"
        ? result([{ path: member.path, ref: member, previousValue: true, value: false }]) : result(),
    });
    try {
      await enter(session);
      expect(store.write(member, true).ok).toBe(true);
      const worker = workers[0]!;
      await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded", "Writer", "Peer"]));
      expect(store.read(member)?.value).toBe(false);
      expect(session.getSnapshot().problems.filter(({ code }) => code === "own-trigger-write"))
        .toMatchObject([{ script: "Writer", severity: "warning", count: 1 }]);
    } finally {
      session.disconnect();
    }
  });

  it("ignores an old mount's trigger result and retires its isolated context", async () => {
    const before = vi.fn<(target: ScriptDynamization, result: unknown, time: number) => void>();
    const after = vi.fn<(target: ScriptDynamization, result: unknown, time: number) => void>();
    const { session, store, workers } = fixture({
      desktopProduced: true, tagTables: triggerTables,
      scriptCatalog: triggerCatalog([["Tagged", { kind: "tag", tags: ["Bit"] }]]),
    });
    session.setInstances([{ ...instance, recordScriptResult: before }]);
    try {
      await enter(session);
      const worker = workers[0]!;
      worker.delay = "Tagged";
      store.write(tag, true);
      await vi.waitFor(() => expect(worker.pending?.origin.exportName).toBe("Tagged"));
      const retired = worker.pending?.origin.contextId;
      session.setInstances([]);
      session.setInstances([{ ...instance, recordScriptResult: after }]);
      worker.delay = undefined;
      worker.finish({ ok: true, value: "stale", effects: result([
        { path: otherTag.path, ref: otherTag, previousValue: false, value: true },
      ]).effects });
      await vi.waitFor(() => expect(worker.dropContext).toHaveBeenCalledWith(retired));
      expect(store.read(otherTag)?.value).toBe(true);
      expect(before).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(after).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ functionName: "Tagged" }), undefined, expect.any(Number),
      ));
      expect(worker.invokeScript.mock.calls.at(-1)?.[0].contextId).not.toBe(retired);
      expect(worker.invokeScript.mock.calls.at(-1)?.[0].triggerData).toMatchObject([{ value: true, changed: false }]);
      store.write(tag, false);
      await vi.waitFor(() => expect(after).toHaveBeenCalledTimes(2));
      expect(after.mock.calls.map(([, value]) => value)).toEqual([undefined, undefined]);
      expect(worker.invokeScript.mock.calls.at(-1)?.[0].triggerData).toMatchObject([{ value: false, changed: true }]);
    } finally {
      session.disconnect();
    }
  });
});

describe("script session lifetime", () => {
  it("retires popup scopes only after child lifecycle work and both context drops settle", async () => {
    const { session, store, workers } = fixture({
      desktopProduced: true,
      scriptCatalog: triggerCatalog([["Tagged", { kind: "tag", tags: ["Bit"] }]]),
    });
    const popupScope = "synthetic-popup-faceplate";
    store.registerInstance(popupScope, [], "", {}, undefined, "synthetic-popup");
    const onRetired = vi.fn(() => store.retireInstanceScopes([popupScope]));
    session.setInstances([
      { ...instance, key: "popup", onRetired },
      { ...instance, key: "popup-window" },
    ]);
    try {
      await enter(session);
      const worker = workers[0]!;
      await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded", "Loaded"]));
      expect(worker.initialize.mock.calls[0]?.[0].registrations?.some(({ scope }) => scope === popupScope)).toBe(true);

      worker.delay = "Unloaded";
      session.setInstances([]);
      await vi.waitFor(() => expect(worker.pending?.origin.exportName).toBe("Unloaded"));
      const popupEventContext = worker.pending?.origin.contextId;
      expect(onRetired).not.toHaveBeenCalled();
      worker.finish(result([{ path: "Bit", ref: tag, previousValue: false, value: true }]));
      await vi.waitFor(() => {
        expect(worker.pending?.origin.exportName).toBe("Unloaded");
        expect(worker.pending?.origin.contextId).not.toBe(popupEventContext);
      });
      expect(worker.dropContext).toHaveBeenCalledTimes(2);
      expect(onRetired).not.toHaveBeenCalled();

      let releaseLastDrop: (() => void) | undefined;
      worker.dropContext.mockImplementationOnce(() => Promise.resolve())
        .mockImplementationOnce(() => new Promise<void>((resolve) => { releaseLastDrop = resolve; }));
      worker.finish(result());
      await vi.waitFor(() => expect(releaseLastDrop).toBeDefined());
      expect(worker.dropContext).toHaveBeenCalledTimes(4);
      expect(onRetired).not.toHaveBeenCalled();
      releaseLastDrop?.();
      await vi.waitFor(() => expect(worker.synchronize.mock.calls.some(([delta]) =>
        delta.removedScopes?.includes(popupScope) === true)).toBe(true));
      expect(onRetired).toHaveBeenCalledOnce();
      expect(store.read(tag)?.value).toBe(true);
    } finally {
      session.disconnect();
    }
  });

  it("retires immediately without a worker, and waits only for drops while paused", async () => {
    const { session, workers } = fixture({ desktopProduced: true });
    const onRetired = vi.fn();
    session.setInstances([{ ...instance, onRetired }]);
    session.setInstances([]);
    expect(onRetired).toHaveBeenCalledOnce();

    session.setInstances([{ ...instance, onRetired }]);
    try {
      await enter(session);
      const worker = workers[0]!;
      await inspect(session);
      let releaseDrop: (() => void) | undefined;
      worker.dropContext.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseDrop = resolve; }));
      session.setInstances([]);
      await vi.waitFor(() => expect(releaseDrop).toBeDefined());
      expect(onRetired).toHaveBeenCalledOnce();
      releaseDrop?.();
      await vi.waitFor(() => expect(onRetired).toHaveBeenCalledTimes(2));
      expect(worker.invocations()).toEqual(["Loaded"]);
    } finally {
      session.disconnect();
    }
  });

  it.each(["disconnect", "reset", "watchdog"] as const)(
    "flushes pending retirements once on %s without retiring a mounted replacement", async (action) => {
      const { session, workers } = fixture({ desktopProduced: true });
      const onRetired = vi.fn();
      const keepMounted = vi.fn();
      session.setInstances([{ ...instance, onRetired }]);
      try {
        await enter(session);
        const worker = workers[0]!;
        worker.delay = "Unloaded";
        session.setInstances([{ ...instance, key: "replacement", onRetired: keepMounted }]);
        await vi.waitFor(() => expect(worker.pending?.origin.exportName).toBe("Unloaded"));
        expect(onRetired).not.toHaveBeenCalled();
        if (action === "disconnect") session.disconnect();
        else if (action === "reset") session.resetFromStore();
        else worker.stop();
        expect(onRetired).toHaveBeenCalledOnce();
        worker.finish(result());
        await Promise.resolve();
        expect(onRetired).toHaveBeenCalledOnce();
        expect(keepMounted).not.toHaveBeenCalled();
      } finally {
        session.disconnect();
      }
    },
  );

  it("keeps one worker across screen placements and fires lifecycle handlers only in Run", async () => {
    const { session, workers } = fixture({ desktopProduced: true });
    await enter(session);
    const worker = workers[0]!;
    await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded"]));
    const first = worker.invokeScript.mock.calls[0]![0];
    session.setInstances([{ ...instance, key: "window" }]);
    await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded", "Unloaded", "Loaded"]));
    expect(worker.invokeScript.mock.calls[1]![0].contextId).toBe(first.contextId);
    expect(worker.invokeScript.mock.calls[2]![0].contextId).not.toBe(first.contextId);
    expect(worker.dropContext).toHaveBeenCalledOnce();
    session.inspect();
    session.setInstances([{ ...instance, key: "popup" }]);
    await vi.waitFor(() => expect(worker.dropContext).toHaveBeenCalledTimes(2));
    expect(worker.invocations()).toEqual(["Loaded", "Unloaded", "Loaded"]);
    await enter(session);
    await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded", "Unloaded", "Loaded", "Loaded"]));
    expect(workers).toHaveLength(1);
    session.disconnect();
  });

  it("admits simulator inputs only on an approved, mounted, idle handler", async () => {
    const { session, workers } = fixture({ desktopProduced: true });
    expect(session.simulateEvent("root", "button", "Down", [])).toBe(false);
    await enter(session);
    const worker = workers[0]!;
    await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded"]));
    expect(session.canSimulateEvent("root", "button", "Missing")).toBe(false);
    expect(session.canSimulateEvent("missing", "button", "Down")).toBe(false);
    expect(session.canSimulateEvent("root", "button", "Down")).toBe(true);
    worker.delay = "Down";
    expect(session.simulateEvent("root", "button", "Down", [17, true])).toBe(true);
    await vi.waitFor(() => expect(worker.pending).toBeDefined());
    expect(worker.invokeScript.mock.calls.at(-1)![0].args).toEqual([17, true]);
    expect(session.simulateEvent("root", "button", "Up", [])).toBe(false);
    worker.finish(result());
    session.setInstances([]);
    expect(session.canSimulateEvent("root", "button", "Down")).toBe(false);
    session.disconnect();
  });

  it("ignores Inspect clicks and accepts a previously begun continuation and timer only on its private slices", async () => {
    const { session, store, workers } = fixture({ desktopProduced: true });
    session.invokeEvent("root", "button", "Down");
    await enter(session);
    const worker = workers[0]!;
    await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded"]));
    worker.delay = "Down";
    session.invokeEvent("root", "button", "Down");
    await vi.waitFor(() => expect(worker.pending).toBeDefined());
    const invocation = worker.invokeScript.mock.calls.at(-1)![0];
    const timer = worker.origin(invocation, "timer");
    const continuation = worker.origin(invocation, "continuation");
    worker.observers.onBackgroundReport?.(timer, result([{ path: "Bit", ref: tag, previousValue: false, value: true }]));
    expect(store.read(tag)?.value).toBe(false);
    session.inspect();
    session.invokeEvent("root", "button", "Up");
    worker.finish(result());
    worker.observers.onBegin?.(continuation);
    worker.observers.onBackgroundReport?.(continuation, result([{ path: "Bit", ref: tag, previousValue: false, value: true }]));
    expect(store.log.at(-1)).toMatchObject({ source: "script", scriptName: "Down", newValue: true });
    await vi.waitFor(() => expect(worker.setPaused).toHaveBeenLastCalledWith(true));
    expect(worker.invocations()).toEqual(["Loaded", "Down"]);
    await vi.waitFor(() => expect(session.getSnapshot().mode).toBe("inspect"));
    await enter(session);
    worker.observers.onBegin?.(timer);
    worker.observers.onBackgroundReport?.(timer, result([{ path: "Bit", ref: tag, previousValue: true, value: false }]));
    expect(store.log.at(-1)).toMatchObject({ source: "timer", scriptName: "Down", newValue: false });
    expect(worker.invocations()).toEqual(["Loaded", "Down"]);
    expect(workers).toHaveLength(1);
    session.disconnect();
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it("keeps timers in Run until the pause acknowledgment and admits only continuations afterward", async () => {
    const { session, store, workers } = fixture({ desktopProduced: true });
    await enter(session);
    const worker = workers[0]!;
    await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded"]));
    const loaded = worker.invokeScript.mock.calls[0]![0];
    let acknowledge: (() => void) | undefined;
    worker.setPaused.mockImplementationOnce(() => new Promise<void>((resolve) => { acknowledge = resolve; }));
    session.inspect();
    await vi.waitFor(() => expect(acknowledge).toBeDefined());
    expect(session.getSnapshot()).toMatchObject({ mode: "run", pausing: true });
    session.invokeEvent("root", "button", "Down");
    expect(worker.invocations()).toEqual(["Loaded"]);
    const during = worker.origin(loaded, "timer");
    worker.observers.onBegin?.(during);
    worker.observers.onBackgroundReport?.(during, result([{ path: "Bit", ref: tag, previousValue: false, value: true }]));
    expect(store.log.at(-1)).toMatchObject({ source: "timer", newValue: true });

    acknowledge?.();
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ mode: "inspect", pausing: false }));
    const late = worker.origin(loaded, "timer");
    worker.observers.onBegin?.(late);
    worker.observers.onBackgroundReport?.(late, result([{ path: "Bit", ref: tag, previousValue: true, value: false }]));
    expect(store.read(tag)?.value).toBe(true);
    const continuation = worker.origin(loaded, "continuation");
    worker.observers.onBegin?.(continuation);
    worker.observers.onBackgroundReport?.(continuation, result([{ path: "Bit", ref: tag, previousValue: true, value: false }]));
    expect(store.log.at(-1)).toMatchObject({ source: "script", newValue: false });
    session.disconnect();
  });

  it("drops queued clicks after a hung invocation and keeps that handler disabled across restart", async () => {
    const { session, workers } = fixture({ desktopProduced: true });
    await enter(session);
    const worker = workers[0]!;
    worker.delay = "Down";
    session.invokeEvent("root", "button", "Down");
    session.invokeEvent("root", "button", "Up");
    await vi.waitFor(() => expect(worker.pending).toBeDefined());
    worker.stop();
    expect(session.getSnapshot().disabled.has(scriptHandlerKey(moduleId, "Down"))).toBe(true);
    expect(session.getSnapshot().problems.map(({ code }) => code)).toEqual([
      "script-worker-timeout", "script-invocations-dropped",
    ]);
    expect(session.getSnapshot().problems[0]).toMatchObject({ severity: "error", stopped: true, script: "Down",
      target: { sourcePath: path, itemId: "button", event: "Down" } });
    const stopped = session.getSnapshot().problems[0]!;
    expect(session.getSnapshot().stoppedProblemIds.has(stopped.id)).toBe(true);
    const restarted = workers[1]!;
    await vi.waitFor(() => expect(restarted.invocations()).toEqual(["Loaded"]));
    expect(session.getSnapshot().stoppedProblemIds.has(stopped.id)).toBe(true);
    session.invokeEvent("root", "button", "Down");
    session.invokeEvent("root", "button", "Up");
    await vi.waitFor(() => expect(restarted.invocations()).toEqual(["Loaded", "Up"]));
    await inspect(session);
    await enter(session);
    expect(session.getSnapshot().stoppedProblemIds.size).toBe(0);
    expect(session.getSnapshot().problems).toContain(stopped);
    session.invokeEvent("root", "button", "Down");
    await vi.waitFor(() => expect(restarted.invocations()).toEqual(["Loaded", "Up", "Down"]));
    session.disconnect();
  });

  it("leaves Run after three worker interruptions, even without a posted invocation", async () => {
    const { session, workers } = fixture({ desktopProduced: true });
    await enter(session);
    for (let index = 0; index < 3; index++) workers[index]!.stop();
    expect(workers).toHaveLength(3);
    expect(session.getSnapshot()).toMatchObject({ mode: "inspect", blocked: true });
    expect(session.getSnapshot().problems.at(-1)?.code).toBe("script-worker-restart-limit");
    await session.requestRun();
    expect(workers).toHaveLength(3);
    session.disconnect();
  });

  it("counts interruptions only within the last 30 seconds", async () => {
    let now = 0;
    const { session, workers } = fixture({ desktopProduced: true, now: () => now });
    await enter(session);

    for (const [index, time] of [0, 15_000, 30_000].entries()) {
      now = time;
      workers[index]!.stop();
      expect(session.getSnapshot()).toMatchObject({ mode: "run", blocked: false });
      expect(workers).toHaveLength(index + 2);
    }

    now = 44_999;
    workers[3]!.stop();
    expect(workers).toHaveLength(4);
    expect(session.getSnapshot()).toMatchObject({ mode: "inspect", blocked: true });
    expect(session.getSnapshot().problems.at(-1)?.code).toBe("script-worker-restart-limit");
    session.disconnect();
  });

  it("counts an invocation being prepared when the worker stops as dropped, without disabling the handler", async () => {
    const { session, workers } = fixture({ desktopProduced: true, holdFirstLoad: true });
    await enter(session);
    const first = workers[0]!;
    await vi.waitFor(() => expect(first.finishLoad).toBeDefined());
    expect(first.invocations()).toEqual([]);
    first.stop();
    expect(session.getSnapshot().disabled.size).toBe(0);
    expect(session.getSnapshot().problems.at(-1)?.code).toBe("script-invocations-dropped");
    await vi.waitFor(() => expect(workers[1]?.invocations()).toEqual(["Loaded"]));
    session.disconnect();
  });

  it("mirrors a tag edit made while the worker is preparing its first invocation", async () => {
    const { session, workers, store } = fixture({ desktopProduced: true, holdFirstLoad: true });
    await enter(session);
    const worker = workers[0]!;
    await vi.waitFor(() => expect(worker.finishLoad).toBeDefined());
    store.write(tag, true);
    worker.finishLoad?.();
    await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded"]));
    expect(worker.synchronize).toHaveBeenCalledWith(expect.objectContaining({
      values: [expect.objectContaining({ ref: tag, value: true })],
    }));
    expect(worker.synchronize.mock.invocationCallOrder[0]).toBeLessThan(worker.invokeScript.mock.invocationCallOrder[0]!);
    session.disconnect();
  });

  it("discards queued work and late effects from a failed mirror before loading a fresh snapshot", async () => {
    const { session, workers, store } = fixture({ desktopProduced: true });
    try {
      await enter(session);
      const old = workers[0]!;
      await vi.waitFor(() => expect(old.invocations()).toEqual(["Loaded"]));
      const mirror = new ScriptTagMirror(old.initialize.mock.calls[0]![0]);
      old.synchronize.mockImplementationOnce((update) => {
        mirror.synchronize({ ...update, values: [
          ...update.values ?? [], { ref: { scope: "", path: "Missing" }, value: true, timestamp: 100 },
        ] });
        return Promise.resolve();
      });
      store.write(tag, true);
      session.invokeEvent("root", "button", "Down");
      await vi.waitFor(() => expect(workers[1]?.invocations()).toEqual(["Loaded"]));
      expect(old.terminate).toHaveBeenCalledOnce();
      expect(old.invocations()).toEqual(["Loaded"]);
      expect(() => mirror.startTime).toThrow("full resynchronization");
      const timer = old.origin(old.invokeScript.mock.calls[0]![0], "timer");
      old.observers.onBegin?.(timer);
      old.observers.onBackgroundReport?.(timer, result([{ path: "Bit", ref: tag, previousValue: true, value: false }]));
      expect(store.read(tag)?.value).toBe(true);
      const current = workers[1]!;
      expect(current.initialize.mock.invocationCallOrder[0]).toBeLessThan(current.invokeScript.mock.invocationCallOrder[0]!);
      expect(new ScriptTagMirror(current.initialize.mock.calls[0]![0]).store.read(tag)?.value).toBe(true);
    } finally {
      session.disconnect();
    }
  });

  it("uses fresh scene contexts after reset and does not apply old or cross-scope reports", async () => {
    const { session, workers, store } = fixture({ desktopProduced: true });
    await enter(session);
    const old = workers[0]!;
    old.delay = "Down";
    session.invokeEvent("root", "button", "Down");
    await vi.waitFor(() => expect(old.pending).toBeDefined());
    session.resetFromStore();
    old.finish(result([{ path: "Bit", ref: tag, previousValue: false, value: true }]));
    const next = workers[1]!;
    await vi.waitFor(() => expect(next.invocations()).toEqual(["Loaded"]));
    expect(store.read(tag)?.value).toBe(false);
    next.delay = "Down";
    session.invokeEvent("root", "button", "Down");
    await vi.waitFor(() => expect(next.pending).toBeDefined());
    next.finish(result([{ path: "Bit", ref: { ...tag, scope: "different device" }, previousValue: false, value: true }]));
    await vi.waitFor(() => expect(session.getSnapshot().problems.at(-1)?.code).toBe("script-mirror-diverged"));
    expect(store.read(tag)?.value).toBe(false);
    session.disconnect();
  });

  it("does not mirror a replayed script write back to the worker", async () => {
    const { session, workers, store } = fixture({ desktopProduced: true,
      scriptCatalog: triggerCatalog([["Tagged", { kind: "tag", tags: ["Bit"] }]]),
    });
    try {
      await enter(session);
      const worker = workers[0]!;
      await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded"]));
      const timer = worker.origin(worker.invokeScript.mock.calls[0]![0], "timer");
      worker.observers.onBegin?.(timer);
      worker.observers.onBackgroundReport?.(timer, result([{ path: tag.path, ref: tag, previousValue: false, value: true }]));

      await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded", "Tagged"]));
      expect(store.read(tag)?.value).toBe(true);
      expect(worker.synchronize).not.toHaveBeenCalled();
    } finally {
      session.disconnect();
    }
  });
  it("mirrors a replayed write again when its report crossed a tag mirror request", async () => {
    const { session, workers, store } = fixture({ desktopProduced: true, tagTables: triggerTables });
    try {
      await enter(session);
      const worker = workers[0]!;
      await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded"]));
      let releaseSync: (() => void) | undefined;
      worker.synchronize.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseSync = resolve; }));
      expect(store.applyScenario("", { Bit: true, OtherBit: true }).ok).toBe(true);
      await vi.waitFor(() => expect(releaseSync).toBeDefined());

      const timer = worker.origin(worker.invokeScript.mock.calls[0]![0], "timer");
      worker.observers.onBegin?.(timer);
      worker.observers.onBackgroundReport?.(timer, result([
        { path: tag.path, ref: tag, previousValue: true, value: false },
        { path: otherTag.path, ref: otherTag, previousValue: false, value: false },
      ]));
      expect(store.read(tag)?.value).toBe(false);
      expect(store.read(otherTag)?.value).toBe(true);
      expect(worker.synchronize).toHaveBeenCalledTimes(1);
      releaseSync?.();

      await vi.waitFor(() => expect(worker.synchronize).toHaveBeenCalledTimes(2));
      expect(worker.synchronize.mock.calls[0]?.[0].values).toEqual([
        expect.objectContaining({ ref: tag, value: true }),
        expect.objectContaining({ ref: otherTag, value: true }),
      ]);
      const repaired = worker.synchronize.mock.calls[1]?.[0].values;
      expect(repaired).toHaveLength(2);
      expect(repaired).toEqual(expect.arrayContaining([
        expect.objectContaining({ ref: tag, value: false }),
        expect.objectContaining({ ref: otherTag, value: true }),
      ]));
    } finally {
      session.disconnect();
    }
  });
  it("keeps a simulator edit racing a chain of queued script writes", async () => {
    const { session, workers, store } = fixture({ desktopProduced: true, tagTables: triggerTables });
    try {
      await enter(session);
      const worker = workers[0]!;
      const mirror = new ScriptTagMirror(worker.initialize.mock.calls[0]![0]);
      const context = createScriptRuntime({ store: mirror.store, timestampOf: mirror.timestampOf }).createContext("screen");
      worker.delay = "Down";
      session.invokeEvent("root", "button", "Down");
      await vi.waitFor(() => expect(worker.pending).toBeDefined());

      const { Tags } = context.globals;
      const report = context.run({ scope: "", startTime: mirror.startTime }, () => {
        expect(Tags(tag.path).Write(true)).toBe(0);
        expect(Tags(tag.path).Read()).toBe(false);
        expect(store.write(tag, true).ok).toBe(true);
        expect(Tags(otherTag.path).Write(true)).toBe(0);
        expect(Tags(tag.path).Write(false)).toBe(0);
      });
      if (!report.ok) throw report.error;
      expect(report.effects.writes).toEqual([
        { path: tag.path, ref: tag, previousValue: false, value: true },
        { path: otherTag.path, ref: otherTag, previousValue: false, value: true },
        { path: tag.path, ref: tag, previousValue: true, value: false },
      ]);
      worker.finish(report);

      await vi.waitFor(() => expect(worker.synchronize).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        values: [expect.objectContaining({ ref: tag, value: true })],
      })));
      expect(store.read(tag)?.value).toBe(true);
      expect(store.read(otherTag)?.value).toBe(true);
      expect(store.log.map(({ ref, source }) => ({ ref, source }))).toEqual([
        { ref: tag, source: "you" }, { ref: otherTag, source: "script" },
      ]);
      expect(workers).toHaveLength(1);
      expect(session.getSnapshot().disabled.size).toBe(0);
      expect(session.getSnapshot().problems).toEqual([]);
    } finally {
      session.disconnect();
    }
  });
  it("stops a handler whose write is based on a value the simulator never had", async () => {
    const { session, workers, store } = fixture({ desktopProduced: true });
    try {
      await enter(session);
      const worker = workers[0]!;
      worker.delay = "Down";
      session.invokeEvent("root", "button", "Down");
      await vi.waitFor(() => expect(worker.pending).toBeDefined());
      worker.finish(result([{ path: tag.path, ref: tag, previousValue: true, value: false }]));

      await vi.waitFor(() => expect(workers[1]?.initialize).toHaveBeenCalled());
      expect(store.read(tag)?.value).toBe(false);
      expect(store.log).toEqual([]);
      expect(session.getSnapshot().disabled.size).toBe(1);
      expect(session.getSnapshot().problems.at(-1)?.code).toBe("script-mirror-diverged");
    } finally {
      session.disconnect();
    }
  });
  it("rejects a stale previous value with the wrong scalar type", async () => {
    const { session, workers, store } = fixture({ desktopProduced: true });
    try {
      await enter(session);
      const worker = workers[0]!;
      worker.delay = "Down";
      session.invokeEvent("root", "button", "Down");
      await vi.waitFor(() => expect(worker.pending).toBeDefined());
      store.write(tag, true);
      worker.finish(result([{ path: tag.path, ref: tag, previousValue: "false", value: false }]));

      await vi.waitFor(() => expect(session.getSnapshot().problems.at(-1)?.code).toBe("script-mirror-diverged"));
      expect(workers[1]?.initialize).toHaveBeenCalled();
      expect(store.read(tag)?.value).toBe(true);
      expect(session.getSnapshot().disabled.size).toBe(1);
    } finally {
      session.disconnect();
    }
  });
  it("still accepts a stale previous value that exactly matches the parsed start", async () => {
    const day = { scope: "", path: "Day" };
    const { session, workers, store } = fixture({ desktopProduced: true,
      tagTables: [{ name: "Demo", path: "Demo.hmi.yml", tags: [{ name: day.path, dataType: "Date", members: [] }] }],
    });
    try {
      await enter(session);
      const worker = workers[0]!;
      worker.delay = "Down";
      session.invokeEvent("root", "button", "Down");
      await vi.waitFor(() => expect(worker.pending).toBeDefined());
      expect(store.read(day)?.value).toBe(0);
      expect(store.write(day, "2026-12-10").ok).toBe(true);
      worker.finish(result([{ path: day.path, ref: day, previousValue: 0, value: "2026-12-11" }]));

      await vi.waitFor(() => expect(worker.synchronize).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        values: [expect.objectContaining({ ref: day, value: "2026-12-10" })],
      })));
      expect(store.read(day)?.value).toBe("2026-12-10");
      expect(workers).toHaveLength(1);
      expect(session.getSnapshot().disabled.size).toBe(0);
      expect(session.getSnapshot().problems).toEqual([]);
    } finally {
      session.disconnect();
    }
  });
  it("rejects a contradictory chain even when the first write was stale", async () => {
    const { session, workers, store } = fixture({ desktopProduced: true, tagTables: triggerTables });
    try {
      await enter(session);
      const worker = workers[0]!;
      worker.delay = "Down";
      session.invokeEvent("root", "button", "Down");
      await vi.waitFor(() => expect(worker.pending).toBeDefined());
      store.write(tag, true);
      worker.finish(result([
        { path: tag.path, ref: tag, previousValue: false, value: true },
        { path: otherTag.path, ref: otherTag, previousValue: false, value: true },
        { path: tag.path, ref: tag, previousValue: false, value: true },
      ]));

      await vi.waitFor(() => expect(workers[1]?.initialize).toHaveBeenCalled());
      expect(store.read(tag)?.value).toBe(true);
      expect(store.read(otherTag)?.value).toBe(false);
      expect(session.getSnapshot().problems.at(-1)?.code).toBe("script-mirror-diverged");
    } finally {
      session.disconnect();
    }
  });

  it("validates all writes before replay, while preserving ordered writes from a legitimate script error", async () => {
    const { session, workers, store } = fixture({ desktopProduced: true });
    await enter(session);
    const first = workers[0]!;
    first.delay = "Down";
    session.invokeEvent("root", "button", "Down");
    await vi.waitFor(() => expect(first.pending).toBeDefined());
    const writes = [
      { path: "Bit", ref: tag, previousValue: false, value: true },
      { path: "Bit", ref: tag, previousValue: true, value: false },
    ];
    first.finish(result([writes[0]!, { ...writes[1]!, previousValue: false }]));
    await vi.waitFor(() => expect(session.getSnapshot().problems.at(-1)?.code).toBe("script-mirror-diverged"));
    expect(store.log).toEqual([]);

    const restarted = workers[1]!;
    await vi.waitFor(() => expect(restarted.invocations()).toEqual(["Loaded"]));
    restarted.delay = "Up";
    session.invokeEvent("root", "button", "Up");
    await vi.waitFor(() => expect(restarted.pending).toBeDefined());
    const report = result(writes);
    restarted.finish({ ok: false, message: "A synthetic script error.", effects: report.effects });
    await vi.waitFor(() => expect(session.getSnapshot().problems.at(-1)?.code).toBe("script-error"));
    expect(store.log.map(({ newValue }) => newValue)).toEqual([true, false]);
    expect(store.read(tag)?.value).toBe(false);
    session.disconnect();
  });
});

describe("bundle script diagnostics", () => {
  it("preserves traces from a failed slice and groups repeated problems at the exact source item", async () => {
    let time = 170;
    const { session, workers } = fixture({ desktopProduced: true, now: () => time });
    await enter(session);
    const worker = workers[0]!;
    const warning = { code: "unresolved-tag", message: "A synthetic tag could not be resolved." };
    const information = { code: "not-simulated", message: "A synthetic call is not simulated." };
    worker.delay = "Down";
    session.invokeEvent("root", "button", "Down", ["This argument does not belong in diagnostics."]);
    await vi.waitFor(() => expect(worker.pending).toBeDefined());
    worker.finish({ ok: false, message: "A synthetic invocation failed.", effects: {
      reads: [], writes: [], problems: [warning, warning, information],
      traces: [{ message: "Before failure", severity: 3, time: 160 }],
    } });
    await vi.waitFor(() => expect(session.getSnapshot().problems).toHaveLength(3));
    const [first, second, third] = session.getSnapshot().problems;
    const target = { sourcePath: path, itemId: "button", itemPath: ["button"], event: "Down", instanceKey: "root" };
    expect(first).toMatchObject({ ...warning, severity: "warning", count: 2, time: 170, script: "Down", target,
      stopped: false });
    expect(second).toMatchObject({ ...information, severity: "info", count: 1, stopped: false });
    expect(third).toMatchObject({ severity: "error", count: 1, stopped: true, script: "Down", target });
    expect(session.getSnapshot().stoppedProblemIds.has(third!.id)).toBe(true);
    expect(session.getSnapshot().trace).toMatchObject([
      { message: "Before failure", severity: 3, time: 160, script: "Down", target },
    ]);
    expect(JSON.stringify(session.getSnapshot())).not.toContain("This argument does not belong in diagnostics.");

    time = 190;
    session.invokeEvent("root", "button", "Down");
    await vi.waitFor(() => expect(worker.pending).toBeDefined());
    worker.finish({ ok: true, value: undefined, effects: { writes: [], reads: [], traces: [], problems: [warning] } });
    await vi.waitFor(() => expect(session.getSnapshot().problems.at(-1)).toMatchObject({
      ...warning, id: first?.id, count: 3, time: 190, severity: "warning", target,
    }));
    expect(session.getSnapshot().stoppedProblemIds.size).toBe(0);
    expect(session.getSnapshot().problems).toContain(third);
    session.disconnect();
  });

  it("keeps late timer diagnostics linked to the exact target when two items share the same handler", async () => {
    const screen = catalog.screens.get(path)!;
    const handler = screen.events.find(({ event }) => event === "Down")!;
    const other = { ...handler, itemId: "other-item", itemPath: ["Other item"] };
    const { session, workers } = fixture({ desktopProduced: true, scriptCatalog: { ...catalog,
      screens: new Map([[path, { ...screen, events: [...screen.events, other] }]]),
    } });
    await enter(session);
    const worker = workers[0]!;
    session.invokeEvent("root", "button", "Down");
    session.invokeEvent("root", "other-item", "Down");
    await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded", "Down", "Down"]));
    const first = worker.invokeScript.mock.calls[1]![0];
    const second = worker.invokeScript.mock.calls[2]![0];
    expect(first.targetId).not.toBe(second.targetId);
    const effects = { reads: [], writes: [], problems: [], traces: [{ message: "Synthetic timer", severity: 1, time: 100 }] };
    for (const invocation of [first, second]) {
      const owner = worker.origin(invocation, "timer");
      worker.observers.onBegin?.(owner);
      worker.observers.onBackgroundReport?.(owner, { ok: false, message: "Synthetic error", effects });
    }
    expect(session.getSnapshot().problems).toMatchObject([
      { severity: "error", stopped: true, count: 1, script: "Down", target: { itemId: "button" } },
      { severity: "error", stopped: true, count: 1, script: "Down", target: { itemId: "other-item" } },
    ]);
    const stopped = session.getSnapshot().problems.map(({ id }) => id);
    expect([...session.getSnapshot().stoppedProblemIds]).toEqual(stopped);
    const continuation = worker.origin(second, "continuation");
    worker.observers.onBegin?.(continuation);
    worker.observers.onBackgroundReport?.(continuation, result());
    expect([...session.getSnapshot().stoppedProblemIds]).toEqual(stopped);

    session.invokeEvent("root", "other-item", "Down");
    await vi.waitFor(() => expect([...session.getSnapshot().stoppedProblemIds]).toEqual(stopped.slice(0, 1)));
    expect(session.getSnapshot().problems.map(({ id }) => id)).toEqual(stopped);
    expect(session.getSnapshot().trace.map(({ target }) => target?.itemId)).toEqual(["button", "other-item"]);
    session.disconnect();
  });

  it("retains only the 2,000 most recent trace records across slices", async () => {
    const { session, workers } = fixture({ desktopProduced: true });
    await enter(session);
    const worker = workers[0]!;
    worker.delay = "Down";
    for (const [first, count] of [[0, 1_999], [1_999, 3]] as const) {
      session.invokeEvent("root", "button", "Down");
      await vi.waitFor(() => expect(worker.pending).toBeDefined());
      const traces = Array.from(new Array<undefined>(count).keys(), (i) => ({ message: `Trace ${first + i}`,
        severity: 0, time: first + i }));
      worker.finish({ ok: true, value: undefined, effects: { traces, reads: [], writes: [], problems: [] } });
      await vi.waitFor(() => expect(session.getSnapshot().trace.at(-1)?.time).toBe(first + count - 1));
    }
    const trace = session.getSnapshot().trace;
    expect(trace).toHaveLength(2_000);
    expect(trace[0]).toMatchObject({ message: "Trace 2", time: 2, severity: 0 });
    expect(new Set(trace.map(({ id }) => id)).size).toBe(2_000);
    session.disconnect();
  });
});

describe("item effects in a script session", () => {
  const changed: ScriptItemWrite = { nodeId: "scene-item", property: "Text", value: "Updated" };

  function items(sourceItemId: string, text: string, writable: readonly string[] = ["Text", "Visible"]): ScriptItemsSnapshot {
    return { screenName: "Synthetic screen", itemId: sourceItemId === "root" ? "scene-root" : "scene-item", items: [
      { nodeId: "scene-root", name: "Synthetic root", writable: [], values: {} },
      { nodeId: "scene-item", name: "Synthetic item", writable, values: { Text: text, Visible: true } },
    ] };
  }

  function withItemWrites(itemWrites: ScriptItemWrite[], writes: ScriptInvocationReport["effects"]["writes"] = []): ScriptInvocationReport {
    return { ok: true, value: undefined, effects: { writes, itemWrites, reads: [], traces: [], problems: [] } };
  }

  it("captures on dequeue and validates a complete item-write batch before applying any effects", async () => {
    const { session, workers, store } = fixture({ desktopProduced: true });
    let text = "First";
    const applyItemWrites = vi.fn<(writes: readonly ScriptItemWrite[]) => void>();
    session.setInstances([{ ...instance, snapshotItems: (sourceItemId) => items(sourceItemId, text), applyItemWrites }]);
    await enter(session);
    const worker = workers[0]!;
    worker.delay = "Down";
    session.invokeEvent("root", "button", "Down", [21]);
    await vi.waitFor(() => expect(worker.pending).toBeDefined());
    expect(worker.invokeScript.mock.calls.at(-1)?.[0]).toMatchObject({ args: [21], items: {
      itemId: "scene-item", items: [{ nodeId: "scene-root" }, { nodeId: "scene-item", values: { Text: "First" } }],
    } });
    session.invokeEvent("root", "button", "Up", [34]);
    text = "Second";
    worker.delay = "Up";
    worker.finish(result());
    await vi.waitFor(() => expect(worker.pending?.origin.exportName).toBe("Up"));
    expect(worker.invokeScript.mock.calls.at(-1)?.[0]).toMatchObject({ args: [34], items: {
      itemId: "scene-item", items: [{ nodeId: "scene-root" }, { nodeId: "scene-item", values: { Text: "Second" } }],
    } });
    worker.finish(withItemWrites([changed, { ...changed, nodeId: "other-scope" }], [
      { path: "Bit", ref: tag, previousValue: false, value: true },
    ]));
    await vi.waitFor(() => expect(session.getSnapshot().problems.at(-1)).toMatchObject({ code: "script-item-write-rejected",
      stopped: true, target: { itemId: "button", event: "Up" } }));
    const stopped = session.getSnapshot().problems.at(-1)!;
    expect(applyItemWrites).not.toHaveBeenCalled();
    expect(store.log).toHaveLength(0);

    await vi.waitFor(() => expect(workers[1]?.invocations()).toEqual(["Loaded"]));
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(session.getSnapshot().stoppedProblemIds.has(stopped.id)).toBe(true);
    expect(session.getSnapshot().disabled.has(scriptHandlerKey(moduleId, "Up"))).toBe(false);
    const restarted = workers[1]!;
    restarted.delay = "Up";
    session.invokeEvent("root", "button", "Up");
    await vi.waitFor(() => expect(restarted.pending?.origin.exportName).toBe("Up"));
    const visible = { nodeId: "scene-item", property: "Visible", value: false };
    restarted.finish(withItemWrites([changed, visible], [
      { path: "Bit", ref: tag, previousValue: false, value: true },
    ]));
    await vi.waitFor(() => expect(applyItemWrites).toHaveBeenCalledExactlyOnceWith([changed, visible]));
    expect(store.read(tag)?.value).toBe(true);
    expect(session.getSnapshot().stoppedProblemIds.size).toBe(0);
    expect(session.getSnapshot().problems.some(({ id }) => id === stopped.id)).toBe(true);
    session.disconnect();
  });

  it("gives Unloaded the retained committed items and applies its tag writes without changing either scene", async () => {
    const { session, workers, store } = fixture({ desktopProduced: true });
    let oldMounted = true;
    let text = "Initial value";
    const applyOld = vi.fn<(writes: readonly ScriptItemWrite[]) => void>();
    const applyNew = vi.fn<(writes: readonly ScriptItemWrite[]) => void>();
    const first = { ...instance, snapshotItems: (sourceItemId: string) => oldMounted ? items(sourceItemId, text) : undefined,
      applyItemWrites: applyOld };
    session.setInstances([first]);
    await enter(session);
    const worker = workers[0]!;
    await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded"]));

    text = "Last committed value";
    session.setInstances([first]);
    oldMounted = false;
    worker.delay = "Unloaded";
    session.setInstances([{ ...instance, key: "replacement", snapshotItems: (id) => items(id, "New scene"),
      applyItemWrites: applyNew }]);
    await vi.waitFor(() => expect(worker.pending?.origin.exportName).toBe("Unloaded"));
    expect(worker.invokeScript.mock.calls.at(-1)?.[0].items).toMatchObject({ itemId: "scene-root",
      items: [{ nodeId: "scene-root" }, { nodeId: "scene-item", values: { Text: "Last committed value" } }] });
    worker.finish(withItemWrites([changed], [{ path: "Bit", ref: tag, previousValue: false, value: true }]));
    await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded", "Unloaded", "Loaded"]));
    expect(store.log.at(-1)).toMatchObject({ scriptName: "Unloaded", newValue: true });
    expect(applyOld).not.toHaveBeenCalled();
    expect(applyNew).not.toHaveBeenCalled();
    session.disconnect();
  });

  it("keeps background writes bound to the exact original writable shape across retries", async () => {
    const { session, workers } = fixture({ desktopProduced: true });
    let writable = ["Text"];
    const applyItemWrites = vi.fn<(writes: readonly ScriptItemWrite[]) => void>();
    session.setInstances([{ ...instance, snapshotItems: (id) => items(id, "Synthetic value", writable), applyItemWrites }]);
    await enter(session);
    const worker = workers[0]!;
    session.invokeEvent("root", "button", "Down");
    await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded", "Down"]));
    const first = worker.invokeScript.mock.calls[1]![0];
    writable = ["Visible"];
    session.invokeEvent("root", "button", "Down");
    await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded", "Down", "Down"]));
    const second = worker.invokeScript.mock.calls[2]![0];
    expect(first.targetId).not.toBe(second.targetId);

    const earlierTimer = worker.origin(first, "timer");
    worker.observers.onBegin?.(earlierTimer);
    worker.observers.onBackgroundReport?.(earlierTimer, withItemWrites([changed]));
    expect(applyItemWrites).toHaveBeenCalledExactlyOnceWith([changed]);

    const laterTimer = worker.origin(second, "timer");
    worker.observers.onBegin?.(laterTimer);
    worker.observers.onBackgroundReport?.(laterTimer, withItemWrites([changed]));
    expect(applyItemWrites).toHaveBeenCalledOnce();
    expect(session.getSnapshot().problems.at(-1)?.code).toBe("script-item-write-rejected");
    session.disconnect();
  });

  it("delivers an ordered UI batch for the exact mounted origin and records every host problem", async () => {
    const applyUiEffects = vi.fn<(origin: ScriptUiOrigin, effects: readonly ScriptUiEffect[]) => readonly ScriptUiProblem[]>(
      () => [{ code: "screen-not-in-bundle", message: "The requested screen is unavailable." },
        { code: "script-focus-target-missing", message: "The requested item is unavailable." }],
    );
    const { session, store, workers } = fixture({ desktopProduced: true, applyUiEffects });
    const ui: ScriptUiEffect[] = [
      { kind: "changeScreen", screen: "MissingScreen", window: "" },
      { kind: "focus", path: "MissingButton" },
    ];
    try {
      await enter(session);
      const worker = workers[0]!;
      worker.delay = "Down";
      session.invokeEvent(instance.key, "button", "Down");
      await vi.waitFor(() => expect(worker.pending?.origin.exportName).toBe("Down"));
      worker.finish({ ok: true, value: undefined, effects: {
        ...result([{ path: "Bit", ref: tag, previousValue: false, value: true }]).effects, ui,
      } });
      await vi.waitFor(() => expect(applyUiEffects).toHaveBeenCalledExactlyOnceWith(
        { sourcePath: instance.sourcePath, instanceKey: instance.key }, ui,
      ));
      expect(store.read(tag)?.value).toBe(true);
      expect(session.getSnapshot().problems.map(({ code }) => code)).toEqual([
        "screen-not-in-bundle", "script-focus-target-missing",
      ]);
    } finally {
      session.disconnect();
    }
  });

  it("uses the current UI handler after the view replaces its constructor handler", async () => {
    const original = vi.fn<(origin: ScriptUiOrigin, effects: readonly ScriptUiEffect[]) => void>();
    const replacement = vi.fn<(origin: ScriptUiOrigin, effects: readonly ScriptUiEffect[]) => void>();
    const ui: ScriptUiEffect[] = [{ kind: "language", lcid: 1033 }];
    const { session } = fixture({ desktopProduced: true, applyUiEffects: original,
      report: ({ exportName }) => exportName === "Down"
        ? { ok: true, value: undefined, effects: { ...result().effects, ui } } : result() });
    try {
      await enter(session);
      session.setUiEffectHandler(replacement);
      session.invokeEvent(instance.key, "button", "Down");
      await vi.waitFor(() => expect(replacement).toHaveBeenCalledExactlyOnceWith(
        { sourcePath: instance.sourcePath, instanceKey: instance.key }, ui,
      ));
      expect(original).not.toHaveBeenCalled();
    } finally {
      session.disconnect();
    }
  });

  it("rejects a malformed UI batch before replaying its tags, item writes, or trace", async () => {
    const applyUiEffects = vi.fn<(origin: ScriptUiOrigin, effects: readonly ScriptUiEffect[]) => void>();
    const applyItemWrites = vi.fn<(writes: readonly ScriptItemWrite[]) => void>();
    const { session, store, workers } = fixture({ desktopProduced: true, applyUiEffects });
    session.setInstances([{ ...instance, snapshotItems: (sourceItemId) => items(sourceItemId, "Original"), applyItemWrites }]);
    try {
      await enter(session);
      const worker = workers[0]!;
      worker.delay = "Down";
      session.invokeEvent(instance.key, "button", "Down");
      await vi.waitFor(() => expect(worker.pending?.origin.exportName).toBe("Down"));
      worker.finish({ ok: true, value: undefined, effects: {
        ...result([{ path: "Bit", ref: tag, previousValue: false, value: true }]).effects,
        itemWrites: [changed], traces: [{ message: "Rejected batch", severity: 3, time: 160 }],
        ui: [
          { kind: "language", lcid: 1033 },
          { kind: "openPopup", name: "Synthetic", screen: "Detail", toggleOpen: false, caption: "",
            left: 2 ** 40, top: 0, hideCloseButton: false },
        ],
      } });
      await vi.waitFor(() => expect(workers[1]?.invocations()).toEqual(["Loaded"]));
      expect(worker.terminate).toHaveBeenCalledOnce();
      expect(store.read(tag)?.value).toBe(false);
      expect(applyItemWrites).not.toHaveBeenCalled();
      expect(applyUiEffects).not.toHaveBeenCalled();
      expect(session.getSnapshot().trace).toEqual([]);
      expect(session.getSnapshot().problems.at(-1)?.code).toBe("script-ui-effect-rejected");
    } finally {
      session.disconnect();
    }
  });

  it("does not route a completed UI effect from a retired mount even when its key is reused", async () => {
    const applyUiEffects = vi.fn<(origin: ScriptUiOrigin, effects: readonly ScriptUiEffect[]) => void>();
    const { session, store, workers } = fixture({ desktopProduced: true, applyUiEffects });
    try {
      await enter(session);
      const worker = workers[0]!;
      worker.delay = "Down";
      session.invokeEvent(instance.key, "button", "Down");
      await vi.waitFor(() => expect(worker.pending?.origin.exportName).toBe("Down"));
      session.setInstances([]);
      session.setInstances([instance]);
      worker.delay = undefined;
      worker.finish({ ok: true, value: undefined, effects: {
        ...result([{ path: "Bit", ref: tag, previousValue: false, value: true }]).effects,
        ui: [{ kind: "changeScreen", screen: "RetiredDestination", window: "" }],
      } });
      await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded", "Down", "Unloaded", "Loaded"]));
      expect(store.read(tag)?.value).toBe(true);
      expect(applyUiEffects).not.toHaveBeenCalled();
    } finally {
      session.disconnect();
    }
  });
});

describe("faceplate placements in a script session", () => {
  it("requires the receiver's exact declaration and type-safe ordered values", () => {
    const declaration = { name: "Pulse", params: [
      { name: "Code", type: "Int", isArray: false }, { name: "Inputs", type: "UInt", isArray: true },
    ] };
    const event = { name: "Pulse", params: { Inputs: [1, 2], Code: 17 } };
    const handler = { itemId: "a", itemPath: ["a"], event: "Pulse", functionName: "Receive",
      source: "export function Receive(item, Code, Inputs) {}" };
    expect(interfaceArguments(declaration, event, handler)).toEqual([17, [1, 2]]);
    for (const source of ["export function Receive(item, Inputs, Code) {}", "export function Receive(item, ...args) {}",
      "export function Receive(item, Code) {}", "invalid"]) {
      expect(interfaceArguments(declaration, event, { ...handler, source })).toBeUndefined();
    }
    const invalid: RaisedInterfaceEvent["params"][] = [
      { Inputs: [1] }, { Inputs: [1], Code: 32768 }, { Inputs: [-1], Code: 1 },
      { Inputs: 1, Code: 1 }, { Inputs: [1], Code: 1, Extra: true }, { inputs: [1], Code: 1 },
    ];
    for (const params of invalid) {
      expect(interfaceArguments(declaration, { ...event, params }, handler)).toBeUndefined();
    }
  });

  it("rejects a raised event when the emitting definition has no interface metadata", async () => {
    const mounted = { ...faceplate("a"), interfaceTarget: { parentKey: "root", itemId: "button" } };
    const { session, store } = fixture({ scriptCatalog: faceplateCatalog(), report: ({ exportName }) => {
      if (exportName !== "Down") return result();
      return { ...result(), effects: { ...result().effects, raisedEvents: [{ name: "Pulse", params: {} }] } };
    } });
    store.registerInstance(mounted.tagScope, [], "");
    session.setInstances([instance, mounted]);
    try {
      await enter(session);
      session.invokeEvent("a", "control", "Down");
      await vi.waitFor(() => expect(session.getSnapshot().problems.at(-1)?.code).toBe("script-interface-event-rejected"));
    } finally { session.disconnect(); }
  });

  it("relays declared events through only the raising placement in declaration order", async () => {
    const scripts = faceplateCatalog();
    const params = [{ name: "Code", type: "Int", isArray: false }, { name: "Ready", type: "Bool", isArray: false }];
    const relay = "export function Relay(item, Code, Ready) { Faceplate.RaiseEvent('Pulse', { Code, Ready }); }";
    const receive = "export function Receive(item, Code, Ready) {}";
    const inner = scripts.faceplates.get(faceplateType)!;
    const outer = scripts.faceplates.get(faceplateVersion)!;
    const outerModule = { ...outer.module!, source: relay, functions: new Map([["Relay", relay]]) };
    const receiver = { ...scripts.modules.get(moduleId)!, source: receive, functions: new Map([["Receive", receive]]) };
    const scriptCatalog: ScriptCatalog = {
      ...scripts, modules: new Map([...scripts.modules, [faceplateVersion, outerModule], [moduleId, receiver]]),
      screens: new Map([[path, { events: ["a", "b"].map((itemId) => ({
        itemId, itemPath: [itemId], event: "Pulse", moduleId, functionName: "Receive", source: receive,
      })), dynamizations: [] }]]),
      faceplates: new Map<string, FaceplateScripts>([
        [faceplateType, { ...inner, interfaceEvents: [{ name: "Pulse", params }] }],
        [faceplateVersion, { ...outer, module: outerModule, interfaceEvents: [{ name: "Pulse", params }], events: [{
          itemId: "nested", itemPath: ["nested"], event: "Pulse", moduleId: faceplateVersion,
          functionName: "Relay", source: relay,
        }] }],
      ]),
    };
    const instances = ["a", "b"].flatMap((key) => [
      { ...faceplate(key, faceplateVersion), interfaceTarget: { parentKey: "root", itemId: key } },
      { ...faceplate(key + "/inner"), interfaceTarget: { parentKey: key, itemId: "nested" } },
    ]);
    let code: number | string = 17;
    const { session, store, workers } = fixture({ scriptCatalog, report: ({ exportName }) => {
      if (exportName !== "Down" && exportName !== "Relay") return result();
      return { ...result(), effects: { ...result().effects, raisedEvents: [{ name: "Pulse", params: { Ready: true, Code: code } }] } };
    } });
    for (const mount of instances) store.registerInstance(mount.tagScope, [{ name: "Local", dataType: "Int" }], "");
    session.setInstances([instance, ...instances]);
    try {
      session.invokeEvent("b/inner", "control", "Down");
      expect(workers).toHaveLength(0);
      await enter(session);
      session.invokeEvent("b/inner", "control", "Down");
      const invocations = () => workers[0]!.invokeScript.mock.calls.map(([call]) => call);
      await vi.waitFor(() => expect(invocations().filter((call) => call.exportName === "Receive")).toHaveLength(1));
      expect(invocations().filter((call) => call.exportName === "Relay")).toMatchObject([
        { scope: "scope:b", args: [17, true] },
      ]);
      expect(invocations().find((call) => call.exportName === "Receive")).toMatchObject({
        targetId: JSON.stringify(["b", "Pulse"]), args: [17, true],
      });
      code = "17";
      session.invokeEvent("a/inner", "control", "Down");
      await vi.waitFor(() => expect(session.getSnapshot().problems.at(-1)?.code).toBe("script-interface-event-rejected"));
      expect(invocations().filter((call) => call.exportName === "Relay")).toHaveLength(1);

      // Fill the queue while a valid event is in flight. Its relay must not add
      // more tasks until the pending work has drained.
      const worker = workers[0]!;
      worker.delay = "Down";
      session.invokeEvent("b/inner", "control", "Down");
      await vi.waitFor(() => expect(worker.pending?.origin.exportName).toBe("Down"));
      for (let i = 0; i < 1024; i++) session.invokeEvent("a/inner", "control", "Down");
      worker.finish({ ...result(), effects: { ...result().effects, raisedEvents: [
        { name: "Pulse", params: { Code: 17, Ready: true } },
      ] } });
      await vi.waitFor(() => expect(session.getSnapshot().problems.at(-1)?.code).toBe("script-interface-queue-full"));
      expect(invocations().filter((call) => call.exportName === "Relay")).toHaveLength(1);
    } finally { session.disconnect(); }
  });

  it("holds compiled event handlers until approval and schedules them on the selected instance", async () => {
    const pressed = 'export function Press() { Tags("Local").Write(5); }';
    const released = 'export function Release() { throw new Error("Synthetic release error"); }';
    const handler = { flags: 7, systemId: 4294967295, objectId: 73, elementId: 3 };
    const compiled: BundleFaceplate = {
      reference: { path: faceplateType, type: "SyntheticSwitch", version: "1.0" },
      definition: { type: "SyntheticSwitch", version: "1.0", compiledName: "SyntheticSwitch_V_1_0",
        scriptModules: [{ objectID: 73, name: "Module", scriptType: "JavaScript", globalSection: "",
          scripts: [
            { elementID: 3, functionName: "Press", scriptType: "JavaScript", code: pressed },
            { elementID: 2, functionName: "Release", scriptType: "JavaScript", code: released },
          ] }],
        screenItems: [{ elementId: 45, properties: { Name: "Switch" }, events: [
          { propertyId: "_NAMED_PROPERTY_", eventType: "Script", eventId: "Down", eventName: null,
            eventHandler: handler, script: pressed },
          { propertyId: "_NAMED_PROPERTY_", eventType: "Script", eventId: "Up", eventName: null,
            eventHandler: { ...handler, elementId: 2 }, script: released },
        ] }],
      },
    };
    const manifest = readExampleJson("bundle.json") as Bundle;
    const scriptCatalog = await readScriptCatalog(manifest, [], new Map([[faceplateType, compiled]]), new Map());
    const { session, store, workers } = fixture({
      scriptCatalog,
      report(invocation) {
        const run = context.run({ scope: invocation.scope, startTime: 0 }, () => {
          if (invocation.exportName === "Press") context.globals.Tags("Local").Write(5);
          if (invocation.exportName === "Release") throw new Error("Synthetic release error");
        });
        return run.ok ? run : { ok: false, message: String(run.error), effects: run.effects };
      },
    });
    const context = createScriptRuntime({ store }).createContext("faceplate");
    const a = faceplate("outer-a/inner");
    const b = faceplate("outer-b/inner");
    for (const mount of [a, b]) {
      store.registerInstance(mount.tagScope, [{ name: "Local", dataType: "Int", startValue: "1" }], "");
    }
    session.setInstances([a, b]);
    try {
      session.invokeEvent(b.key, "45", "Down");
      await session.requestRun();
      expect(session.getSnapshot()).toMatchObject({ mode: "inspect", trust: "prompt" });
      session.invokeEvent(b.key, "45", "Down");
      expect(workers).toHaveLength(0);
      expect(store.read({ scope: b.tagScope, path: "Local" })?.value).toBe(1);

      session.answerTrust(true);
      await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ mode: "run", starting: false }));
      session.invokeEvent(b.key, "45", "Down");
      session.invokeEvent(b.key, "45", "Up");
      await vi.waitFor(() => expect(workers[0]?.invocations()).toEqual(["Press", "Release"]));
      await vi.waitFor(() => expect(session.getSnapshot().problems.at(-1)).toMatchObject({
        code: "script-error", target: { instanceKey: b.key, itemId: "45" },
      }));
      expect(store.read({ scope: a.tagScope, path: "Local" })?.value).toBe(1);
      expect(store.read({ scope: b.tagScope, path: "Local" })?.value).toBe(5);
    } finally {
      session.disconnect();
    }
  });

  it("routes faceplate focus for its owning placement and discards navigation", async () => {
    const focus: ScriptUiEffect = { kind: "focus", path: "Control" };
    const navigation: ScriptUiEffect = { kind: "changeScreen", screen: "Other", window: "" };
    const viewer = vi.fn<(origin: ScriptUiOrigin, effects: readonly ScriptUiEffect[]) => void>();
    const { session, store } = fixture({
      desktopProduced: true, scriptCatalog: faceplateCatalog(), applyUiEffects: viewer,
      report: ({ exportName }) => exportName === "Down"
        ? { ok: true, value: 0, effects: { ...result().effects, ui: [focus, navigation] } } : result(),
    });
    const a = faceplate("a");
    const b = faceplate("b");
    store.registerInstance(a.tagScope, [], "");
    store.registerInstance(b.tagScope, [], "");
    session.setInstances([a, b]);
    try {
      await enter(session);
      session.invokeEvent(b.key, "control", "Down");
      await vi.waitFor(() => expect(viewer).toHaveBeenCalledExactlyOnceWith(
        { sourcePath: b.sourcePath, instanceKey: b.key }, [focus],
      ));
    } finally {
      session.disconnect();
    }
  });

  it("shares only the exact definition context and binds every effect to the invoking placement", async () => {
    const { session, store, workers } = fixture({ desktopProduced: true, scriptCatalog: faceplateCatalog() });
    const applyA = vi.fn<(writes: readonly ScriptItemWrite[]) => void>();
    const applyB = vi.fn<(writes: readonly ScriptItemWrite[]) => void>();
    const a = { ...faceplate("a"), applyItemWrites: applyA };
    const b = { ...faceplate("b"), applyItemWrites: applyB };
    const versioned = faceplate("versioned", faceplateVersion);
    for (const mount of [a, b, versioned]) {
      store.registerInstance(mount.tagScope, [{ name: "Local", dataType: "Int", startValue: "1" }], "");
    }
    session.setInstances([a, b, versioned]);
    try {
      await enter(session);
      const worker = workers[0]!;
      await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded", "Loaded", "Loaded"]));
      const [first, second, third] = worker.invokeScript.mock.calls.map(([invocation]) => invocation);
      expect(first?.contextId).toBe(second?.contextId);
      expect(first?.placementId).toBeDefined();
      expect(first?.placementId).not.toBe(second?.placementId);
      expect(third?.contextId).not.toBe(first?.contextId);
      expect(second).toMatchObject({ kind: "faceplate", scope: b.tagScope,
        faceplateProperties: { Caption: "b" }, items: { itemId: "node:b:root" } });

      worker.delay = "Down";
      session.invokeEvent(b.key, "control", "Down", [21]);
      await vi.waitFor(() => expect(worker.pending?.origin.scope).toBe(b.tagScope));
      expect(worker.invokeScript.mock.calls.at(-1)?.[0]).toMatchObject({ contextId: first?.contextId,
        placementId: second?.placementId, args: [21], items: { itemId: "node:b:control" },
        faceplateProperties: { Caption: "b" } });
      const ref = { scope: b.tagScope, path: "Local" };
      const write = { nodeId: "node:b:control", property: "Text", value: "Updated" };
      worker.finish({ ok: true, value: undefined, effects: {
        ...result([{ path: ref.path, ref, previousValue: 1, value: 5 }]).effects, itemWrites: [write],
      } });
      await vi.waitFor(() => expect(applyB).toHaveBeenCalledExactlyOnceWith([write]));
      expect(applyA).not.toHaveBeenCalled();
      expect(store.read(ref)?.value).toBe(5);
      expect(store.read({ ...ref, scope: a.tagScope })?.value).toBe(1);
      expect(worker.load).toHaveBeenCalledTimes(2);
    } finally {
      session.disconnect();
    }
  });

  it("unloads a popup placement before retirement, cancels its owner, and leaves a sibling live", async () => {
    const { session, store, workers } = fixture({ desktopProduced: true, scriptCatalog: faceplateCatalog() });
    let caption = "Before";
    const applyA = vi.fn<(writes: readonly ScriptItemWrite[]) => void>();
    const applyB = vi.fn<(writes: readonly ScriptItemWrite[]) => void>();
    const a = { ...faceplate("a"), snapshotProperties: () => ({ Caption: caption }), applyItemWrites: applyA };
    const b = { ...faceplate("b"), applyItemWrites: applyB };
    store.registerInstance(a.tagScope, [{ name: "Alias", dataType: "Bool" }], "", { Alias: "Bit" }, undefined, "popup");
    store.registerInstance(b.tagScope, [], "");
    const onRetired = vi.fn(() => store.retireInstanceScopes([a.tagScope]));
    const popup = { ...instance, key: "popup", onRetired };
    session.setInstances([popup, a, b]);
    try {
      await enter(session);
      const worker = workers[0]!;
      await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded", "Loaded", "Loaded"]));
      const aLoaded = worker.invokeScript.mock.calls[1]![0];
      const bLoaded = worker.invokeScript.mock.calls[2]![0];
      caption = "Last committed";
      session.setInstances([popup, a, b]);
      caption = "Not mounted";
      worker.delay = "Unloaded";
      session.setInstances([b]);
      await vi.waitFor(() => expect(worker.pending?.origin.exportName).toBe("Unloaded"));
      worker.finish(result());
      await vi.waitFor(() => expect(worker.pending?.origin.placementId).toBe(aLoaded.placementId));
      expect(worker.invokeScript.mock.calls.at(-1)?.[0]).toMatchObject({ scope: a.tagScope,
        faceplateProperties: { Caption: "Last committed" }, items: { itemId: "node:a:root" } });
      expect(onRetired).not.toHaveBeenCalled();
      let releaseDrop: (() => void) | undefined;
      worker.dropInstance.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseDrop = resolve; }));
      worker.finish({ ok: true, value: undefined, effects: {
        ...result([{ path: "Alias", ref: tag, previousValue: false, value: true }]).effects,
        itemWrites: [{ nodeId: "node:a:control", property: "Text", value: "Retired" }],
      } });
      await vi.waitFor(() => expect(releaseDrop).toBeDefined());
      expect(worker.dropInstance).toHaveBeenCalledExactlyOnceWith(aLoaded.contextId, aLoaded.placementId);
      expect(worker.dropContext).not.toHaveBeenCalledWith(aLoaded.contextId);
      expect(onRetired).not.toHaveBeenCalled();
      expect(store.read(tag)?.value).toBe(true);
      expect(applyA).not.toHaveBeenCalled();
      releaseDrop?.();
      await vi.waitFor(() => expect(onRetired).toHaveBeenCalledOnce());
      await vi.waitFor(() => expect(worker.synchronize.mock.calls.some(([delta]) =>
        delta.removedScopes?.includes(a.tagScope) === true)).toBe(true));

      const retired = worker.origin(aLoaded, "timer");
      worker.observers.onBegin?.(retired);
      worker.observers.onBackgroundReport?.(retired,
        result([{ path: "Alias", ref: tag, previousValue: true, value: false }]));
      expect(store.read(tag)?.value).toBe(true);
      const surviving = worker.origin(bLoaded, "timer");
      worker.observers.onBegin?.(surviving);
      worker.observers.onBackgroundReport?.(surviving, { ok: true, value: undefined, effects: {
        ...result().effects, itemWrites: [{ nodeId: "node:b:control", property: "Text", value: "Surviving" }],
      } });
      expect(applyB).toHaveBeenCalledExactlyOnceWith([{ nodeId: "node:b:control", property: "Text", value: "Surviving" }]);
      expect(workers).toHaveLength(1);
    } finally {
      session.disconnect();
    }
  });
});

describe("simulated users in a script session", () => {
  const operator = { name: "Synthetic operator", roles: ["Operate"] };
  const signedOut = { name: "", roles: [] };
  const userName = { scope: "", path: "@UserName" };

  it("mirrors role-only changes during a pending sync without firing tag triggers", async () => {
    const { session, store, workers } = fixture({ desktopProduced: true,
      scriptCatalog: triggerCatalog([["UserChanged", { kind: "tag", tags: ["@UserName"] }]]),
    });
    session.setInstances([]);
    store.setSimulatedUser({ name: operator.name, roles: ["Inspect"] });
    session.setInstances([instance]);
    try {
      await enter(session);
      const worker = workers[0]!;
      await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded", "UserChanged"]));
      expect(worker.initialize.mock.calls[0]?.[0].user).toEqual({ name: operator.name, roles: ["Inspect"] });

      let releaseSync: (() => void) | undefined;
      worker.synchronize.mockImplementationOnce(() => new Promise<void>((resolve) => { releaseSync = resolve; }));
      store.setSimulatedUser(operator);
      await vi.waitFor(() => expect(releaseSync).toBeDefined());
      const restored = { name: operator.name, roles: ["Review"] };
      store.setSimulatedUser(restored);
      releaseSync?.();
      await vi.waitFor(() => expect(worker.synchronize).toHaveBeenLastCalledWith(expect.objectContaining({
        user: restored, values: [],
      })));
      expect(worker.synchronize.mock.calls.map(([delta]) => delta.user)).toEqual([operator, restored]);
      expect(worker.invocations()).toEqual(["Loaded", "UserChanged"]);
      expect(store.log).toHaveLength(1);

      store.setSimulatedUser(undefined);
      await vi.waitFor(() => expect(worker.synchronize).toHaveBeenLastCalledWith(expect.objectContaining({ user: null })));
      await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded", "UserChanged", "UserChanged"]));
    } finally {
      session.disconnect();
    }
  });

  it("initializes a fresh worker with restored scenario roles before firing Loaded", async () => {
    const { session, store, workers } = fixture({ desktopProduced: true });
    try {
      await enter(session);
      expect(store.applyScenario("", { Bit: true }, [], [], operator)).toEqual({ ok: true });
      session.resetFromStore();
      const next = workers[1]!;
      await vi.waitFor(() => expect(next.invocations()).toEqual(["Loaded"]));
      expect(next.initialize.mock.calls[0]?.[0].user).toEqual(operator);
      expect(next.initialize.mock.invocationCallOrder[0]).toBeLessThan(next.invokeScript.mock.invocationCallOrder[0]!);
      expect(store.read(userName)?.value).toBe(operator.name);
      store.reset();
      session.resetFromStore();
      const defaultWorker = workers[2]!;
      await vi.waitFor(() => expect(defaultWorker.invocations()).toEqual(["Loaded"]));
      expect(defaultWorker.initialize.mock.calls[0]?.[0]).not.toHaveProperty("user");
    } finally {
      session.disconnect();
    }
  });

  it("logs out authoritatively without a viewer and routes other effects as one ordered batch", async () => {
    const { session, store, workers } = fixture({ desktopProduced: true });
    store.setSimulatedUser(operator);
    try {
      await enter(session);
      const worker = workers[0]!;
      worker.delay = "Down";
      session.invokeEvent("root", "button", "Down");
      await vi.waitFor(() => expect(worker.pending).toBeDefined());
      worker.finish({ ok: true, value: undefined, effects: { ...result().effects, ui: [{ kind: "logout" }] } });
      await vi.waitFor(() => expect(store.simulatedUser).toEqual(signedOut));
      expect(store.log.at(-1)).toMatchObject({ ref: { path: "@UserName" }, newValue: "", source: "script", scriptName: "Down" });
      await vi.waitFor(() => expect(worker.synchronize.mock.calls.some(([delta]) => delta.user?.name === "")).toBe(true));

      const viewer = vi.fn<(origin: ScriptUiOrigin, effects: readonly ScriptUiEffect[]) => void>(() => {
        expect(store.simulatedUser).toEqual(signedOut);
      });
      session.setUiEffectHandler(viewer);
      store.setSimulatedUser(operator);
      session.invokeEvent("root", "button", "Down");
      await vi.waitFor(() => expect(worker.pending).toBeDefined());
      const navigation = { kind: "changeScreen", screen: "Synthetic screen", window: "" } as const;
      const login = { kind: "login" } as const;
      worker.finish({ ok: true, value: undefined, effects: { ...result().effects,
        ui: [navigation, { kind: "logout" }, login],
      } });
      await vi.waitFor(() => expect(viewer).toHaveBeenCalledExactlyOnceWith({ sourcePath: path, instanceKey: "root" },
        [navigation, login]));
    } finally {
      session.disconnect();
    }
  });

  it("keeps an admitted logout after the invoking screen retires and discards stale login and navigation", async () => {
    const viewer = vi.fn();
    const { session, store, workers } = fixture({ desktopProduced: true, applyUiEffects: viewer });
    store.setSimulatedUser(operator);
    try {
      await enter(session);
      const worker = workers[0]!;
      worker.delay = "Down";
      session.invokeEvent("root", "button", "Down");
      await vi.waitFor(() => expect(worker.pending).toBeDefined());
      session.setInstances([]);
      session.setInstances([instance]);
      worker.finish({ ok: true, value: undefined, effects: { ...result().effects, ui: [
        { kind: "changeScreen", screen: "Synthetic screen", window: "" }, { kind: "logout" }, { kind: "login" },
      ] } });
      await vi.waitFor(() => expect(worker.invocations()).toEqual(["Loaded", "Down", "Unloaded", "Loaded"]));
      expect(store.simulatedUser).toEqual(signedOut);
      expect(viewer).not.toHaveBeenCalled();
      expect(store.log.at(-1)).toMatchObject({ source: "script", scriptName: "Down" });
    } finally {
      session.disconnect();
    }
  });

  it.each(["item", "UI"] as const)("restores the worker profile when an invalid %s effect withholds logout", async (invalid) => {
    const { session, store, workers } = fixture({ desktopProduced: true });
    store.setSimulatedUser(operator);
    try {
      await enter(session);
      const worker = workers[0]!;
      worker.delay = "Down";
      session.invokeEvent("root", "button", "Down");
      await vi.waitFor(() => expect(worker.pending).toBeDefined());
      const forgedLogin = { kind: "login" as const, roles: ["unexpected"] };
      worker.finish({ ok: true, value: undefined, effects: { ...result().effects,
        ui: [{ kind: "logout" }, ...(invalid === "UI" ? [forgedLogin] : [])],
        ...(invalid === "item" && { itemWrites: [{ nodeId: "outside", property: "Text", value: "Rejected" }] }),
      } });
      await vi.waitFor(() => expect(workers[1]?.invocations()).toEqual(["Loaded"]));
      expect(workers[1]?.initialize.mock.calls[0]?.[0].user).toEqual(operator);
      expect(store.simulatedUser).toEqual(operator);
      expect(store.log.at(-1)?.source).toBe("you");
      expect(session.getSnapshot().problems.at(-1)?.code).toBe(invalid === "item" ? "script-item-write-rejected" :
        "script-ui-effect-rejected");
    } finally {
      session.disconnect();
    }
  });
});
