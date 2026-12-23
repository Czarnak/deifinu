import { foldedRanges, unfoldEffect } from "@codemirror/language";
import { diagnosticCount, lintGutter, setDiagnostics, setDiagnosticsEffect, type Diagnostic } from "@codemirror/lint";
import { EditorState, type StateEffect, type TransactionSpec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Problem } from "../language/contracts";

export const diagnosticTools = [
  lintGutter(),
  // Results describe one revision. Never move an old error onto newly typed text.
  EditorState.transactionExtender.of(tr => tr.docChanged && diagnosticCount(tr.startState)
    ? { effects: setDiagnosticsEffect.of([]) } : null),
  EditorView.theme({
    ".cm-tooltip": {
      color: "var(--text)", backgroundColor: "var(--surface-elevated)", border: "1px solid var(--border-strong)",
      borderRadius: "var(--radius-sm)", boxShadow: "var(--shadow-md)", font: "0.8125rem var(--font-sans)",
    },
    ".cm-tooltip-lint": { maxWidth: "min(32rem, 80vw)", maxHeight: "40vh", overflow: "auto", overflowWrap: "anywhere" },
    ".cm-diagnosticSource": { color: "var(--muted)", opacity: "1", fontSize: "0.75rem" },
    ".cm-lint-marker-hint": { backgroundColor: "var(--accent)", borderRadius: "50%", transform: "scale(0.55)" },
  }),
];

export function validRange(length: number, from: number, to: number) {
  return Number.isInteger(from) && Number.isInteger(to) && from >= 0 && to >= from && to <= length;
}

export function diagnosticUpdate(state: EditorState, problems: readonly Problem[]): TransactionSpec {
  const marks: Diagnostic[] = [];
  for (const { target, from, to, origin, id, message, severity } of problems) {
    if ((target && target !== "body") || !validRange(state.doc.length, from, to)) continue;
    marks.push({ from, to, message, source: `${origin} · ${id}`, severity: severity === "information" ? "info" : severity });
  }
  return setDiagnostics(state, marks);
}

export function selectLocation(state: EditorState, from: number, to: number): TransactionSpec | undefined {
  if (!validRange(state.doc.length, from, to)) return;
  const effects: StateEffect<unknown>[] = [EditorView.scrollIntoView(from, { y: "center" })];
  foldedRanges(state).between(from, to, (start, end) => {
    if (start < to && end > from) effects.push(unfoldEffect.of({ from: start, to: end }));
  });
  return { selection: { anchor: from, head: to }, effects };
}
