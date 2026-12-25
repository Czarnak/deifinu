import { closeCompletion } from "@codemirror/autocomplete";
import { closeHoverTooltips, type EditorView } from "@codemirror/view";
import type { Query, ScriptAssistance } from "../language/contracts";
import { pendingImports, replaceImports } from "./scriptCodeEdits";

// Keep service callbacks out of the editor state, which outlives the mounted view.
const bindings = new WeakMap<EditorView, { service: ScriptAssistance; doc: EditorView["state"]["doc"] }>();
const empty: ScriptAssistance["imports"] = [];

export function bindService(view: EditorView, service: ScriptAssistance | undefined) {
  const previous = bindings.get(view);
  if (service) bindings.set(view, { service, doc: view.state.doc });
  else bindings.delete(view);
  if (previous && service?.version !== previous.service.version && previous.doc === view.state.doc) {
    // A dependency changed without a local edit. The completion source must start over.
    closeCompletion(view);
    view.dispatch({ effects: closeHoverTooltips });
  }
  const imports = service?.imports ?? empty;
  if (imports !== view.state.field(pendingImports)) view.dispatch({ effects: replaceImports.of(imports) });
}

export function disconnectService(view: EditorView) {
  bindings.delete(view);
  closeCompletion(view);
  view.dispatch({ effects: closeHoverTooltips });
}

export function serviceFor(view: EditorView) {
  const binding = bindings.get(view);
  return binding?.doc === view.state.doc ? binding.service : undefined;
}

export function isCurrent(view: EditorView, version: string) {
  const service = serviceFor(view);
  return service?.version === version && service.isCurrent(version);
}

export async function query(view: EditorView, kind: Query, pos: number, explicit = false) {
  const service = serviceFor(view);
  if (!service) return;
  const version = service.version;
  const answer = await service.query(kind, pos, explicit).catch(() => undefined);
  return answer && isCurrent(view, version) ? { answer, version } : undefined;
}
