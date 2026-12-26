// @vitest-environment jsdom

import { webcrypto } from "node:crypto";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectWorkspace } from "../src/components/ProjectWorkspace";
import * as native from "../src/editor/nativeProject";
import { planProjectGlobalScriptEdit } from "../src/editor/projectContentEdits";
import { projectEntries, type ProjectSnapshot } from "../src/editor/projectFiles";
import * as recovery from "../src/editor/projectRecovery";
import * as authorship from "../src/editor/projectScripts";
import * as storage from "../src/editor/projectStorage";
import { LanguageChannel } from "../src/scriptEditing/languageChannel";

vi.mock("../src/components/BundleView", () => ({ BundleView: () => null }));

const first = "export function read() { return 1; }";
const second = "export function read() { return 2; }";
const third = "export function read() { return 3; }";

describe("ProjectWorkspace script publication", () => {
  let host: HTMLDivElement;
  let root: Root;
  const save = vi.fn<NonNullable<ProjectSnapshot["save"]>>();
  const dialogs = HTMLDialogElement.prototype;
  const checkFresh = vi.fn<NonNullable<ProjectSnapshot["checkFresh"]>>();
  const originalDialog = Object.getOwnPropertyDescriptors(dialogs);

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("crypto", webcrypto);
    // Exercise the controlled textarea fallback while running real planners and bundle previews.
    vi.stubGlobal("ShadowRoot", undefined);
    // jsdom provides the element but lacks the native modal operations.
    dialogs.showModal = function () { this.open = true; };
    dialogs.close = function () { this.open = false; };
    vi.spyOn(recovery, "readProjectRecovery").mockResolvedValue(null);
    vi.spyOn(recovery, "writeProjectRecovery").mockImplementation((_key, data) =>
      Promise.resolve({ ...data, id: crypto.randomUUID() }));
    vi.spyOn(storage, "downloadProjectZip").mockResolvedValue();
    vi.spyOn(authorship, "recordAuthoredGlobalScript");
    checkFresh.mockReset().mockResolvedValue(null);
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    for (const name of ["showModal", "close"] as const) {
      if (originalDialog[name]) Object.defineProperty(dialogs, name, originalDialog[name]);
      else Reflect.deleteProperty(dialogs, name);
    }
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  function button(label: string) {
    const result = [...host.querySelectorAll("button")].find(entry => entry.textContent.trim() === label);
    if (!result) throw new Error("Missing button " + label + " in " + host.textContent);
    return result;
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

  async function projectWithModule(text: string, extra = false) {
    let entries = projectEntries(await storage.createBrowserProject("Lab"));
    for (const name of extra ? ["Motor", "Signal"] : ["Motor"]) {
      const { edits } = await planProjectGlobalScriptEdit(entries, {
        op: "createGlobalScript", directory: "source/Scripts", name, source: text,
      });
      entries = projectEntries(await storage.browserProjectFromEntries(entries), edits);
    }
    return { ...await storage.browserProjectFromEntries(entries), recoveryKey: "fixture", checkFresh };
  }

  async function open(project: ProjectSnapshot, mode: "web" | "desktop" = "web") {
    if (mode === "desktop") vi.spyOn(native, "createNativeProject").mockResolvedValue(project);
    else vi.spyOn(storage, "createBrowserProject").mockResolvedValue(project);
    const transport = { mode, request: vi.fn().mockResolvedValue({}) };
    act(() => root.render(<ProjectWorkspace transport={transport} onBack={vi.fn()} />));
    if (mode === "web") enter(host.querySelector<HTMLInputElement>('input[name="name"]')!, "Lab");
    await act(() => { button("New project").click(); return Promise.resolve(); });
    await act(() => { button("Global scripts").click(); return Promise.resolve(); });
  }

  async function begin(inPlace = false) {
    const project = await storage.createBrowserProject("Lab");
    await open(inPlace ? { ...project, save } : project);
    enter(host.querySelector<HTMLInputElement>('input[name="name"]')!, "Motor");
    enter(source(), first);
    expect(recovery.writeProjectRecovery).not.toHaveBeenCalled();
  }

  async function submit(label: string, count: number) {
    await act(async () => {
      button(label).click();
      await vi.waitFor(() => expect(recovery.writeProjectRecovery).toHaveBeenCalledTimes(count));
    });
  }

  function delayWrite() {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(recovery.writeProjectRecovery).mockImplementationOnce(async (_key, data) => {
      await pending;
      return { ...data, id: crypto.randomUUID() };
    });
    return () => act(() => { release(); return pending; });
  }

  it.each(["CORE.hmi.js", "CORE.hmi.yml"])("reserves the unlisted %s path without reading its contents", async file => {
    const project = await storage.createBrowserProject("Lab");
    const readBytes = vi.fn(() => Promise.resolve(new TextEncoder().encode("unlisted source")));
    const extra = { path: "source/Scripts/" + file, version: "unlisted", readBytes };
    await open({ ...project, files: [...project.files, extra] });
    enter(host.querySelector<HTMLInputElement>('input[name="name"]')!, "Core");
    enter(source(), first);
    await act(() => { button("Open module").click(); return Promise.resolve(); });
    const menu = host.querySelector('dialog[aria-label="Open module"]')!;
    expect(menu.textContent).toContain("No matching results");
    act(() => menu.querySelector("button")!.click());
    await act(() => { button("Create script").click(); return Promise.resolve(); });
    expect(host.textContent).toContain("already contains");
    expect(source().value).toBe(first);
    expect(readBytes).not.toHaveBeenCalled();
    expect(recovery.writeProjectRecovery).not.toHaveBeenCalled();
  });

  it.each(["web", "desktop"] as const)("keeps %s Create and Apply independent of a failed worker", async mode => {
    const requests = vi.spyOn(LanguageChannel.prototype, "request").mockResolvedValue(undefined);
    const base = await projectWithModule(first);
    const incoming = await projectWithModule(first, true);
    await open(base, mode);
    act(() => button("New module").click());
    const name = () => host.querySelector<HTMLInputElement>('.project-global-scripts__metadata input[name="name"]')!;
    enter(name(), "signal");
    enter(source(), second);
    await act(async () => { await vi.waitFor(() => expect(requests).toHaveBeenCalled()); });
    expect(host.textContent).toContain("Assistance unavailable");
    checkFresh.mockResolvedValueOnce(incoming);
    await act(() => { button("Create script").click(); return Promise.resolve(); });
    expect(host.textContent).toContain("already occupies");
    expect(source().value).toBe(second);
    expect(recovery.writeProjectRecovery).not.toHaveBeenCalled();
    expect(authorship.recordAuthoredGlobalScript).not.toHaveBeenCalled();
    enter(name(), "Available");
    await submit("Create script", 1);
    enter(source(), third);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    act(() => button("Discard draft").click());
    expect(source().value).toContain(second);
    enter(source(), third);
    await submit("Apply script", 2);
    expect(source().value).toContain(third);
    expect(authorship.recordAuthoredGlobalScript).toHaveBeenCalledTimes(2);
  });

  it("promotes a delayed Create once and preserves edits made during both Create and Apply", async () => {
    await begin();
    const releaseCreate = delayWrite();
    await submit("Create script", 1);
    expect(button("Create script").disabled).toBe(true);
    enter(source(), second);
    await releaseCreate();
    expect(source().value).toBe(second);
    expect(host.querySelectorAll('button[title$="/Motor"]')).toHaveLength(1);
    expect(button("Apply script").disabled).toBe(false);
    const releaseApply = delayWrite();
    await submit("Apply script", 2);
    enter(source(), third);
    await releaseApply();
    expect(source().value).toBe(third);
    expect(button("Apply script").disabled).toBe(false);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    act(() => button("Discard draft").click());
    expect(source().value).toContain(second);
    expect(source().value).not.toContain(third);
    expect(button("Apply script").disabled).toBe(true);
    expect(host.textContent).toContain("Script drafts (0)");
  });

  it("refuses a change during planning and requires reconciliation on retry before recording authorship", async () => {
    const base = await projectWithModule(first);
    const incoming = await projectWithModule(second);
    await open(base);
    enter(source(), third);
    checkFresh.mockResolvedValueOnce(null).mockResolvedValueOnce(incoming).mockResolvedValueOnce(incoming);
    await act(async () => {
      button("Apply script").click();
      await vi.waitFor(() => expect(checkFresh).toHaveBeenCalledTimes(2));
    });
    expect(source().value).toBe(third);
    expect(host.textContent).toContain("project changed");
    await act(() => { button("Apply script").click(); return Promise.resolve(); });
    expect(host.querySelector(".project-global-scripts__conflict")?.textContent).toContain(second);
    expect(source().value).toBe(third);
    expect(button("Apply script").disabled).toBe(true);
    expect(recovery.writeProjectRecovery).not.toHaveBeenCalled();
    expect(authorship.recordAuthoredGlobalScript).not.toHaveBeenCalled();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    act(() => button("Keep my draft").click());
    await submit("Apply script", 1);
    expect(authorship.recordAuthoredGlobalScript).toHaveBeenCalledTimes(1);
    expect(source().value).toContain(third);
    expect(button("Apply script").disabled).toBe(true);
  });

  it("rebases an unrelated addition without losing it when applying the active script", async () => {
    const base = await projectWithModule(first);
    const incoming = await projectWithModule(first, true);
    await open(base);
    enter(source(), second);
    checkFresh.mockResolvedValueOnce(incoming);
    await submit("Apply script", 1);
    expect(checkFresh).toHaveBeenCalledTimes(2);
    expect(host.querySelector('button[title$="/Signal"]')).not.toBeNull();
    expect(source().value).toContain(second);
    expect(button("Apply script").disabled).toBe(true);
    expect(authorship.recordAuthoredGlobalScript).toHaveBeenCalledTimes(1);
  });

  it("preserves newer text as a conflict when project undo changes its baseline", async () => {
    await begin();
    await submit("Create script", 1);
    enter(source(), second);
    await submit("Apply script", 2);
    enter(source(), third);
    await submit("Undo", 3);
    expect(host.querySelector(".project-global-scripts__conflict")?.textContent).toContain(first);
    expect(source().value).toBe(third);
    expect(button("Apply script").disabled).toBe(true);
    expect(authorship.recordAuthoredGlobalScript).toHaveBeenCalledTimes(2);
    vi.spyOn(window, "confirm").mockReturnValue(true);
    act(() => button("Discard draft").click());
    expect(source().value).toContain(first);
  });

  it.each([
    ["Download project ZIP", "Apply all and download ZIP"],
    ["Save project", "Apply all and save"],
  ])("stops %s when recovery fails and allows retry", async (destination, action) => {
    await begin(destination === "Save project");
    vi.mocked(recovery.writeProjectRecovery).mockRejectedValueOnce(new Error("Recovery quota exceeded"));
    act(() => button(destination).click());
    await submit(action, 1);
    expect(host.querySelector("dialog")?.textContent).toContain("Recovery quota exceeded");
    expect(storage.downloadProjectZip).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    expect(host.querySelector(".project-unsaved")).toBeNull();
    act(() => button("Return to editing").click());
    expect(source().value).toBe(first);
    expect(host.querySelector<HTMLInputElement>('input[name="name"]')?.value).toBe("Motor");
    await submit("Create script", 2);
    expect(source().value).toContain(first);
    expect(button("Apply script").disabled).toBe(true);
    expect(host.textContent).toContain("Script drafts (0)");
  });
});
