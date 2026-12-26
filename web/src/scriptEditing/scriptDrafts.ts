import type { EventScriptImport } from "../editor/objectEditOperations";
import { editorScriptText } from "../editor/scriptSource";
import type { InterfaceEventParameter } from "../scripts/faceplateEvents";
import { destinationOccupied } from "../scripts/scriptDestination";
import type { ScriptCodeSession } from "./ScriptCode";

export interface LocalTarget {
  kind: "event" | "property";
  sourcePath: string;
  layer: string;
  item: string;
  binding: string;
}

export type ScriptTarget = LocalTarget | { kind: "global"; path: string } | { kind: "new"; key: string };
export interface ScriptSeed {
  target: ScriptTarget;
  label: string;
  source: string;
  version: string;
  fallbackSource?: string;
  eventParameters?: string;
  interfaceParams?: readonly InterfaceEventParameter[];
  name?: string;
  directory?: string;
  readOnly: boolean;
}

interface DraftFields {
  text: string;
  imports: readonly EventScriptImport[];
  name: string;
  directory: string;
}

export interface ScriptDraft extends ScriptSeed {
  id: string;
  revision: number;
  history: ScriptCodeSession;
  baseline: string;
  text: string;
  imports: readonly EventScriptImport[];
  name: string;
  directory: string;
  dirty: boolean;
  conflict: boolean;
  error: string;
  message: string;
}

export function globalDestination(draft: ScriptDraft) {
  const name = draft.name.trim();
  const directory = draft.directory.trim().replace(/\/+$/u, "");
  const path = draft.target.kind === "global" ? draft.target.path : directory + "/" + name + ".hmi.yml";
  return { name, directory, path };
}

export function scriptId(t: ScriptTarget): string {
  if (t.kind === "new") return t.key;
  if (t.kind === "global") return t.path;
  return JSON.stringify([t.kind, t.sourcePath, t.layer, t.item, t.binding]);
}

export function initialDraft(seed: ScriptSeed): ScriptDraft {
  const baseline = editorScriptText(seed.source);
  return {
    ...seed, id: scriptId(seed.target), history: {}, baseline, text: baseline, imports: [],
    name: seed.name ?? "", directory: seed.directory ?? "", revision: 0, dirty: false,
    error: "", message: "", conflict: false,
  };
}

function edited(d: ScriptDraft, seed: ScriptSeed, fields: Partial<DraftFields>): ScriptDraft {
  const next = { ...d, ...fields };
  const creation = next.target.kind === "new";
  const dirty = Boolean(next.imports.length) || next.text !== d.baseline ||
    (creation && (next.name !== (seed.name ?? "") || next.directory !== (seed.directory ?? "")));
  const label = creation ? [next.directory, next.name || "New module"].filter(Boolean).join(" / ") : d.label;
  return { ...next, label, dirty, revision: d.revision + 1, error: "", message: "" };
}

// One instance per open project. Editor history and pending text never enter the recovery store.
export class ScriptDraftBook {
  private readonly bases = new Map<string, ScriptSeed>();
  private readonly documents = new Map<string, ScriptDraft>();
  private readonly listeners = new Set<() => void>();
  private snapshot: readonly ScriptDraft[] = [];
  private labels: readonly string[] = [];

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  all = () => this.snapshot;
  pendingLabels = () => this.labels;
  get = (id: string) => this.documents.get(id);
  dirty = () => this.snapshot.filter(d => d.dirty);
  assertCreateAvailable(draft: ScriptDraft) {
    if (draft.target.kind !== "new") return;
    const others = this.dirty().filter(d => d.id !== draft.id && (d.target.kind === "global" || d.target.kind === "new"));
    if (destinationOccupied(globalDestination(draft), others.map(globalDestination))) {
      throw new Error("An unapplied draft already uses this name or path. Resolve that draft or choose another module name.");
    }
  }
  private publish(draft?: ScriptDraft) {
    if (draft) this.documents.set(draft.id, draft);
    this.snapshot = [...this.documents.values()];
    const pending = this.dirty();
    if (pending.length !== this.labels.length || pending.some((d, index) => d.label !== this.labels[index])) {
      this.labels = pending.map(d => d.label);
    }
    this.listeners.forEach(notify => notify());
  }

  open(seed: ScriptSeed): ScriptDraft {
    const id = scriptId(seed.target);
    const old = this.get(id);
    if (old && seed.target.kind === "new") return old;
    this.bases.set(id, seed);
    const mismatch = old && (old.version !== seed.version || seed.readOnly !== old.readOnly);
    if (old && !mismatch) return old;
    const draft = old?.dirty ? { ...old, conflict: true } : initialDraft(seed);
    if (old?.conflict && draft.conflict) return old;
    this.publish(draft);
    return draft;
  }

  change(id: string, patch: Partial<DraftFields>) {
    const current = this.get(id);
    if (!current || current.readOnly) return;
    const base = this.bases.get(id)!;
    const next = edited(current, current.conflict ? current : base, patch);
    this.publish(next.conflict ? { ...next, dirty: true } : next);
  }

  fail(submitted: ScriptDraft, error: string) {
    const current = this.get(submitted.id);
    if (current) this.publish({ ...current, error, message: "" });
  }

  reconcile(seed: ScriptSeed) {
    const current = this.get(scriptId(seed.target));
    if (!current || seed.readOnly) return;
    this.bases.set(current.id, seed);
    this.publish(edited({ ...initialDraft(seed), revision: current.revision, history: current.history },
      seed, { text: current.text, imports: current.imports }));
  }

  discard(id: string) {
    const base = this.bases.get(id);
    if (base && base.target.kind !== "new") this.publish(initialDraft(base));
    else {
      this.bases.delete(id);
      this.documents.delete(id);
      this.publish();
    }
  }

  accept(submitted: ScriptDraft, seed: ScriptSeed, message = "Applied to project."): ScriptDraft {
    const latest = this.get(submitted.id) ?? submitted;
    const next = { ...initialDraft(seed), revision: latest.revision + 1, history: latest.history };
    if (next.id !== submitted.id) {
      this.documents.delete(submitted.id);
      this.bases.delete(submitted.id);
    }
    this.bases.set(next.id, seed);
    const imports = latest.imports.filter(i => !submitted.imports.some(s => s.module === i.module && s.alias === i.alias));
    const accepted = latest.revision === submitted.revision ? { ...next, message } :
      { ...edited(next, seed, { text: latest.text, imports }), message: "Earlier revision applied. Check the latest edits." };
    this.publish(accepted);
    return accepted;
  }

  reset() {
    this.bases.clear();
    this.documents.clear();
    this.publish();
  }
}
