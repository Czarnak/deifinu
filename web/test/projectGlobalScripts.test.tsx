// @vitest-environment jsdom

import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectGlobalScripts } from "../src/components/ProjectGlobalScripts";
import type { GlobalScriptOperation } from "../src/editor/globalScriptEdits";
import type { ProjectSnapshot } from "../src/editor/projectFiles";
import { ScriptContext, ScriptDraftBook, type ScriptDraft } from "../src/scriptEditing/drafts";

const directory = "source/PLC/HMI/Scripts";
const changes = [] as const;
const path = (name: string) => `${directory}/${name}.hmi.yml`;
const original = "export function read() { return 1; }";
const edited = "export function read() { return 2; }";

function snapshot(motor: string | null = original): ProjectSnapshot {
  const files: Record<string, string> = {};
  for (const [name, source] of [["Motor", motor], ["Pump", original]] as const) {
    if (source === null) continue;
    files[path(name)] = `ScriptModules:\n  ${name}:\n    ObjectType: HmiScriptModule\n    ScriptFile: ${name}.hmi.js\n`;
    files[`${directory}/${name}.hmi.js`] = source;
  }
  files["bundle.json"] = JSON.stringify({ contents: { resources: Object.keys(files) } });
  files[".editor/project.json"] = JSON.stringify({ baseline: [{ path: path("Pump") }] });
  return {
    name: "Test", recoveryKey: "test",
    files: Object.entries(files).map(([path, text]) => ({
      path, version: "1", readBytes: () => Promise.resolve(new TextEncoder().encode(text)),
    })),
  };
}

describe("global script workspace", () => {
  let host: HTMLDivElement;
  let root: Root;
  let book: ScriptDraftBook;
  const apply = vi.fn<(draft: ScriptDraft) => void>();
  const action = vi.fn<(operation: GlobalScriptOperation) => void>();

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    // Exercise the same controlled text interface through the plain editor in jsdom.
    vi.stubGlobal("ShadowRoot", undefined);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    book = new ScriptDraftBook();
  });
  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  function Workspace({ project }: { project: ProjectSnapshot }) {
    const [selected, select] = useState("");
    return (
      <ScriptContext.Provider value={{
        book, selected, select, busy: false, expanded: "", apply,
        discard: (draft) => book.discard(draft.id), save: vi.fn(), expand: vi.fn(),
      }}>
        <ProjectGlobalScripts snapshot={project} busy={false} changes={changes} onApply={action} />
      </ScriptContext.Provider>
    );
  }
  async function show(project = snapshot()) {
    await act(() => {
      root.render(<Workspace project={project} />);
      return Promise.resolve();
    });
  }
  function button(label: string) {
    return [...host.querySelectorAll("button")].find((item) =>
      (item.querySelector(".module-name")?.textContent ?? item.getAttribute("aria-label") ?? item.textContent.trim()) === label)!;
  }
  function click(label: string) {
    act(() => button(label).click());
  }
  function field(name: string) {
    return host.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
  }
  function source() {
    return host.querySelector<HTMLTextAreaElement>('textarea[aria-label="JavaScript module"]')!;
  }
  function enter(element: HTMLTextAreaElement | HTMLInputElement, text: string) {
    const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    act(() => {
      Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(element, text);
      element.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  it("keeps module text, two uncreated modules, their metadata and errors independent", async () => {
    await show();
    expect(source().value).toBe(original);
    expect(button("Apply script").disabled).toBe(true);
    enter(source(), edited);
    click("New module");
    expect(field("directory").value).toBe(directory);
    click("Create script");
    expect(apply).not.toHaveBeenCalled();
    enter(field("name"), "Drive");
    enter(field("directory"), directory + "/Drive");
    enter(source(), "export const drive = 4;");
    click("New module");
    enter(field("name"), "Signals");
    enter(source(), "export const signals = 2;");
    expect(book.dirty()).toHaveLength(3);
    click("Drive");
    expect(field("directory").value).toBe(directory + "/Drive");
    expect(source().value).toBe("export const drive = 4;");
    click("Create script");
    const submitted = apply.mock.calls[0]![0];
    expect(submitted).toMatchObject({ name: "Drive", directory: directory + "/Drive", target: { kind: "new" } });
    act(() => book.fail(submitted, "Could not write recovery"));
    click("Signals");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(source().value).toBe("export const signals = 2;");
    click("Drive");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Could not write recovery");
    click("Motor");
    expect(source().value).toBe(edited);
    click("Apply script");
    expect(apply.mock.calls[1]![0]).toMatchObject({ text: edited, target: { kind: "global", path: path("Motor") } });
    expect(action).not.toHaveBeenCalled();
  });

  it("allows explicit reconciliation and keeps a removed module available for copying", async () => {
    await show();
    enter(source(), edited);
    const external = "export const external = 1;";
    await show(snapshot(external));
    expect(source().value).toBe(edited);
    expect(host.querySelector("pre")?.textContent).toBe(external);
    expect(button("Apply script").disabled).toBe(true);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    click("Keep my draft");
    expect(button("Apply script").disabled).toBe(true);
    confirm.mockReturnValue(true);
    click("Keep my draft");
    expect(button("Apply script").disabled).toBe(false);
    expect(source().value).toBe(edited);
    await show(snapshot(null));
    expect(source().readOnly).toBe(true);
    expect(source().value).toBe(edited);
    expect(button("Apply script").disabled).toBe(true);
    click("Discard draft");
    expect(button("Motor")).toBeUndefined();
    expect(source().value).toBe(original);
    expect(apply).not.toHaveBeenCalled();
  });

  it("protects references in other drafts and limits deletion to confirmed local modules", async () => {
    await show();
    click("Pump");
    expect(button("Delete script")).toBeUndefined();
    expect(button("Rename function")).toBeDefined();
    enter(source(), edited);
    click("Motor");
    expect(host.textContent).toContain("Apply or discard script drafts first");
    expect(button("Rename function")).toBeUndefined();
    expect(button("Delete script")).toBeUndefined();
    click("Pump");
    click("Discard draft");
    click("Motor");
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    click("Delete script");
    expect(action).not.toHaveBeenCalled();
    confirm.mockReturnValue(true);
    click("Delete script");
    expect(action.mock.calls[0]?.[0]).toEqual({ op: "deleteGlobalScript", path: path("Motor") });
  });
});
