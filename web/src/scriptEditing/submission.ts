import type { OpenedBundle } from "../bundle";
import type { GlobalScriptOperation } from "../editor/globalScriptEdits";
import { inspectProjectGlobalScripts, planProjectGlobalScriptEdit } from "../editor/projectContentEdits";
import { projectEntries, type ProjectChange, type ProjectSnapshot } from "../editor/projectFiles";
import { planProjectScreenEdits } from "../editor/projectScreenEdits";
import { recordAuthoredGlobalScript, recordAuthoredProjectScript } from "../editor/projectScripts";
import type { ScreenEditOperation } from "../editor/screenEdits";
import { restoreScriptText } from "../editor/scriptSource";
import { localScriptSeed } from "./localScriptSeed";
import type { ScriptDraft, ScriptSeed } from "./scriptDrafts";

interface Submission {
  changes: readonly ProjectChange[];
  message: string;
  // Only called after a validated preview and successful recovery write.
  published: (after: OpenedBundle) => ScriptSeed;
}

interface AppliedProject {
  snapshot: ProjectSnapshot;
  changes: readonly ProjectChange[];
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
    const name = draft.name.trim();
    const directory = draft.directory.trim().replace(/\/+$/u, "");
    const path = target.kind === "new" ? directory + "/" + name + ".hmi.yml" : target.path;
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
  if (!replacement && !script.trim()) throw new Error("Enter a JavaScript body before applying.");
  const operation: ScreenEditOperation = replacement ?? (kind === "event"
    ? { op: "setEvent", layer, item, event: binding, action: { kind: "script", script, ...(imports.length && { imports }) } }
    : { op: "setPropertyScript", layer, item, property: binding, script });
  const changes = await planProjectScreenEdits(entries, screen, viewPath, [operation], bundle);
  return {
    changes, message: "Applied to project.",
    published(after) {
      if (changes.length) recordAuthoredProjectScript(key, sourcePath, operation, before, after.scriptCatalog);
      return localScriptSeed(after, target) ?? { target, label: draft.label, version: "\0missing", source: "", readOnly: true };
    },
  };
}
