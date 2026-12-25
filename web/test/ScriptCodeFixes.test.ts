import { undoDepth } from "@codemirror/commands";
import { Transaction, type TransactionSpec } from "@codemirror/state";
import { runScopeHandlers, type EditorView } from "@codemirror/view";
import { expect, it, vi } from "vitest";
import type { ScriptAssistance } from "../src/language/contracts";
import { applyAssistedEdit } from "../src/scriptEditing/scriptCodeCompletion";
import { bindService } from "../src/scriptEditing/scriptCodeService";
import { scriptState } from "../src/scriptEditing/scriptCodeState";

it("Ctrl+. requests choices only, and the selected fix is checked again before one edit", () => {
  let state = scriptState("t.Read", { label: "Property", readOnly: false, wrap: false });
  const view = {
    get state() { return state; },
    dispatch(spec: TransactionSpec | Transaction) { state = spec instanceof Transaction ? spec.state : state.update(spec).state; },
    focus: vi.fn(),
  } as unknown as EditorView;
  const service: ScriptAssistance = {
    version: "draft-1", isCurrent: () => true, query: vi.fn(), imports: [], problems: [],
    change: vi.fn(), command: vi.fn(), connect: vi.fn(),
  };
  bindService(view, service);
  view.dispatch({ selection: { anchor: 3 } });
  expect(runScopeHandlers(view, { key: ".", ctrlKey: true, keyCode: 190 } as KeyboardEvent, "editor")).toBe(true);
  expect(service.command).toHaveBeenCalledWith("fixes", 3);
  expect(state.doc.toString()).toBe("t.Read");
  const fix = { changes: [{ from: 6, to: 6, insert: "()" }] };
  applyAssistedEdit(view, fix, "old-draft");
  bindService(view, { ...service, isCurrent: () => false });
  applyAssistedEdit(view, fix, service.version);
  expect(state.doc.toString()).toBe("t.Read");
  bindService(view, service);
  applyAssistedEdit(view, fix, service.version);
  expect(state.doc.toString()).toBe("t.Read()");
  expect(undoDepth(state)).toBe(1);
});
