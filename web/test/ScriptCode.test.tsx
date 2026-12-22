import { toggleLineComment, undo, undoDepth } from "@codemirror/commands";
import { EditorSelection, EditorState, type Transaction } from "@codemirror/state";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { globalMarker } from "../src/editor/globalScriptEdits";
import { ScriptCode } from "../src/scriptEditing/ScriptCode";
import { markerInsertion, scriptState } from "../src/scriptEditing/scriptCodeState";

const settings = { label: "Motor module", readOnly: false, wrap: false };

describe("Script code surface", () => {
  it("preserves selection, multiple cursors and undo through a remount with new display settings", () => {
    const first = scriptState("x\ny", settings);
    const edited = first.update({
      changes: { from: 0, insert: "a" },
      selection: EditorSelection.create([EditorSelection.range(0, 2), EditorSelection.cursor(4)], 1),
      userEvent: "input.type",
    }).state;
    let restored = scriptState("ax\ny", { ...settings, wrap: true, label: "Expanded" }, edited);
    expect(restored.selection.eq(edited.selection)).toBe(true);
    expect(restored.selection.ranges).toHaveLength(2);
    expect(undo({ state: restored, dispatch(tr: Transaction) { restored = tr.state; } })).toBe(true);
    expect(restored.doc.toString()).toBe("x\ny");
  });

  it("discards history for a replaced source and keeps deliberate boundary lines", () => {
    const edited = scriptState("x", settings).update({ changes: { from: 0, insert: "y" } }).state;
    expect(undoDepth(edited)).toBe(1);
    const reset = scriptState("\n// 🙂\n\n", settings, edited);
    expect(reset.doc.toString()).toBe("\n// 🙂\n\n");
    expect(undoDepth(reset)).toBe(0);
    expect(reset.selection.main.head).toBe(0);
  });

  it.each(["", "const a = 1;\n", 'import * as p from "Pump";'])(
    "remaps the cursor and keeps undo when Create inserts the generated marker after %j", head => {
      const source = "/** note */\nexport function read() {}";
      const edited = scriptState(head, settings).update({
        changes: { from: head.length, insert: source },
        selection: { anchor: head.length },
        userEvent: "input.type",
      }).state;
      const prefix = head + (head && !head.endsWith("\n") ? "\n" : "") + globalMarker + "\n";
      let state = markerInsertion(edited, prefix + source)!.state;
      expect(state.selection.main.head).toBe(prefix.length);
      expect(undo({ state, dispatch(tr: Transaction) { state = tr.state; } })).toBe(true);
      expect(state.doc.toString()).toBe(prefix);
      expect(markerInsertion(edited, prefix + source.replace("read", "write"))).toBeUndefined();
    });

  it("handles script comments and blocks editing commands in a read-only view", () => {
    let state: EditorState = scriptState("Tags()", settings);
    const dispatch = (tr: Transaction) => { state = tr.state; };
    expect(toggleLineComment({ state, dispatch })).toBe(true);
    expect(state.doc.toString()).toBe("// Tags()");
    state = scriptState(state.doc.toString(), { ...settings, readOnly: true }, state);
    expect(state.readOnly).toBe(true);
    expect(toggleLineComment({ state, dispatch })).toBe(false);
    expect(state.doc.toString()).toBe("// Tags()");
  });

  it("keeps a labelled plain text editor in hosts without constructed stylesheets", () => {
    const markup = renderToStaticMarkup(<ScriptCode session={{}} value={"x < y"} label="Event body"
      readOnly onApply={() => undefined} onChange={() => undefined} />);
    expect(markup).toContain("<textarea");
    expect(markup).toContain('aria-label="Event body"');
    expect(markup).toContain("x &lt; y");
    expect(markup).toContain('readOnly=""');
  });
});
