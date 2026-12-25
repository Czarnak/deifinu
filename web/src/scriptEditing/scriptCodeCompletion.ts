import {
  acceptCompletion, autocompletion, clearSnippet, closeCompletion, completionStatus, currentCompletions,
  hasNextSnippetField, selectedCompletion, setSelectedCompletion, startCompletion,
  type Completion, type CompletionSource,
} from "@codemirror/autocomplete";
import { Prec } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import type { Edit, Suggestion } from "../language/contracts";
import { validRange } from "./scriptCodeDiagnostics";
import { editTransaction } from "./scriptCodeEdits";
import { dismissHelp } from "./scriptCodeHelp";
import { isCurrent, query, serviceFor } from "./scriptCodeService";

export function applyAssistedEdit(view: EditorView, edit: Edit, version: string, choice?: Completion) {
  if (!isCurrent(view, version)) {
    closeCompletion(view);
    return;
  }
  const transaction = editTransaction(view.state, edit, choice);
  if (!transaction) return;
  view.dispatch(transaction);
  view.focus();
}

function option(item: Suggestion, version: string): Completion {
  return {
    label: item.label,
    ...(item.type && /^[a-z]+$/u.test(item.type) ? { type: item.type } : {}),
    ...(item.detail ? { detail: item.detail } : {}),
    ...(item.info ? { info: item.info } : {}),
    apply: (view, choice) => applyAssistedEdit(view, item, version, choice),
  };
}

const manual = new WeakSet<Completion>();
const placeholders = new WeakSet<EditorView>();

const complete: CompletionSource = async context => {
  const { view, state, pos } = context;
  if (!view || state.readOnly) return null;
  const placeholder = placeholders.delete(view);
  const explicit = context.explicit && !placeholder;
  if (!context.explicit && !context.matchBefore(/(?:[\p{ID_Continue}$."'[\]]|\/\*\*)$/u)) return null;
  const offset = placeholder ? state.selection.main.from : pos;
  const result = await query(view, "complete", offset, explicit);
  if (!result || context.aborted || state.doc !== view.state.doc || !result.answer.suggestions?.length) return null;
  const { answer, version } = result;
  const options = result.answer.suggestions.map(item => option(item, version));
  if (explicit) manual.add(options[0]!);
  const from = answer.from ?? offset;
  const to = answer.to ?? pos;
  if (!validRange(state.doc.length, from, to)) return null;
  // The worker has ranked and escaped these matches. Each option owns its complete edit.
  return { from, to, options, filter: false };
};

const selection = EditorView.updateListener.of(({ view, state, startState, selectionSet }) => {
  // Only an explicit completion request selects the first suggestion. A regular Enter stays a newline.
  const first = currentCompletions(state)[0];
  if (first && manual.delete(first)) queueMicrotask(() => {
    if (serviceFor(view) && currentCompletions(view.state)[0] === first && !selectedCompletion(view.state)) {
      view.dispatch({ effects: setSelectedCompletion(0) });
    }
  });
  if (!selectionSet || !(hasNextSnippetField(state) || hasNextSnippetField(startState))) return;
  const field = state.selection.main;
  if (field.empty || !field.from || !/["']/u.test(state.sliceDoc(field.from - 1, field.from))) return;
  // Query resources at the start of the selected placeholder, before its sample text.
  requestAnimationFrame(() => {
    if (view.hasFocus && state.doc === view.state.doc && state.selection.eq(view.state.selection)) {
      placeholders.add(view);
      startCompletion(view);
    }
  });
});

export function dismissAssistance(view: EditorView) {
  placeholders.delete(view);
  const open = completionStatus(view.state) === "active";
  closeCompletion(view);
  return open || dismissHelp(view) || clearSnippet(view);
}

export function requestCompletion(view: EditorView) {
  placeholders.delete(view);
  view.focus();
  startCompletion(view);
}

export const completionTools = [
  Prec.highest(keymap.of([{ key: "Tab", run: acceptCompletion }])),
  autocompletion({ override: [complete], activateOnTypingDelay: 25, interactionDelay: 0, selectOnOpen: false }),
  selection,
  EditorView.theme({
    ".cm-tooltip.cm-tooltip-autocomplete > ul": {
      minWidth: "min(14rem, 80vw)", maxWidth: "min(40rem, 84vw)", fontFamily: "var(--font-mono)",
    },
    ".cm-tooltip.cm-tooltip-autocomplete > ul > li": { lineHeight: "1.5", padding: "2px 6px" },
    "& .cm-tooltip-autocomplete ul li[aria-selected]": {
      backgroundColor: "var(--accent)", color: "var(--accent-fg)",
    },
    ".cm-tooltip.cm-completionInfo": {
      maxWidth: "min(25rem, 70vw)", maxHeight: "38vh", overflow: "auto", overflowWrap: "anywhere",
    },
    "& .cm-snippetField": { backgroundColor: "var(--accent-soft)", outline: "1px dotted var(--accent)" },
  }),
];
