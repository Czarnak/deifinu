import { createContext, useContext, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { ScreenEditOperation } from "../editor/screenEdits";
import { initialDraft, scriptId, type ScriptDraft, type ScriptDraftBook, type ScriptSeed } from "./scriptDrafts";

export { ScriptDraftBook, scriptId, type LocalTarget, type ScriptDraft, type ScriptSeed } from "./scriptDrafts";

export interface ScriptWorkspace {
  book: ScriptDraftBook;
  selected: string;
  select: (key: string) => void;
  expanded: string;
  busy: boolean;
  apply: (draft: ScriptDraft, replacement?: ScreenEditOperation) => void;
  discard: (draft: ScriptDraft) => void;
  save: () => void;
  expand: (id: string) => void;
}

export const ScriptContext = createContext<ScriptWorkspace | null>(null);

export function useWorkspace() {
  const workspace = useContext(ScriptContext);
  if (!workspace) throw new Error("Script editing requires an open project.");
  return workspace;
}

export function useScripts() {
  const workspace = useWorkspace();
  const { book } = workspace;
  const drafts = useSyncExternalStore(book.subscribe, book.all);
  return { ...workspace, drafts };
}

export function useScriptDraft(seed: ScriptSeed) {
  const workspace = useWorkspace();
  const { book, busy, save } = workspace;
  const id = scriptId(seed.target);
  const draft = useSyncExternalStore(book.subscribe, () => book.get(id)) ?? initialDraft(seed);
  // The synchronous store acknowledgement can render before React commits the new preview.
  // Only process a new project version or a newly mounted document, never a keystroke.
  const last = useRef<ScriptSeed | null>(null);
  useLayoutEffect(() => {
    const previous = last.current;
    if (!previous || !book.get(id) || id !== scriptId(previous.target) ||
        previous.version !== seed.version || previous.readOnly !== seed.readOnly) book.open(seed);
    last.current = seed;
  }, [book, seed, id, draft]);
  return {
    draft, busy, save, expanded: workspace.expanded === id,
    change: (patch: Parameters<ScriptDraftBook["change"]>[1]) => book.change(id, patch),
    apply: (replacement?: ScreenEditOperation) => workspace.apply(book.get(id) ?? draft, replacement),
    discard: () => workspace.discard(draft),
    reconcile: () => {
      if (!busy && !seed.readOnly && window.confirm("Keep your text and use the current project source as its new base? Review it before applying.")) {
        book.reconcile(seed);
      }
    },
    expand: () => workspace.expand(id),
  };
}
