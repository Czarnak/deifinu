import { closeBrackets, closeBracketsKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { javascript } from "@codemirror/lang-javascript";
import { bracketMatching, foldGutter, foldKeymap, HighlightStyle, indentOnInput, syntaxHighlighting } from "@codemirror/language";
import { search, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, Transaction } from "@codemirror/state";
import { drawSelection, EditorView, highlightActiveLineGutter, keymap, lineNumbers, rectangularSelection } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { globalMarker } from "../editor/globalScriptEdits";
import { completionTools } from "./scriptCodeCompletion";
import { diagnosticTools } from "./scriptCodeDiagnostics";
import { pendingImports } from "./scriptCodeEdits";
import { helpTools } from "./scriptCodeHelp";
import { navigationTools } from "./scriptCodeNavigation";

const colors = HighlightStyle.define([
  { tag: tags.keyword, color: "var(--code-keyword)" },
  { tag: [tags.string, tags.regexp], color: "var(--code-string)" },
  { tag: tags.comment, color: "var(--muted)", fontStyle: "italic" },
  { tag: [tags.number, tags.bool, tags.null], color: "var(--code-number)" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: "var(--accent-text)" },
]);

// Use inherited tokens inside the editor's shadow root, including the built-in search panel.
const theme = EditorView.theme({
  "&": { height: "100%", color: "var(--text)", backgroundColor: "var(--surface)" },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--font-mono)", lineHeight: "1.5", overscrollBehavior: "contain" },
  ".cm-content": { caretColor: "var(--text)", padding: "6px 0" },
  ".cm-line": { padding: "0 8px" },
  ".cm-gutters": { backgroundColor: "var(--surface-subtle)", color: "var(--muted)", borderRightColor: "var(--border)" },
  ".cm-activeLineGutter": { backgroundColor: "var(--accent-soft)", color: "var(--accent-text)" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--text)" },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground": { backgroundColor: "var(--code-selection)" },
  ".cm-foldPlaceholder": { color: "var(--text)", backgroundColor: "var(--surface-muted)", borderColor: "var(--border)" },
  "& .cm-matchingBracket": { backgroundColor: "var(--pass-soft)", outline: "1px solid var(--pass)" },
  "& .cm-nonmatchingBracket": { backgroundColor: "var(--fail-soft)", outline: "1px solid var(--fail)" },
  "& .cm-panels": {
    font: "0.8125rem var(--font-sans)", color: "var(--text)", backgroundColor: "var(--surface-subtle)",
    borderColor: "var(--border)", maxHeight: "65%", flexShrink: "0", overflow: "auto",
  },
  ".cm-panel.cm-search": { padding: "5px 25px 5px 8px" },
  ".cm-panel.cm-search label": { fontSize: "0.75rem" },
  ".cm-panel.cm-search [name=close]": { color: "var(--text)", fontSize: "1.125rem", width: "24px", cursor: "pointer" },
  ".cm-textfield, .cm-button": {
    font: "inherit", padding: "3px 6px", color: "var(--text)", background: "var(--surface)",
    border: "1px solid var(--border-strong)", borderRadius: "var(--radius-sm)", maxWidth: "100%", boxSizing: "border-box",
  },
  ".cm-button": { cursor: "pointer" },
  ".cm-button:hover": { background: "var(--accent-soft)", color: "var(--accent-text)" },
  ".cm-panel :focus-visible": { outline: "2px solid var(--ring)", outlineOffset: "1px" },
  "& .cm-searchMatch": { backgroundColor: "var(--warn-soft)", outline: "1px solid var(--warn)" },
  "& .cm-searchMatch-selected": { backgroundColor: "var(--code-selection)", outline: "2px solid var(--accent)" },
});

const settings = new Compartment();

interface Settings {
  label: string;
  readOnly: boolean;
  wrap: boolean;
}

function options({ label, readOnly, wrap }: Settings) {
  return [
    EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly),
    EditorView.contentAttributes.of({
      "aria-label": label, "aria-readonly": String(readOnly), tabindex: "0",
      spellcheck: "false", autocorrect: "off", autocapitalize: "off", writingsuggestions: "false",
    }),
    ...(wrap ? [EditorView.lineWrapping] : []),
  ];
}

export function updateScriptSettings(next: Settings) {
  return settings.reconfigure(options(next));
}

const tools = [
  theme, javascript(), syntaxHighlighting(colors), lineNumbers(), highlightActiveLineGutter(), foldGutter(),
  history(), indentOnInput(), bracketMatching(), closeBrackets(), search({ top: true }), diagnosticTools, pendingImports,
  completionTools, helpTools, navigationTools,
  EditorState.allowMultipleSelections.of(true), rectangularSelection(), drawSelection(),
  // Keep Tab available for keyboard focus traversal. Search dismisses before Escape reaches a dialog.
  keymap.of([...closeBracketsKeymap, ...searchKeymap, ...defaultKeymap, ...historyKeymap, ...foldKeymap]),
  EditorView.domEventHandlers({
    beforeinput(event, view) {
      // Replacing styled spans natively in Chromium can synthesize CSP-blocked inline styles.
      const { state } = view;
      if (event.inputType !== "insertText" || !event.data || event.isComposing || !event.cancelable ||
          state.readOnly || state.selection.main.empty) return false;
      view.dispatch(state.replaceSelection(event.data), { userEvent: "input.type", scrollIntoView: true });
      return true;
    },
  }),
];

export function scriptState(doc: string, next: Settings, saved?: EditorState): EditorState {
  if (saved && saved.doc.toString() === doc) return saved.update({ effects: updateScriptSettings(next) }).state;
  return EditorState.create({ doc, extensions: [tools, settings.of(options(next))] });
}

/** Create may insert a separator before an export or its JSDoc. Map existing edits around it. */
export function markerInsertion(state: EditorState, value: string): Transaction | undefined {
  const marker = globalMarker + "\n";
  const extra = value.length - state.doc.length;
  const insert = extra === marker.length ? marker : "\n" + marker;
  if (extra !== insert.length) return;
  const from = value.indexOf(insert);
  if (from < 0 || value.slice(0, from) + value.slice(from + extra) !== state.doc.toString()) return;
  const changes = state.changes({ from, insert });
  return state.update({
    changes, selection: state.selection.map(changes, 1),
    annotations: Transaction.addToHistory.of(false),
  });
}
