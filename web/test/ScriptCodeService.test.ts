import type { TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { describe, expect, it, vi } from "vitest";
import type { ScriptAssistance } from "../src/language/contracts";
import { bindService, disconnectService, isCurrent, query } from "../src/scriptEditing/scriptCodeService";
import { scriptState } from "../src/scriptEditing/scriptCodeState";

function harness() {
  let state = scriptState("x", { label: "Event", readOnly: false, wrap: true });
  const view = {
    get state() { return state; },
    dispatch(spec: TransactionSpec) { state = state.update(spec).state; },
  } as EditorView;
  const service: ScriptAssistance = {
    version: "draft-1", isCurrent: () => true, query: () => Promise.resolve({ text: "description" }), imports: [], problems: [],
    change: vi.fn(), command: vi.fn(), connect: vi.fn(),
  };
  bindService(view, service);
  return { view, service };
}

describe("Editor assistance lifecycle", () => {
  it("accepts a current answer even if presentation options changed", async () => {
    const { view, service } = harness();
    const answer = query(view, "hover", 0);
    bindService(view, { ...service, command: vi.fn() });
    expect(await answer).toEqual({ answer: { text: "description" }, version: service.version });
  });

  it.each(["text", "dependency", "other module", "unmount"])("rejects stale help after %s", async change => {
    const { view, service } = harness();
    const answer = query(view, "complete", 0);
    if (change === "text") view.dispatch({ changes: { from: 0, insert: "y" } });
    if (change === "dependency") bindService(view, { ...service, isCurrent: () => false });
    if (change === "other module") bindService(view, { ...service, version: "draft-2" });
    if (change === "unmount") disconnectService(view);
    expect(await answer).toBeUndefined();
    expect(isCurrent(view, service.version)).toBe(false);
  });
});
