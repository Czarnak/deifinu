import type { OpenedBundle } from "../bundle";
import { scriptDirectory } from "../editor/globalScriptEdits";
import { validateVciFileStem } from "../editor/importDiagnostics";
import type { ModuleFact, Problem, Query } from "../language/contracts";
import type { Result, Revision } from "../language/protocol";
import { createLanguageWorker, getLanguageAssetStatus, prepareLanguageAssets } from "./languageAssets";
import { LanguageChannel } from "./languageChannel";
import { contextFor, deviceFor, projectFacts } from "./projectFacts";
import type { ScriptDraft, ScriptDraftBook } from "./scriptDrafts";
import { syntaxInput } from "./submission";

type Status = "Initializing" | "Checking syntax" | "Indexing" | "Analyzing" | "Ready" | "Syntax only" |
  "Recovering" | "Partial coverage" | "Assistance unavailable";
export interface Report extends Result {
  local?: number;
  revision?: number;
  status: Status;
  problems: readonly Problem[];
  version: string;
}

export type Location = { id: string; from: number; to: number };
export function globalDraft(draft: ScriptDraft) {
  return draft.target.kind === "global" || draft.target.kind === "new";
}

function overlay(draft: ScriptDraft): ModuleFact | undefined {
  if (!draft.dirty || !globalDraft(draft)) return;
  const name = draft.name.trim();
  const directory = draft.directory.trim().replace(/\/+$/u, "");
  if (draft.target.kind === "new" && (!scriptDirectory(directory) || validateVciFileStem(name))) return;
  const path = draft.target.kind === "global" ? draft.target.path : directory + "/" + name + ".hmi.yml";
  return { path, name, draftId: draft.id, ...(draft.conflict ? {} : { source: draft.text }) };
}

let nextProject = 0;
const unavailable = "Editing is available. Apply and Create still validate the submitted source.";
const syntaxOnly = "Project analysis is unavailable. Syntax checks still run.";

// Project-scoped external store. No subscriptions in the canvas and no project data in persistent settings.
export class LanguageSession {
  private channel = new LanguageChannel(createLanguageWorker);
  private readonly project = ++nextProject;
  private revision = 0;
  private counter = 0;
  private readonly tokens = new WeakMap<ScriptDraft, number>();
  private bundle: OpenedBundle | undefined;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly listeners = new Set<() => void>();
  private reports = new Map<string, Report>();
  private readonly active = new Map<string, number>();
  private readonly backwards: Location[] = [];
  private readonly forwards: Location[] = [];
  private pending: Location | undefined;

  reveal(location: Location) { this.pending = location; }
  takeLocation(id: string) {
    if (this.pending?.id !== id) return;
    const location = this.pending;
    this.pending = undefined;
    return location;
  }

