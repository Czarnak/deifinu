import { hasNextSnippetField, nextSnippetField } from "@codemirror/autocomplete";
import { redo, undo, undoDepth } from "@codemirror/commands";
import type { EditorState, Transaction } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { editTransaction, pendingImports, replaceImports } from "../src/scriptEditing/scriptCodeEdits";
import { scriptState } from "../src/scriptEditing/scriptCodeState";

const settings = { label: "Event", readOnly: false, wrap: false };
const motor = { module: "Motor", alias: "motor" };
const completion = { changes: [{ from: 0, to: 2, insert: "motor.read" }], addImport: motor };

function command(state: EditorState, run: typeof undo) {
  expect(run({ state, dispatch(tr: Transaction) { state = tr.state; } })).toBe(true);
  return state;
}

describe("Editor assistance edits", () => {
  it("undoes event import and expression together without disturbing other imports or preceding typing", () => {
    const result = scriptState("", settings).update({
      changes: { from: 0, insert: "re" }, userEvent: "input.type",
    }).state;
    const applied = editTransaction(result, completion)!.state;
    expect(undoDepth(applied)).toBe(2);
    expect(applied.doc.toString()).toBe("motor.read");
    const other = { module: "Pump", alias: "pump" };
    const extra = applied.update({ effects: replaceImports.of([...applied.field(pendingImports), other]) }).state;
    const undone = command(extra, undo);
    expect(undone.doc.toString()).toBe("re");
    expect(undone.field(pendingImports)).toEqual([other]);
    const redone = command(undone, redo);
    expect(redone.doc.toString()).toBe("motor.read");
    expect(redone.field(pendingImports)).toEqual([other, motor]);
  });

  it("does not restore an already committed import through undo and redo", () => {
    const applied = editTransaction(scriptState("re", settings), completion)!.state;
    const committed = applied.update({ effects: replaceImports.of([]) }).state;
    const redone = command(command(committed, undo), redo);
    expect(redone.field(pendingImports)).toEqual([]);
  });

  it("inserts a visible global import and token at the same offset in one undo step", () => {
    const state = scriptState("re", settings);
    const edited = editTransaction(state, { changes: [
      { from: 0, to: 0, insert: 'import * as motor from "Motor";\n' },
      { from: 0, to: 2, insert: "motor.read" },
    ] })!.state;
    expect(edited.doc.toString()).toBe('import * as motor from "Motor";\nmotor.read');
    expect(edited.selection.main.head).toBe(edited.doc.length);
    expect(command(edited, undo).doc.toString()).toBe("re");
  });

  it("inserts snippets with editable tab stops and a single undo step", () => {
    const state = scriptState("tw", settings);
    const edited = editTransaction(state, {
      changes: [{ from: 0, to: 2, insert: "" }], snippet: 'Tags("${1:tagName}").Write(${2:value});${0}',
    })!.state;
    expect(edited.doc.toString()).toBe('Tags("tagName").Write(value);');
    expect(hasNextSnippetField(edited)).toBe(true);
    const next = command(edited, nextSnippetField);
    expect(next.sliceDoc(next.selection.main.from, next.selection.main.to)).toBe("value");
    expect(command(next, undo).doc.toString()).toBe("tw");
  });

  it("declines read-only, overlapping, out-of-bounds and conflicting import edits", () => {
    const state = scriptState("re", settings);
    expect(editTransaction(scriptState("re", { ...settings, readOnly: true }), completion)).toBeUndefined();
    expect(editTransaction(state, { changes: [...completion.changes, ...completion.changes] })).toBeUndefined();
    expect(editTransaction(state, { changes: [{ from: 2, to: 3, insert: "" }] })).toBeUndefined();
    const conflict = state.update({ effects: replaceImports.of([{ module: "Other", alias: "motor" }]) }).state;
    expect(editTransaction(conflict, completion)).toBeUndefined();
  });
});
