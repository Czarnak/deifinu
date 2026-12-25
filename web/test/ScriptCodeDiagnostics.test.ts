import { foldEffect, foldedRanges } from "@codemirror/language";
import { diagnosticCount, forEachDiagnostic } from "@codemirror/lint";
import { describe, expect, it } from "vitest";
import type { Problem } from "../src/language/contracts";
import { diagnosticUpdate, selectLocation } from "../src/scriptEditing/scriptCodeDiagnostics";
import { scriptState } from "../src/scriptEditing/scriptCodeState";

const settings = { label: "Property", readOnly: false, wrap: true };
const issue: Problem = {
  id: "syntax", origin: "JavaScript", message: "Expected )", severity: "error", from: 0, to: 0,
};

describe("Script code diagnostics", () => {
  it.each(["", "// 🙂\nreturn ("])("marks the actual end of %j and removes stale marks immediately on edit", doc => {
    const state = scriptState(doc, settings);
    const marked = state.update(diagnosticUpdate(state, [{ ...issue, from: doc.length, to: doc.length }])).state;
    const ranges: number[][] = [];
    forEachDiagnostic(marked, (_, from, to) => ranges.push([from, to]));
    expect(ranges).toEqual([[doc.length, doc.length]]);
    expect(diagnosticCount(marked.update({ changes: { from: doc.length, insert: ")" } }).state)).toBe(0);
  });

  it("only decorates body diagnostics at valid visible offsets and keeps project text inert", () => {
    const state = scriptState("x", settings);
    const message = '<img src="/private"><a href="/">Test</a>';
    const marked = state.update(diagnosticUpdate(state, [
      { ...issue, target: "imports" }, { ...issue, target: "module" }, { ...issue, target: "header" },
      { ...issue, from: -1 }, { ...issue, to: 2 }, { ...issue, to: 0.5 }, { ...issue, from: 1, to: 0 },
      { ...issue, target: "body", message, severity: "information", to: 1 },
    ])).state;
    expect(diagnosticCount(marked)).toBe(1);
    forEachDiagnostic(marked, d => {
      expect(d).toMatchObject({ message, severity: "info", from: 0, to: 1 });
      expect(d.renderMessage).toBeUndefined();
    });
  });

  it("unfolds the selected problem and leaves unrelated folds alone", () => {
    const state = scriptState("a{\nx\n}\nb{\ny\n}", settings).update({ effects: [
      foldEffect.of({ from: 2, to: 5 }), foldEffect.of({ from: 9, to: 12 }),
    ] }).state;
    const selected = state.update(selectLocation(state, 3, 4)!).state;
    expect(selected.selection.main).toMatchObject({ from: 3, to: 4 });
    expect(foldedRanges(selected).size).toBe(1);
    expect(selectLocation(selected, 18, 19)).toBeUndefined();
  });
});