  constructor(readonly book: ScriptDraftBook) {}

  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => { this.listeners.delete(notify); };
  };
  snapshot = () => this.reports;
  private publish() {
    this.reports = new Map(this.reports);
    for (const listener of this.listeners) listener();
  }

  start() {
    const off = this.book.subscribe(() => this.schedule());
    this.channel = new LanguageChannel(createLanguageWorker);
    this.schedule();
    return () => {
      off();
      this.close();
    };
  }

  private close() {
    this.channel.dispose();
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.reports.clear();
    this.dependencies.clear();
    this.bundle = undefined;
    this.revision++;
  }

  update(bundle: OpenedBundle | undefined) {
    if (this.bundle === bundle) return;
    if (!bundle) {
      this.close();
      this.pending = undefined;
      this.backwards.length = this.forwards.length = 0;
      this.channel = new LanguageChannel(createLanguageWorker);
    }
    this.bundle = bundle;
    this.revision++;
    this.schedule();
  }

  retry = () => {
    this.revision++;
    this.channel.dispose();
    this.channel = new LanguageChannel(createLanguageWorker);
    void prepareLanguageAssets().catch(() => undefined);
    this.schedule();
  };

  watch(id: string) {
    this.active.set(id, (this.active.get(id) ?? 0) + 1);
    this.schedule();
    return () => {
      const remaining = (this.active.get(id) ?? 1) - 1;
      if (remaining > 0) this.active.set(id, remaining);
      else this.active.delete(id);
    };
  }

  private token(draft: ScriptDraft) {
    let token = this.tokens.get(draft);
    if (!token) this.tokens.set(draft, token = ++this.counter);
    return token;
  }

  private readonly dependencies = new Map<string, { modules: Map<string, number>; version: number }>();
  private refreshDependencies(bundle: OpenedBundle) {
    const devices = new Map<string, Map<string, number>>();
    for (const draft of this.book.all()) {
      if (!draft.dirty || !globalDraft(draft)) continue;
      const device = deviceFor(bundle, draft);
      const names = devices.get(device) ?? new Map<string, number>();
      names.set(draft.name.trim().toLowerCase() + "\0" + draft.id, this.token(draft));
      devices.set(device, names);
    }
    const changes = new Map<string, Set<string>>();
    for (const device of new Set([...devices.keys(), ...this.dependencies.keys()])) {
      const modules = devices.get(device) ?? new Map<string, number>();
      const old = this.dependencies.get(device)?.modules;
      const changed = new Set<string>();
      for (const key of new Set([...modules.keys(), ...old?.keys() ?? []])) {
        if (modules.get(key) !== old?.get(key)) changed.add(key.slice(0, key.indexOf("\0")));
      }
      if (changed.size) {
        this.dependencies.set(device, { modules, version: ++this.counter });
        changes.set(device, changed);
      }
    }
    return changes;
  }

  private stamp(draft: ScriptDraft): Revision {
    const bundle = this.bundle;
    const device = bundle ? deviceFor(bundle, draft) : "";
    return { project: this.project, revision: this.revision, document: draft.id, device,
      draft: this.token(draft), dependencies: this.dependencies.get(device)?.version ?? 0 };
  }

  current = (id: string, version: string) => this.reports.get(id)?.version === version && Boolean(this.bundle);

  private schedule() {
    if (!this.bundle) return;
    let changed = false;
    const changes = this.refreshDependencies(this.bundle);
    for (const id of this.reports.keys()) {
      if (this.book.get(id)) continue;
      clearTimeout(this.timers.get(id));
      this.timers.delete(id);
      this.reports.delete(id);
      changed = true;
    }
    for (const draft of this.book.all()) {
      const { id } = draft;
      const previous = this.reports.get(id);
      if (!previous && !this.active.has(id)) continue;
      const stamp = this.stamp(draft);
      const version = JSON.stringify(stamp);
      if (previous?.version === version) continue;
      // Recheck visible editors and transitive callers. Other inactive drafts keep their
      // findings until reactivated, but actions from the old overlay are no longer valid.
      if (previous?.imports && !this.active.has(id) && previous.local === stamp.draft &&
        previous.revision === this.revision && !previous.imports.some(name => changes.get(stamp.device)?.has(name.toLowerCase()))) {
        continue;
      }
      changed = true;
      clearTimeout(this.timers.get(id));
      this.reports.set(id, { version, problems: [], status: previous ? "Checking syntax" : "Initializing" });
      this.timers.set(id, setTimeout(() => {
        this.timers.delete(id);
        void this.check(draft, stamp, version);
      }, this.active.has(id) ? 160 : 245));
    }
    if (changed) this.publish();
  }

  private options(stamp: Revision, draft: ScriptDraft) {
    const bundle = this.bundle!;
    const overlays = this.book.all().filter(d => deviceFor(bundle, d) === stamp.device)
      .map(overlay).filter((entry): entry is ModuleFact => Boolean(entry));
    const binding = contextFor(bundle, draft);
    return projectFacts(bundle, stamp.device).then(facts => ({ facts, overlays, binding }));
  }

  private async check(draft: ScriptDraft, stamp: Revision, version: string) {
    const current = () => this.current(draft.id, version);
    let syntax: Result | undefined;
    const report = (status: Status, result: Result = {}) => {
      if (!current()) return;
      this.reports.set(draft.id, { version, status, local: stamp.draft, revision: stamp.revision,
        problems: [], ...syntax, ...result });
      this.publish();
    };
    const recovery = () => report("Recovering");
    try {
      const input = await syntaxInput(this.bundle!, draft);
      if (!current()) return;
      syntax = await this.channel.request({ ...stamp, input, kind: "syntax" }, current, recovery);
      if (!current()) return;
      if (!syntax) {
        report("Assistance unavailable", { partial: [unavailable] });
        return;
      }
      if (syntax.problems?.length) {
        report("Syntax only", { partial: ["Resolve the syntax error to resume analysis."] });
        return;
      }
      report("Indexing");
      const data = await this.options(stamp, draft);
      if (!current()) return;
      report("Analyzing");
      const result = await this.channel.request({ ...stamp, ...data, input, kind: "analysis" }, current, recovery);
      if (result) report(result.partial?.length ? "Partial coverage" : "Ready", result);
      else report("Syntax only", { partial: [syntaxOnly] });
    } catch {
      report(syntax ? "Syntax only" : "Assistance unavailable", { partial: [syntax ? syntaxOnly : unavailable] });
    }
  }

  async query(draft: ScriptDraft, version: string, kind: Query, offset: number, explicit = false) {
    const current = () => this.current(draft.id, version);
    if (!current() || !this.bundle || getLanguageAssetStatus() === "failed") return;
    const stamp = this.stamp(draft);
    try {
      const [input, data] = await Promise.all([syntaxInput(this.bundle, draft), this.options(stamp, draft)]);
      if (!current()) return;
      return await this.channel.request({ ...stamp, ...data, input, kind, offset, explicit }, current);
    } catch { return; }
  }

  async modules(draft: ScriptDraft) {
    if (!this.bundle) return [];
    const { facts, overlays } = await this.options(this.stamp(draft), draft);
    return [...overlays, ...facts.modules.filter(m => !overlays.some(o => o.path === m.path))];
  }

  visit(here: Location, target: Location | "back" | "forward") {
    const next = target === "back" ? this.backwards.pop() : target === "forward" ? this.forwards.pop() : target;
    if (next) {
      const stack = target === "back" ? this.forwards : this.backwards;
      if (typeof target !== "string") this.forwards.length = 0;
      stack.push(here);
      if (stack.length > 100) stack.shift();
    }
    return next;
  }
}
