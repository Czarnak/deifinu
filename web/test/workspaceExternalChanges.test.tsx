// @vitest-environment jsdom

import { Blob, File } from "node:buffer";
import { webcrypto } from "node:crypto";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as bundle from "../src/bundle";
import { entriesFromArchive } from "../src/bundle/fromArchive";
import type { ProjectScreenEditor } from "../src/components/ProjectScreenEditor";
import { ProjectWorkspace } from "../src/components/ProjectWorkspace";
import { pickNativeProject } from "../src/editor/nativeProject";
import { planProjectGlobalScriptEdit } from "../src/editor/projectContentEdits";
import { projectEntries, projectVersion } from "../src/editor/projectFiles";
import * as recovery from "../src/editor/projectRecovery";
import * as storage from "../src/editor/projectStorage";
import { createProjectZip } from "../src/editor/projectZip";
import { projectVciScreen } from "../src/editor/projection";
import type { Bundle } from "../src/generated/types";
import { folderFixture, source, sourceFile, sourcePath, viewPath } from "./projectFolderFixture";

// Drive the real workspace, screen planner, preview, review form and persistence adapters.
// Only the screen editor is replaced by buttons that issue the corresponding commands.
vi.mock("../src/components/ProjectScreenEditor", () => ({
  ProjectScreenEditor({ bundle, onEdit }: ComponentProps<typeof ProjectScreenEditor>) {
    const screen = bundle.screens[0]!;
    const items = screen.root.children[0]!.children;
    return <>
      <output>{items.map(item => item.name + "=" + item.geometry?.x).join(", ")}</output>
      <button onClick={() => onEdit({ screen, viewPath }, [{ op: "renameItem", item: "A", name: "X" }])}>Rename A</button>
      <button onClick={() => onEdit({ screen, viewPath }, [{ op: "moveItem", item: "B", left: 37 }])}>Move B</button>
    </>;
  },
}));

const modulePath = "source/Screens/Demo.screen.VirtualTriggerModule.hmi.js";
const initialScript = "\ufeffexport function B_Read() { return 0; }\r\n";

function packageFiles(name: string) {
  const yaml = source.replace(" A:", ` ${name}:`);
  const module = name === "Y" || name === "Z" ? initialScript.replace("0", `Screen.Items("${name}").Left`) : initialScript;
  const view = projectVciScreen({ sourcePath, source: yaml.slice(1), companions: { triggerModule: true } });
  return { [sourceFile]: yaml, [modulePath]: module, [viewPath]: JSON.stringify(view) + "\n" };
}

function desktopHost(disk: Map<string, string>) {
  const sessions = new Map<string, Map<string, string>>();
  async function snapshot() {
    const sessionId = "session-" + sessions.size;
    sessions.set(sessionId, new Map(disk));
    const files = await Promise.all([...disk].map(async ([path, value]) => ({
      path, version: await projectVersion(new TextEncoder().encode(value)),
    })));
    return { project: { name: "Demo", recoveryKey: "test", sessionId, files } };
  }
  return vi.fn().mockImplementation(async (method: string, params: {
    sessionId: string; path: string; changes: { path: string; base64: string }[];
  }) => {
    if (method === "host.editor.setLiveLink") return { state: "on" };
    if (method === "host.editor.read") {
      return { base64: Buffer.from(sessions.get(params.sessionId)!.get(params.path)!).toString("base64") };
    }
    if (method === "host.editor.save") {
      for (const { path, base64 } of params.changes) disk.set(path, Buffer.from(base64, "base64").toString());
    }
    if (method === "host.editor.reload" && [...disk].every(([key, text]) => sessions.get(params.sessionId)?.get(key) === text)) {
      return { project: null };
    }
    if (["host.editor.open", "host.editor.save", "host.editor.reload", "host.editor.acceptReload"].includes(method)) {
      return snapshot();
    }
    return {};
  });
}

