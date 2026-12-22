import "./monacoSheet";
import { editor, languages, MarkerSeverity, Range } from "monaco-editor/editor/editor.api.js";
import "monaco-editor/editor/browser/coreCommands.js";
import "monaco-editor/editor/contrib/suggest/browser/suggestController.js";
import "monaco-editor/features/hover/register.js";
import "monaco-editor/features/clipboard/register.js";
import "monaco-editor/features/wordOperations/register.js";
// @ts-expect-error Monaco ships the tokenizer without a declaration file.
import * as javascript from "monaco-editor/languages/definitions/javascript/javascript.js";
import EditorWorker from "monaco-editor/editor/editor.worker.js?worker&inline";
import type { Mount, Suggestion } from "./contracts";

// Import only the tokenizer. The shared analysis worker handles JS for both editors.
const { conf, language } = javascript as { conf: languages.LanguageConfiguration; language: languages.IMonarchLanguage };
languages.register({ id: "javascript" });
languages.setLanguageConfiguration("javascript", conf);
languages.setMonarchTokensProvider("javascript", language);
globalThis.MonacoEnvironment = { getWorker: () => new EditorWorker() };
editor.defineTheme("deifinu-lab", {
  base: "vs-dark",
  inherit: true,
  rules: [],
  colors: {
    "editor.background": "#101b2b",
    "editor.foreground": "#e6edf7",
    "editorGutter.background": "#101b2b",
    "editorLineNumber.foreground": "#91a4bc",
    "editor.lineHighlightBackground": "#192b40",
  },
});

// The suggestion widget uses this local font. Load it before disconnecting.
export const assetsReady = document.fonts.load("16px codicon").then((fonts) => {
  if (!fonts.length) throw new Error("Monaco icon font unavailable.");
});

const kinds: Record<Suggestion["kind"], languages.CompletionItemKind> = {
  tag: languages.CompletionItemKind.Variable,
  method: languages.CompletionItemKind.Method,
  symbol: languages.CompletionItemKind.Field,
};

export const mount: Mount = (container, initial, hooks) => {
  const model = editor.createModel(initial, "javascript");
  const view = editor.create(container, {
    model,
    theme: "deifinu-lab",
    ariaLabel: "JavaScript source",
    fontFamily: "Consolas, monospace",
    fontSize: 14,
    lineHeight: 21,
    lineNumbersMinChars: 2,
    padding: { top: 10, bottom: 10 },
    minimap: { enabled: false },
    stickyScroll: { enabled: false },
    scrollBeyondLastLine: false,
    automaticLayout: true,
    fixedOverflowWidgets: true,
    links: false,
    contextmenu: false,
    wordBasedSuggestions: "off",
    quickSuggestions: { other: false, strings: true, comments: false },
    hover: { delay: 250 },
  });
  const range = ({ from, to }: { from: number; to: number }) =>
    Range.fromPositions(model.getPositionAt(from), model.getPositionAt(to));
  const completions = languages.registerCompletionItemProvider("javascript", {
    triggerCharacters: [".", '"', "'"],
    async provideCompletionItems(target, position, _, token) {
      if (target !== model) return;
      const version = model.getVersionId();
      const suggestions = await hooks.complete(model.getOffsetAt(position));
      if (token.isCancellationRequested || model.isDisposed() || model.getVersionId() !== version) return;
      return {
        suggestions: suggestions.map((item, index) => ({
          label: item.label,
          kind: kinds[item.kind],
          detail: item.detail,
          insertText: item.insert,
          range: range(item),
          sortText: String(index).padStart(4, "0"),
        })),
      };
    },
  });
  const hover = languages.registerHoverProvider("javascript", {
    async provideHover(target, position, token) {
      if (target !== model) return;
      const version = model.getVersionId();
      const info = await hooks.hover(model.getOffsetAt(position));
      if (!info || token.isCancellationRequested || model.isDisposed() || model.getVersionId() !== version) return;
      // Indent every line as literal code so project text cannot introduce Markdown links or images.
      return { range: range(info), contents: [{ value: "    " + info.text.replace(/\r\n?|\n/g, "\n    ") }] };
    },
  });
  let resetting = false;
  const change = model.onDidChangeContent(() => {
    if (!resetting) hooks.change(model.getValue());
  });
  return {
    focus: () => view.focus(),
    setText(text, offset) {
      resetting = true;
      try {
        editor.setModelMarkers(model, "unified", []);
        model.setValue(text);
        const cursor = model.getPositionAt(offset);
        view.setPosition(cursor);
        view.revealPosition(cursor);
      } finally {
        resetting = false;
      }
    },
    setProblems(problems) {
      editor.setModelMarkers(model, "unified", problems.map((problem) => ({
        ...range(problem),
        severity: MarkerSeverity.Error,
        message: problem.message,
        code: String(problem.code),
      })));
    },
    layout: () => view.layout(),
    suggest: () => view.trigger("keyboard", "editor.action.triggerSuggest", {}),
    destroy() {
      change.dispose();
      hover.dispose();
      completions.dispose();
      view.dispose();
      model.dispose();
    },
  };
};
