import type { OpenedBundle } from "../bundle";
import type { GlobalScriptOperation } from "../editor/globalScriptEdits";
import { inspectProjectGlobalScripts, planProjectGlobalScriptEdit } from "../editor/projectContentEdits";
import { projectEntries, type ProjectChange, type ProjectSnapshot } from "../editor/projectFiles";
import { projectSourcePrefix } from "../editor/projectScreenLifecycle";
import { planProjectScreenEdits } from "../editor/projectScreenEdits";
import { recordAuthoredGlobalScript, recordAuthoredProjectScript, submittedScriptBody } from "../editor/projectScripts";
import type { ScreenEditOperation } from "../editor/screenEdits";
import { restoreScriptText } from "../editor/scriptSource";
import type { SyntaxInput } from "../language/syntax";
import { currentScriptReference, localScriptSeed } from "./localScriptSeed";
import { companionPath, retainedSource } from "./retainedSource";
import type { ScriptDraft, ScriptSeed } from "./scriptDrafts";

interface Submission {
  changes: readonly ProjectChange[];
  message: string;
  validatePreview?: (after: OpenedBundle) => void;
  // Only called after a validated preview and successful recovery write.
  published: (after: OpenedBundle) => ScriptSeed;
}

interface AppliedProject {
  snapshot: ProjectSnapshot;
  changes: readonly ProjectChange[];
}

function globalDestination(draft: ScriptDraft) {
  const name = draft.name.trim();
  const directory = draft.directory.trim().replace(/\/+$/u, "");
  const path = draft.target.kind === "global" ? draft.target.path : directory + "/" + name + ".hmi.yml";
  return { name, directory, path };
}

/** Snapshot only the exact inputs used by the writers. Parsing and source construction run in the worker. */
export async function syntaxInput(bundle: OpenedBundle, draft: ScriptDraft): Promise<SyntaxInput> {
  const { target, source: original, text, imports } = draft;
  const { kind } = target;
  const base = { kind, text, original };
  if (kind === "global" || kind === "new") {
    const { path } = globalDestination(draft);
    if (kind === "new") return { ...base, path };
    try {
      const { bom } = await retainedSource(bundle, path.replace(/\.yml$/u, ".js"));
      return { ...base, path, bom };
    } catch { return { ...base, path, unavailable: `Cannot read the retained module for ${path}.` }; }
  }
  const { sourcePath: path, layer, item, binding } = target;
  const returnType = binding === "Visible" ? "boolean" : binding === "Text" ? "string" : binding === "BackColor" ? "number" : "";
  const local = { ...base, path, layer, item, binding, imports, ...(returnType && { returnType }),
    ...(kind === "event" && draft.eventParameters && { eventParameters: draft.eventParameters }),
    ...(kind === "event" && draft.interfaceParams && { interfaceParams: draft.interfaceParams }) };
  try {
    const file = companionPath(bundle, target);
    if (file === null) return { ...local, unavailable: `Several retained script modules match ${path}.` };
    const { text: yaml } = await retainedSource(bundle, projectSourcePrefix + path);
    if (file === undefined) return { ...local, yaml };
    const { text: retained, bom } = await retainedSource(bundle, file);
    const current = text === draft.baseline ? currentScriptReference(bundle, target) : undefined;
    return { ...local, yaml, retained, bom, ...(current && { current }) };
  } catch { return { ...local, unavailable: `Cannot read the retained source for ${path}.` }; }
}

export async function currentSeed(project: AppliedProject, bundle: OpenedBundle, draft: ScriptDraft): Promise<ScriptSeed> {
  const { target } = draft;
  if (target.kind === "new") return draft;
  if (target.kind === "global") {
    const inventory = await inspectProjectGlobalScripts(projectEntries(project.snapshot, project.changes));
    const file = inventory.scripts.find(file => file.path === target.path);
    if (file) return {
      target, version: file.source, source: file.source, readOnly: false, name: file.name,
      directory: target.path.slice(0, target.path.lastIndexOf("/")), label: draft.label,
    };
  } else {
    const seed = localScriptSeed(bundle, target);
    if (seed) return seed;
  }
  return { target, label: draft.label, version: "\0missing", source: "", readOnly: true };
}