describe("ProjectWorkspace concurrent edits", () => {
  let host: HTMLDivElement;
  let root: Root;
  let folder: ReturnType<typeof folderFixture>;
  let request: ReturnType<typeof desktopHost>;

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("crypto", webcrypto);
    vi.stubGlobal("File", File);
    vi.stubGlobal("Blob", Blob);
    vi.stubGlobal("ShadowRoot", undefined);
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    vi.spyOn(recovery, "directoryRecoveryKey").mockResolvedValue("test");
    vi.spyOn(recovery, "readProjectRecovery").mockResolvedValue(null);
    vi.spyOn(recovery, "clearProjectRecovery").mockResolvedValue();
    vi.spyOn(recovery, "writeProjectRecovery").mockImplementation((_key, data) =>
      Promise.resolve({ ...data, id: crypto.randomUUID() }));
    const blank = await storage.createBrowserProject("Demo");
    const { edits } = await planProjectGlobalScriptEdit(projectEntries(blank), {
      op: "createGlobalScript", directory: "source/Scripts", name: "Probe", source: "export function read() {}",
    });
    const disk = new Map(await Promise.all(projectEntries(blank, edits).map(async entry => [entry.path, await entry.read()] as const)));
    const manifest = JSON.parse(disk.get("bundle.json")!) as Bundle;
    manifest.contents.screens = [viewPath];
    manifest.contents.sources = [...manifest.contents.sources ?? [], sourceFile, modulePath];
    disk.set("bundle.json", JSON.stringify(manifest));
    folder = folderFixture(disk);
    writePackage("A");
    request = desktopHost(disk);
    vi.stubGlobal("showDirectoryPicker", () => Promise.resolve(folder.root));
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function writePackage(name: string) {
    for (const [path, content] of Object.entries(packageFiles(name))) folder.onDisk.set(path, content);
  }

  function button(label: string) {
    const match = [...host.querySelectorAll("button")].find(entry => entry.textContent.trim() === label);
    if (!match) throw new Error("Missing " + label + " in " + host.textContent);
    return match;
  }

  async function click(label: string) {
    await act(() => { button(label).click(); return Promise.resolve(); });
    await settle();
  }

  async function settle(ready: () => boolean = () => true) {
    // Let asynchronous Web Crypto digests and the resulting React updates finish.
    const deadline = performance.now() + 3000;
    do {
      await act(() => new Promise<void>(resolve => setTimeout(resolve, 1)));
      const close = [...host.querySelectorAll("button")].find(entry => entry.textContent.trim() === "Close project");
      if (close && !close.disabled && ready()) return;
    } while (performance.now() < deadline);
    throw new Error("Workspace remained busy: " + host.textContent);
  }

  it.each(["preview", "dirty acknowledgement"])("discards a live edit that expires during %s", async delay => {
    let receive: ((value: unknown) => void) | undefined;
    const subscribe = (method: string, listener: (value: unknown) => void) => {
      if (method === "host.editor.liveBatch") receive = listener;
      return () => { receive = undefined; };
    };
    act(() => root.render(<ProjectWorkspace transport={{ mode: "desktop", request, subscribe }} onBack={vi.fn()} />));
    await click("Open project");
    await click("Enable live link");
    const now = Date.now;
    const expiresAt = now() + 35_000;
    const expire = () => {
      vi.spyOn(Date, "now").mockImplementation(() => now() + 36_000);
    };
    if (delay === "preview") {
      const read = bundle.readBundle;
      vi.spyOn(bundle, "readBundle").mockImplementationOnce(async (...args) => {
        const result = await read(...args);
        expire();
        return result;
      });
    } else {
      const send = request.getMockImplementation()!;
      request.mockImplementation(async (method: string, params: unknown) => {
        const result: unknown = await send(method, params);
        if (method === "host.editor.dirty") expire();
        return result;
      });
    }
    const batch = { screen: sourcePath, operations: [{ op: "moveItem", item: "B", left: 37 }] };
    act(() => receive!({ id: "batch", sessionId: "session-0", dryRun: false, batch, expiresAt }));
    await settle(() => request.mock.calls.some(([method]) => method === "host.editor.liveLinkResult"));
    if (delay === "dirty acknowledgement") {
      expect(request).toHaveBeenCalledWith("host.editor.dirty", { dirty: true });
      expect(request).toHaveBeenCalledWith("host.editor.dirty", { dirty: false });
    }
    const replies = request.mock.calls.filter(([method]) => method === "host.editor.liveLinkResult");
    expect(replies).toMatchObject([["host.editor.liveLinkResult", {
      id: "batch", sessionId: "session-0",
      result: { ok: false, diagnostics: [{ code: "live_request_expired" }] },
    }]]);
    expect(recovery.writeProjectRecovery).not.toHaveBeenCalled();
    expect(host.textContent).toContain("B=21");
  });

  async function open(mode: "desktop" | "web", moveFirst = false) {
    act(() => root.render(<ProjectWorkspace transport={{ mode, request }} onBack={vi.fn()} />));
    await click(mode === "web" ? "Open project for in-place saving" : "Open project");
    if (moveFirst) await click("Move B");
    await click("Rename A");
    expect(host.textContent).toContain(moveFirst ? "X=11, B=37" : "X=11, B=21");
  }

  async function review(mode: "desktop" | "web", staleView = false) {
    writePackage("Y");
    if (staleView) folder.onDisk.set(viewPath, packageFiles("A")[viewPath]);
    if (mode === "desktop") {
      await act(async () => { await vi.advanceTimersByTimeAsync(750); });
      // The watcher awaits the host scan before marking the workspace busy.
      // An enabled Close button alone can still mean the scan is in flight.
      await settle(() => Boolean(host.querySelector("#agent-conflict-heading")));
      expect(request).toHaveBeenCalledWith("host.editor.reload", { sessionId: "session-0" });
    } else {
      // Browser folder refresh happens on a script operation. Ordinary Save only checks for stale files.
      await click("Global scripts");
      host.querySelector<HTMLInputElement>('input[name="to"]')!.value = "changed";
      await click("Rename function");
    }
    expect(host.textContent).toContain("Resolve changes on disk");
    expect(host.textContent).toContain("discards all disk edits");
    expect(host.textContent).toContain("discards all your edits");
    expect(button("Save project").disabled).toBe(true);
    expect(button("Undo").disabled).toBe(true);
  }

  async function choose(choice: "local" | "external") {
    act(() => host.querySelector<HTMLInputElement>(`input[value="${choice}"]`)!.click());
    await click("Apply choices");
  }

  it("offers a ZIP with the draft when the current browser write cannot be recovered", async () => {
    await open("web");
    const external = packageFiles("Y")[sourceFile];
    folder.step.mockImplementation((phase, path) => {
      if (phase === "closed" && path === sourceFile) {
        folder.onDisk.set(path, external);
        throw new Error("storage failure");
      }
    });
    await click("Save project");
    expect(host.textContent).toContain(sourceFile);
    expect(host.textContent).toContain("Reopen the project");
    expect(host.textContent).toContain("X=11, B=21");
    const download = vi.spyOn(storage, "downloadProjectZip").mockResolvedValue();
    expect(button("Download project ZIP").disabled).toBe(false);
    await click("Download project ZIP");
    const [snapshot, changes] = download.mock.calls[0]!;
    const archive = await createProjectZip(projectEntries(snapshot, changes));
    const files = await entriesFromArchive(archive);
    expect(await files.find(entry => entry.path === sourceFile)?.read()).toContain("X:");
    expect(folder.onDisk.get(sourceFile)).toBe(external);
  });

  it("does not publish a refused live batch or insert an undo step", async () => {
    let receive!: (params: unknown) => void;
    const subscribe = (method: string, handler: typeof receive) => {
      if (method === "host.editor.liveBatch") receive = handler;
      return () => undefined;
    };
    const original = new Map(folder.onDisk);
    act(() => root.render(<ProjectWorkspace transport={{ mode: "desktop", request, subscribe }} onBack={vi.fn()} />));
    await click("Open project");
    await click("Enable live link");
    async function batch(id: string, operations: object[], ok: boolean) {
      act(() => receive({ id, sessionId: "session-0", expiresAt: Date.now() + 60_000,
        batch: { screen: "Demo", operations }, dryRun: false }));
      await settle();
      const reply = request.mock.calls.findLast(([method]) => method === "host.editor.liveLinkResult");
      expect(reply?.[1]).toMatchObject({
        id, sessionId: "session-0",
        result: ok ? { ok } : { ok, changed: [], diagnostics: [{ code: "item_not_found" }] },
      });
    }

    await batch("move", [{ op: "moveItem", item: "B", left: 37 }], true);
    expect(host.textContent).toContain("A=11, B=37");
    expect(button("Undo").disabled).toBe(false);
    expect(recovery.writeProjectRecovery).toHaveBeenCalledTimes(1);
    await batch("refused", [
      { op: "moveItem", item: "A", left: 60 },
      { op: "moveItem", item: "Missing", left: 61 },
    ], false);
    expect(host.textContent).toContain("A=11, B=37");
    expect(recovery.writeProjectRecovery).toHaveBeenCalledTimes(1);
    await click("Undo");
    expect(host.textContent).toContain("A=11, B=21");
    expect(button("Undo").disabled).toBe(true);
    expect(folder.onDisk).toEqual(original);
  });

  describe.each(["desktop", "web"] as const)("%s", mode => {
    it.each(["local", "external"] as const)("rechecks before accepting %s and saves the chosen package", async choice => {
      await open(mode);
      await review(mode);
      writePackage("Z");
      await choose(choice);
      expect(host.textContent).toContain("files changed again");
      expect(button("Save project").disabled).toBe(true);
      expect(host.querySelector('input[type="radio"]:checked')).toBeNull();
      expect(folder.write).not.toHaveBeenCalled();
      await choose(choice);
      expect(host.textContent).not.toContain("Resolve changes on disk");
      if (mode === "web") await click("Edit screens");
      else expect(request).toHaveBeenCalledWith("host.editor.acceptReload", { sessionId: "session-3" });
      const name = choice === "local" ? "X" : "Z";
      expect(host.textContent).toContain(`${name}=11, B=21`);
      await click("Save project");
      expect(host.textContent).toContain("Project saved.");
      expect(button("Undo").disabled).toBe(true);
      const reopened = (await (mode === "web" ? storage.pickBrowserProject() : pickNativeProject({ mode, request })))!;
      for (const [path, value] of Object.entries(packageFiles(name))) {
        expect(Buffer.from(await reopened.files.find(file => file.path === path)!.readBytes())).toEqual(Buffer.from(value));
      }
    });

    it.each(["before", "after"])("can undo the later B edit %s Save but stops at the rejected rename", async when => {
      await open(mode);
      await click("Move B");
      await review(mode);
      await choose("local");
      if (mode === "web") await click("Edit screens");
      expect(host.textContent).toContain("X=11, B=37");
      if (when === "after") await click("Save project");
      expect(button("Undo").disabled).toBe(false);
      await click("Undo");
      expect(host.textContent).toContain("X=11, B=21");
      expect(button("Undo").disabled).toBe(true);
      await click("Save project");
      expect(button("Undo").disabled).toBe(true);
      expect(folder.onDisk.get(sourceFile)).toBe(packageFiles("X")[sourceFile]);
      expect(folder.onDisk.get(modulePath)).toBe(initialScript);
    });

    it("does not revive an earlier B edit after discarding the local package", async () => {
      await open(mode, true);
      await review(mode);
      await choose("external");
      if (mode === "web") await click("Edit screens");
      expect(host.textContent).toContain("Y=11, B=21");
      expect(button("Undo").disabled).toBe(true);
      await click("Save project");
      expect(button("Undo").disabled).toBe(true);
      expect(folder.onDisk.get(sourceFile)).toBe(packageFiles("Y")[sourceFile]);
    });

    it("cannot undo just the repaired disk view back to a rejected name", async () => {
      await open(mode);
      await review(mode, true);
      await choose("external");
      if (mode === "web") await click("Edit screens");
      expect(host.textContent).toContain("Y=11, B=21");
      expect(button("Undo").disabled).toBe(true);
      await click("Save project");
      expect(button("Undo").disabled).toBe(true);
      expect(folder.onDisk.get(viewPath)).toBe(packageFiles("Y")[viewPath]);
    });
  });

  it("refuses stale browser Save and recovers the local draft in a ZIP without touching the folder", async () => {
    await open("web");
    writePackage("Y");
    await click("Save project");
    expect(host.textContent).toContain("changed on disk");
    expect(host.textContent).not.toContain("Resolve changes on disk");
    const download = vi.spyOn(storage, "downloadProjectZip").mockResolvedValue();
    await click("Download project ZIP");
    const [snapshot, changes] = download.mock.calls[0]!;
    const archive = await createProjectZip(projectEntries(snapshot, changes));
    const opened = await storage.browserProjectFromEntries(await entriesFromArchive(archive));
    expect(Buffer.from(await opened.files.find(file => file.path === sourceFile)!.readBytes()))
      .toEqual(Buffer.from(packageFiles("X")[sourceFile]));
    expect(folder.write).not.toHaveBeenCalled();
    expect(folder.onDisk.get(sourceFile)).toBe(packageFiles("Y")[sourceFile]);
  });

  it.each([false, true])("allows browser ZIP after raced draft recovery (unapplied script %s)", async script => {
    await open("web");
    if (script) {
      writePackage("Y");
      await click("Global scripts");
      const field = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="JavaScript module"]')!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "export function read() { return 45; }");
        field.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await click("Apply script");
      expect(host.textContent).toContain("Script drafts (1)");
    } else await review("web");
    vi.mocked(recovery.writeProjectRecovery).mockImplementationOnce((_key, data) => {
      writePackage("Z");
      return Promise.resolve({ ...data, id: "rebased" });
    }).mockRejectedValueOnce(new Error("Cannot restore recovery"));
    await choose("local");
    expect(button("Save project").disabled).toBe(true);
    const download = vi.spyOn(storage, "downloadProjectZip").mockResolvedValue();
    expect(button("Download project ZIP").disabled).toBe(false);
    await click("Download project ZIP");
    const [snapshot, changes] = download.mock.calls[0]!;
    const local = projectEntries(snapshot, changes).find(entry => entry.path === sourceFile)!;
    expect(await local.read()).toBe(packageFiles("X")[sourceFile].slice(1));
    if (script) {
      expect(host.textContent).toContain("only applied changes");
      expect(host.textContent).toContain("Script drafts (1)");
      const module = projectEntries(snapshot, changes).find(entry => entry.path.endsWith("Probe.hmi.js"))!;
      expect(await module.read()).not.toContain("45");
    }
    await click("Reopen project");
    expect(host.textContent).toContain("changed after the recovery copy");
    expect(request).not.toHaveBeenCalled();
    expect(folder.write).not.toHaveBeenCalled();
    expect(folder.onDisk.get(sourceFile)).toBe(packageFiles("Z")[sourceFile]);
    if (!script) {
      await act(() => { button("Close project").click(); return Promise.resolve(); });
      expect(button("Open project for in-place saving").disabled).toBe(false);
    }
  });
});
