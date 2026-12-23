import { autocompletion, closeBrackets, closeBracketsKeymap, startCompletion } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { javascript } from "@codemirror/lang-javascript";
import { HighlightStyle, bracketMatching, syntaxHighlighting } from "@codemirror/language";
import { setDiagnostics } from "@codemirror/lint";
import { EditorState } from "@codemirror/state";
import { EditorView, hoverTooltip, keymap, lineNumbers } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import type { EditorHooks, Mount } from "./contracts";

const colors = HighlightStyle.define([
  { tag: tags.keyword, color: "#d8a5ff" },
  { tag: [tags.string, tags.regexp], color: "#f5c490" },
  { tag: tags.comment, color: "#97b69d", fontStyle: "italic" },
  { tag: [tags.number, tags.bool, tags.null], color: "#8ce0cd" },
  { tag: [tags.variableName, tags.propertyName], color: "#99d6ff" },
  { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: "#ffe7a7" },
]);

const theme = EditorView.theme({
  "&": { height: "100%", backgroundColor: "#101b2b", color: "#e1eaf5", fontSize: "14px" },
  "&.cm-focused": { outline: "2px solid #65bbff", outlineOffset: "-2px" },
  ".cm-scroller": { fontFamily: "Consolas, monospace", lineHeight: "21px" },
  ".cm-content": { caretColor: "#ffffff", padding: "10px 0" },
  ".cm-line": { padding: "0 12px" },
  ".cm-gutters": { backgroundColor: "#101b2b", color: "#91a4bc", borderRightColor: "#304157" },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 10px" },
  ".cm-tooltip": { color: "#edf5ff", backgroundColor: "#1d3149", border: "1px solid #526882" },
  ".cm-tooltip-autocomplete ul li[aria-selected]": { backgroundColor: "#205990" },
  ".lab-hover": { fontFamily: "Consolas, monospace", padding: "6px 10px", whiteSpace: "pre-wrap" },
}, { dark: true });

function extensions(hooks: EditorHooks) {
  return [
    theme, javascript(), syntaxHighlighting(colors), lineNumbers(), history(), bracketMatching(), closeBrackets(),
    EditorState.lineSeparator.of("\n"),
    EditorView.contentAttributes.of({ "aria-label": "JavaScript source", spellcheck: "false" }),
    // Chromium can copy an inline style when replacing selected highlighted spans.
    // Keep normal typing and IME handling native. Replace selections as plain text.
    EditorView.domEventHandlers({
      beforeinput(event, view) {
        const { state } = view;
        if (event.inputType !== "insertText" || !event.data || event.isComposing || !event.cancelable ||
            state.readOnly || state.selection.main.empty) return false;
        view.dispatch(state.replaceSelection(event.data), { userEvent: "input.type", scrollIntoView: true });
        return true;
      },
    }),
    EditorView.updateListener.of(({ docChanged, state }) => {
      if (docChanged) hooks.change(state.doc.toString());
    }),
    autocompletion({
      activateOnTypingDelay: 20,
      override: [async context => {
        if (!context.explicit && !context.matchBefore(/(?:\.[\w$]*|\bTags\(\s*["'][^"'\\]*)$/)) return null;
        const suggestions = await hooks.complete(context.pos);
        const first = suggestions[0];
        if (!first || context.aborted) return null;
        return {
          from: first.from, to: first.to,
          // Keep the worker's bounded result order and replace the entire token, even in mid-word.
          filter: false,
          options: suggestions.map(item => ({
            label: item.label, type: item.kind === "method" ? "method" : "variable",
            detail: item.detail, apply: item.insert,
          })),
        };
      }],
    }),
    keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap]),
    hoverTooltip(async (view, offset) => {
      const doc = view.state.doc;
      const hover = await hooks.hover(offset);
      if (!hover || view.state.doc !== doc) return null;
      return {
        pos: hover.from, end: hover.to, above: true,
        create() {
          const dom = document.createElement("div");
          dom.className = "lab-hover";
          dom.textContent = hover.text;
          return { dom };
        },
      };
    }, { hideOnChange: true }),
  ];
}

export const mount: Mount = (container, initial, hooks) => {
  // In a shadow root style-mod adopts a constructed sheet, avoiding inline <style> under the app CSP.
  const host = document.createElement("div");
  host.style.height = "100%";
  const root = host.attachShadow({ mode: "open" });
  if (!("adoptedStyleSheets" in root)) throw new Error("CodeMirror requires constructed stylesheets in this host.");
  container.append(host);
  const config = extensions(hooks);
  const state = (doc: string, anchor: number) => EditorState.create({ doc, selection: { anchor }, extensions: config });
  const view = new EditorView({ parent: root, root, state: state(initial, 0) });
  return {
    focus() { view.focus(); },
    setText(text, offset) { view.setState(state(text, offset)); },
    setProblems(problems) {
      view.dispatch(setDiagnostics(view.state, problems.map(({ from, to, message, code }) => ({
        from, to, message, severity: "error", source: `TS${code}`,
      }))));
    },
    layout() { view.requestMeasure(); },
    suggest() { startCompletion(view); },
    destroy() {
      view.destroy();
      host.remove();
    },
  };
};