export async function planSubmission(project: AppliedProject, bundle: OpenedBundle, draft: ScriptDraft,
  replacement?: ScreenEditOperation): Promise<Submission> {
  const { target, imports, text, source, fallbackSource } = draft;
  if (draft.conflict) throw new Error("Review the current source before applying this draft.");
  const entries = projectEntries(project.snapshot, project.changes);
  const key = project.snapshot.recoveryKey;
  const script = restoreScriptText(text, source, fallbackSource);
  const before = bundle.scriptCatalog;
  if (target.kind === "new" || target.kind === "global") {
    const { name, directory, path } = globalDestination(draft);
    const operation: GlobalScriptOperation = target.kind === "new"
      ? { op: "createGlobalScript", directory, name, source: script }
      : { op: "setGlobalScript", path, source: script };
    const plan = await planProjectGlobalScriptEdit(entries, operation);
    const emitted = plan.sources[path.replace(/\.yml$/u, ".js")] ?? source;
    return {
      changes: plan.edits,
      message: [target.kind === "new" ? "Module created." : "Applied to project.",
        ...plan.diagnostics.map(d => d.message)].join(" "),
      published(after) {
        if (plan.edits.length) recordAuthoredGlobalScript(key, plan.sources, before, after.scriptCatalog, operation);
        return {
          target: { kind: "global", path }, name, directory, source: emitted, version: emitted, readOnly: false,
          label: directory.replace(/^source\//u, "") + "/" + name,
        };
      },
    };
  }
  const { kind, layer, item, sourcePath, binding } = target;
  const screenIndex = bundle.screens.findIndex(s => s.sourcePath === sourcePath);
  const screen = bundle.screens[screenIndex];
  const viewPath = bundle.manifest.contents.screens[screenIndex];
  if (!screen || !viewPath) throw new Error("The screen is no longer available. Copy the draft before discarding it.");
  if (localScriptSeed(bundle, target)?.readOnly !== false) {
    throw new Error("The current script is unavailable for editing. Copy your draft before discarding it.");
  }
  if (!replacement && !script.trim()) throw new Error("Enter a JavaScript body before applying.");
  const operation: ScreenEditOperation = replacement ?? (kind === "event"
    ? { op: "setEvent", layer, item, event: binding, action: { kind: "script", script, ...(imports.length && { imports }) } }
    : { op: "setPropertyScript", layer, item, property: binding, script });
  const changes = await planProjectScreenEdits(entries, screen, viewPath, [operation], bundle);
  const expected = submittedScriptBody(operation);
  let verified: { bundle: OpenedBundle; seed: ScriptSeed } | undefined;
  // The writer's 32 MiB limit is larger than the preview catalog's per-file and aggregate budgets.
  // Only accept the candidate if it reopens the exact submitted body, including intentional newlines.
  const validatePreview = (after: OpenedBundle): ScriptSeed => {
    if (verified?.bundle === after) return verified.seed;
    const seed = localScriptSeed(after, target);
    if (expected !== undefined && (!seed || seed.readOnly || seed.source !== expected)) {
      throw new Error("Cannot reopen this script in the project preview. Check the complete module size " +
        "(16 MiB per file, 64 MiB total). Your draft is intact.");
    }
    const accepted = seed ?? { target, label: draft.label, version: "\0missing", source: "", readOnly: true };
    verified = { bundle: after, seed: accepted };
    return accepted;
  };
  return {
    changes, message: "Applied to project.", validatePreview,
    published(after) {
      const seed = validatePreview(after);
      if (changes.length) recordAuthoredProjectScript(key, sourcePath, operation, before, after.scriptCatalog);
      return seed;
    },
  };
}
