// @vitest-environment jsdom

import { createHash, webcrypto } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProjectWorkspace } from "../src/components/ProjectWorkspace";
import { projectEntries } from "../src/editor/projectFiles";
import * as recovery from "../src/editor/projectRecovery";
import { createBrowserProject } from "../src/editor/projectStorage";
import { projectVciScreen } from "../src/editor/projection";
import type { Bundle } from "../src/generated/types";
import { WebView2Transport, type WebViewLike, type WebViewMessageEvent } from "../src/transport";
import { source, sourceFile, sourcePath, viewPath } from "./projectFolderFixture";

vi.mock("../src/components/ProjectScreenEditor", () => ({ ProjectScreenEditor: () => null }));
vi.mock("../src/components/BundleView", () => ({ BundleView: () => null }));

type Request = {
  id: string;
  method: string;
  params: {
    sessionId?: string; force?: boolean; path?: string; version?: string; dirty?: boolean; drafts?: string[];
    changes?: { path: string; base64: string }[];
  } | null;
};

const manifest = "bundle.json";
const metadata = ".editor/project.json";
const version = (value: string) => createHash("sha256").update(value).digest("hex").toUpperCase();

/** A committed write or accepted reload retires the session even when the response is lost. */
class Desktop implements WebViewLike {
  readonly calls: Request[] = [];
  readonly sessions = new Map<string, Map<string, string>>();
  active = "";
  candidate = "";
  pick: "same" | "other" | "cancel" = "same";
  rejectSave = false;
  rejectAcceptance = false;
  failDirtyReset = false;
  hold: "save" | "acceptReload" | "close" | null = null;
  release?: () => void;
  readFailure: "metadata" | "manifest" | "external" | "screen" | null = null;
  private notify?: (event: WebViewMessageEvent) => void;

  constructor(readonly disk: Map<string, string>) {}

  addEventListener(_type: "message", callback: (event: WebViewMessageEvent) => void) { this.notify = callback; }
  removeEventListener() { delete this.notify; }
  requests(method: string) { return this.calls.filter(call => call.method === "host.editor." + method); }
  ids(method: string) { return this.requests(method).map(call => call.params?.sessionId); }

  private describe(id: string) {
    const files = this.sessions.get(id)!;
    return {
      sessionId: id, recoveryKey: this.pick === "other" ? "other" : "test",
      name: (JSON.parse(files.get(manifest)!) as { name: string }).name,
      files: [...files].map(([path, text]) => ({ path, version: version(text) })),
    };
  }

  private capture() {
    const id = "s" + (this.sessions.size + 1);
    this.sessions.set(id, new Map(this.disk));
    return id;
  }

  postMessage(message: unknown) {
    const request = message as Request;
    this.calls.push(request);
    const { id, params } = request;
    const method = request.method.slice("host.editor.".length);
    const ok = (result: unknown) => this.notify?.({ data: { id, ok: true, result } });
    const fail = (code: string) => this.notify?.({ data: { id, ok: false, error: { code, message: code } } });
    if (method === "dirty") {
      if (params?.dirty === false && this.failDirtyReset) return fail("dirty_reset_failed");
      return ok({});
    }
    if (method === "open") {
      if (this.pick === "cancel") return ok({ project: null });
      this.active = this.capture();
      return ok({ project: this.describe(this.active) });
    }
    const session = params!.sessionId!;
    if (method === "read") {
      if (session !== this.active && session !== this.candidate) return fail("editor_session_unavailable");
      const path = params!.path!;
      if (session === this.active && session !== "s1") {
        if (this.readFailure === "screen") {
          const yaml = source.replace("11 # A", "15 # A");
          this.disk.set(sourceFile, yaml);
          this.disk.set(viewPath, JSON.stringify(projectVciScreen({ sourcePath, source: yaml.slice(1) })));
          this.readFailure = null;
        }
        if (this.readFailure === "external") {
          this.disk.set(manifest, this.disk.get(manifest)!.replace("Edited", "External"));
          this.readFailure = null;
        }
        if (this.readFailure === "metadata" && path === metadata) {
          this.readFailure = null;
          return fail("metadata_read_failed");
        }
        if (this.readFailure === "manifest" && path === manifest) {
          this.readFailure = null;
          return ok({ base64: Buffer.from("{}").toString("base64") });
        }
      }
      const text = this.disk.get(path)!;
      if (version(text) !== params!.version) return fail("project_changed");
      return ok({ base64: Buffer.from(text).toString("base64") });
    }
    if (method === "acceptReload") {
      if (session !== this.candidate) return fail("editor_reload_stale");
      if (this.rejectAcceptance) {
        this.disk.set(metadata, this.disk.get(metadata)! + "\n");
        return fail("editor_reload_stale");
      }
      this.active = session;
    } else {
      if (session !== this.active) return fail("editor_session_unavailable");
      if (method === "close") {
        this.active = "";
        if (this.hold === "close") {
          this.release = () => ok({ closed: true });
          return;
        }
        return ok({ closed: true });
      }
      const prior = this.sessions.get(session)!;
      const changed = [...this.disk].some(([path, text]) => prior.get(path) !== text);
      if (method === "reload") {
        if (!changed) return ok({ project: null });
        this.candidate = this.capture();
        return ok({ project: this.describe(this.candidate) });
      }
      if (method !== "save") return fail("unexpected_request");
      if (this.rejectSave || changed) return fail("project_changed");
      for (const { path, base64 } of params!.changes!) this.disk.set(path, Buffer.from(base64, "base64").toString());
      this.active = this.capture();
    }
    this.candidate = "";
    const project = this.describe(this.active);
    if (this.hold === method) this.release = () => ok({ project });
    else ok({ project });
  }
}

describe("desktop project session recovery", () => {
  let host: Desktop;
  let transport: WebView2Transport;
  let element: HTMLDivElement;
  let root: Root;
  let draft: recovery.StoredProjectRecovery | null;

  beforeEach(async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("crypto", webcrypto);
    vi.stubGlobal("ShadowRoot", undefined);
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
    draft = null;
    vi.spyOn(recovery, "readProjectRecovery").mockImplementation(() => Promise.resolve(draft));
    vi.spyOn(recovery, "writeProjectRecovery").mockImplementation((_key, data, expected) => {
      if (expected !== (draft?.id ?? null)) return Promise.reject(new Error("Newer draft"));
      draft = { ...data, id: crypto.randomUUID() };
      return Promise.resolve(draft);
    });
    vi.spyOn(recovery, "clearProjectRecovery").mockImplementation((_key, expected) => {
      if (draft?.id === expected) draft = null;
      return Promise.resolve();
    });
    const entries = projectEntries(await createBrowserProject("Lab"));
    host = new Desktop(new Map(await Promise.all(entries.map(async file => [file.path, await file.read()] as const))));
    const header = JSON.parse(host.disk.get(manifest)!) as Bundle;
    header.contents.screens = [viewPath];
    header.contents.sources = [sourceFile];
    host.disk.set(manifest, JSON.stringify(header));
    host.disk.set(sourceFile, source);
    host.disk.set(viewPath, JSON.stringify(projectVciScreen({ sourcePath, source: source.slice(1) })));
    transport = new WebView2Transport(host);
    element = document.createElement("div");
    document.body.append(element);
    root = createRoot(element);
    act(() => root.render(<ProjectWorkspace transport={transport} onBack={vi.fn()} />));
    await click("Open project");
    await rename("Edited");
  });

  afterEach(() => {
    act(() => root.unmount());
    transport.dispose();
    element.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function button(label: string) {
    const found = [...element.querySelectorAll("button")].find(node => node.textContent.trim() === label);
    if (!found) throw new Error("Missing " + label + " in " + element.textContent);
    return found;
  }

  async function settle() {
    const deadline = Date.now() + 3000;
    do {
      await act(async () => { await delay(1); });
      if (!element.textContent.includes("Working…")) return;
    } while (Date.now() < deadline);
    throw new Error("Workspace remained busy: " + element.textContent);
  }

  async function click(label: string) {
    act(() => button(label).click());
    await settle();
  }

  async function rename(value: string) {
    element.querySelector<HTMLInputElement>('.project-name-settings input[name="name"]')!.value = value;
    await click("Apply name");
    expect(element.querySelector("h2")?.textContent).toBe(value);
  }

  async function tick(milliseconds = 750) {
    await act(async () => { await vi.advanceTimersByTimeAsync(milliseconds); });
  }

  it("keeps a rejected draft on the current session until a successful retry", async () => {
    host.rejectSave = true;
    const expected = draft;
    await click("Save project");
    expect(element.textContent).toContain("project_changed");
    expect(element.textContent).toContain("Unsaved changes");
    expect(draft).toBe(expected);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await click("Close project");
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("unsaved changes"));
    expect(host.ids("close")).toEqual([]);
    host.rejectSave = false;
    await click("Save project");
    expect(host.ids("save")).toEqual(["s1", "s1"]);
    expect(draft).toBeNull();
    await click("Close project");
    expect(host.ids("close")).toEqual(["s2"]);
  });

  it.each(["metadata", "manifest", "external"] as const)(
    "keeps the acknowledged session after a %s preview failure", async failure => {
      host.readFailure = failure;
      await click("Save project");
      expect(element.textContent).toContain("Project saved.");
      expect(element.textContent).not.toContain("Unsaved changes");
      expect(button("Save project").disabled).toBe(true);
      expect(button("Undo").disabled).toBe(true);
      await click("Refresh preview");
      expect(host.requests("reload").at(-1)?.params).toEqual({ sessionId: "s2", force: true });
      expect(element.querySelector("h2")?.textContent).toBe(failure === "external" ? "External" : "Edited");
      expect(button("Save project").disabled).toBe(false);
      await tick();
      await click("Close project");
      expect(host.ids("close")).toEqual([failure === "external" ? "s3" : "s2"]);
      expect(host.ids("save")).toEqual(["s1"]);
      expect(host.calls.slice(host.calls.indexOf(host.requests("save")[0]!) + 1)
        .some(call => call.params?.sessionId === "s1")).toBe(false);
    },
  );

  it("adopts a delayed reload acknowledgement before reading its metadata", async () => {
    host.disk.set(metadata, host.disk.get(metadata)! + "\n");
    host.hold = "acceptReload";
    host.readFailure = "metadata";
    await tick();
    expect(host.ids("acceptReload")).toEqual(["s2"]);
    expect(button("Save project").disabled).toBe(true);
    act(() => host.release!());
    await settle();
    expect(button("Undo").disabled).toBe(true);
    await click("Refresh preview");
    expect(host.ids("reload")).toEqual(["s1", "s2"]);
    expect(element.textContent).toContain("Unsaved changes");
    await click("Save project");
    expect(host.ids("save")).toEqual(["s2"]);
    await click("Close project");
    expect(host.ids("close")).toEqual(["s3"]);
  });

  it("can refresh when a changed screen invalidates the acknowledged view before the first read", async () => {
    host.readFailure = "screen";
    await click("Save project");
    await click("Refresh preview");
    expect(host.ids("acceptReload")).toEqual(["s3"]);
    expect(button("Save project").disabled).toBe(false);
    expect(host.ids("save")).toEqual(["s1"]);
  });

  it("keeps the accepted baseline under an overlay through a second disk edit", async () => {
    host.disk.set(metadata, host.disk.get(metadata)! + "\n");
    await tick();
    await settle();
    expect(host.active).toBe("s2");
    host.disk.set(manifest, host.disk.get(manifest)!.replace("Lab", "External"));
    await tick();
    await settle();
    expect(element.textContent).toContain("Resolve changes on disk");
    expect(host.ids("save")).toEqual([]);
  });

  it("preserves pending edits for review if the accepted screen changed before its first preview", async () => {
    host.disk.set(metadata, host.disk.get(metadata)! + "\n");
    host.readFailure = "screen";
    await tick();
    await settle();
    const pending = draft;
    await click("Refresh preview");
    expect(draft).toBe(pending);
    await click("Reopen project");
    expect(element.textContent).toContain("changed after the recovery copy");
    expect(button("Save project").disabled).toBe(true);
    expect(draft).toBe(pending);
    expect(host.ids("save")).toEqual([]);
  });

  async function loseSaveResponse() {
    host.hold = "save";
    act(() => button("Save project").click());
    await tick(120_001);
    await settle();
  }

  it("freezes an uncertain save without sending anything to the retired session", async () => {
    await loseSaveResponse();
    expect(host.active).toBe("s2");
    expect(draft).not.toBeNull();
    expect(button("Save project").disabled).toBe(true);
    expect(button("Reopen project").disabled).toBe(false);
    await tick();
    expect(host.ids("reload")).toEqual([]);
    expect(host.ids("save")).toEqual(["s1"]);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    await click("Close project");
    expect(confirm).toHaveBeenCalledOnce();
    expect(host.ids("close")).toEqual([]);
    expect(draft).not.toBeNull();
  });

  it.each(["base", "intended", "third"] as const)("reopens a lost save against the %s version", async state => {
    const before = draft;
    await loseSaveResponse();
    if (state === "base") host.disk.set(manifest, host.sessions.get("s1")!.get(manifest)!);
    if (state === "third") host.disk.set(manifest, host.disk.get(manifest)!.replace("Edited", "Third"));
    await click("Reopen project");
    expect(host.active).toBe("s3");
    act(() => host.release!());
    await tick();
    expect(host.ids("save")).toEqual(["s1"]);
    expect(host.ids("reload")).not.toContain("s1");
    if (state === "base") {
      expect(draft).toBe(before);
      await click("Restore draft");
      expect(element.querySelector("h2")?.textContent).toBe("Edited");
      expect(element.textContent).toContain("Unsaved changes");
    } else if (state === "intended") {
      expect(element.textContent).toContain("Project saved.");
      expect(draft).toBeNull();
      expect(button("Save project").disabled).toBe(false);
      await click("Close project");
      expect(host.ids("close")).toEqual(["s3"]);
    } else {
      expect(element.textContent).toContain("changed after the recovery copy");
      expect(draft).toBe(before);
      expect(button("Save project").disabled).toBe(true);
      expect(element.textContent).not.toContain("Restore draft");
    }
  });

  it("keeps the original draft and stays frozen on canceled and wrong-folder reopen", async () => {
    const before = draft;
    await loseSaveResponse();
    for (const pick of ["cancel", "other"] as const) {
      host.pick = pick;
      await click("Reopen project");
      expect(button("Save project").disabled).toBe(true);
      expect(draft).toBe(before);
    }
    expect(element.textContent).toContain("same project");
    expect(host.ids("read")).not.toContain("s3");
    host.pick = "same";
    await click("Reopen project");
    expect(draft).toBeNull();
    expect(host.ids("save")).toEqual(["s1"]);
  });

  it("reacquires the same folder to close an uncertain session without dropping its draft", async () => {
    await loseSaveResponse();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const pending = draft;
    await click("Close project");
    expect(host.ids("close")).toEqual(["s3"]);
    expect(host.active).toBe("");
    expect(draft).toBe(pending);
  });

  it("stops polling when a close is committed but its reply never arrives", async () => {
    host.hold = "close";
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const pending = draft;
    act(() => button("Close project").click());
    await tick(10_001);
    await settle();
    expect(host.active).toBe("");
    await tick();
    expect(host.ids("reload")).toEqual([]);
    await click("Reopen project");
    act(() => host.release!());
    expect(draft).toBe(pending);
    await click("Restore draft");
    await click("Save project");
    expect(host.ids("save")).toEqual(["s2"]);
  });

  it("protects the durable draft if a stale reload also fails to restore its recovery record", async () => {
    const original = draft!;
    const write = vi.mocked(recovery.writeProjectRecovery);
    write.mockImplementationOnce(write.getMockImplementation()!).mockRejectedValueOnce(new Error("Cannot restore recovery"));
    host.rejectAcceptance = true;
    host.disk.set(metadata, host.disk.get(metadata)! + "\n");
    await tick();
    await settle();
    expect(element.textContent).toContain("Cannot restore recovery");
    expect(draft!.id).not.toBe(original.id);
    expect(draft!.changes).toEqual(original.changes);
    const pending = draft;
    expect(button("Save project").disabled).toBe(true);
    await tick();
    expect(host.ids("reload")).toEqual(["s1"]);
    await click("Reopen project");
    expect(element.textContent).toContain("changed after the recovery copy");
    expect(draft).toBe(pending);
    expect(host.ids("save")).toEqual([]);
  });

  it("recovers the rebased draft when the reload acceptance response is lost", async () => {
    host.disk.set(metadata, host.disk.get(metadata)! + "\n");
    host.hold = "acceptReload";
    await tick();
    expect(host.active).toBe("s2");
    const rebased = draft;
    await tick(10_001);
    await settle();
    expect(button("Save project").disabled).toBe(true);
    await tick();
    expect(host.ids("reload")).toEqual(["s1"]);
    expect(draft).toBe(rebased);
    await click("Reopen project");
    act(() => host.release!());
    await click("Restore draft");
    expect(element.querySelector("h2")?.textContent).toBe("Edited");
    expect(host.ids("save")).toEqual([]);
    await click("Save project");
    expect(host.ids("save")).toEqual(["s3"]);
  });

  it.each([false, true])("rechecks an available draft against a third version (lost second reply %s)", async lost => {
    await loseSaveResponse();
    host.disk.set(manifest, host.sessions.get("s1")!.get(manifest)!);
    host.readFailure = "metadata";
    await click("Reopen project");
    host.disk.set(manifest, host.disk.get(manifest)!.replace("Lab", "Third"));
    if (lost) {
      host.hold = "acceptReload";
      await act(async () => { button("Refresh preview").click(); await delay(1); });
      await tick(10_001);
      await settle();
      expect(element.textContent).not.toContain("Restore draft");
      await click("Reopen project");
    } else await click("Refresh preview");
    expect(element.textContent).toContain("changed after the recovery copy");
    expect(element.textContent).not.toContain("Restore draft");
    expect(button("Save project").disabled).toBe(true);
    expect(draft).not.toBeNull();
  });

  async function failCleanup() {
    vi.mocked(recovery.clearProjectRecovery).mockRejectedValueOnce(new Error("Storage unavailable"));
    await click("Save project");
    expect(element.textContent).toContain("Project saved.");
    expect(button("Retry cleanup").disabled).toBe(false);
    expect(draft).not.toBeNull();
  }

  it("retries cleanup with the exact ID without repeating a write or clearing a newer draft", async () => {
    const saved = draft!;
    await failCleanup();
    const newer = { ...saved, id: "another-window" };
    draft = newer;
    await click("Retry cleanup");
    expect(draft).toBe(newer);
    expect(recovery.clearProjectRecovery).toHaveBeenLastCalledWith("test", saved.id);
    expect(host.ids("save")).toEqual(["s1"]);
    expect(host.requests("dirty").filter(call => call.params?.dirty === false)).toHaveLength(1);
  });

  it.each([true, false])("creates recovery for a new edit after failed cleanup (explicit retry %s)", async retry => {
    const savedId = draft!.id;
    await failCleanup();
    if (retry) await click("Retry cleanup");
    await rename("Next");
    expect(draft!.id).not.toBe(savedId);
    expect(element.textContent).not.toContain("Retry cleanup");
    expect(host.requests("dirty").at(-1)?.params?.dirty).toBe(true);
    await click("Undo");
    expect(element.querySelector("h2")?.textContent).toBe("Edited");
    expect(draft).toBeNull();
    await rename("Retry");
    host.disk.set(metadata, host.disk.get(metadata)! + "\n");
    await click("Save project");
    expect(host.ids("save")).toEqual(["s1", "s2"]);
    expect(element.textContent).toContain("project_changed");
    expect(draft).not.toBeNull();
  });

  it("retries native close protection independently of recovery storage", async () => {
    host.failDirtyReset = true;
    await click("Save project");
    expect(element.textContent).toContain("Project saved.");
    expect(draft).toBeNull();
    expect(element.textContent).toContain("close warning");
    host.failDirtyReset = false;
    await click("Retry cleanup");
    expect(host.requests("dirty").filter(call => call.params?.dirty === false)).toHaveLength(2);
    expect(recovery.clearProjectRecovery).toHaveBeenCalledOnce();
    expect(element.textContent).not.toContain("Retry cleanup");
  });

  it("preserves unapplied script drafts and their native warning during recovery cleanup", async () => {
    await failCleanup();
    await click("Global scripts");
    const field = element.querySelector<HTMLInputElement>('input[name="name"]')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "Unsaved");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(element.textContent).toContain("Script drafts (1)");
    expect(host.requests("dirty").at(-1)?.params?.drafts).toHaveLength(1);
    await click("Retry cleanup");
    expect(draft).toBeNull();
    expect(field.value).toBe("Unsaved");
    expect(host.requests("dirty").at(-1)?.params?.drafts).toHaveLength(1);
  });

  it("does not leave an obsolete recovery ID if the native warning fails while undoing", async () => {
    host.failDirtyReset = true;
    await click("Undo");
    expect(element.querySelector("h2")?.textContent).toBe("Lab");
    expect(draft).toBeNull();
    host.failDirtyReset = false;
    await rename("After undo");
    expect(draft).not.toBeNull();
    expect(element.textContent).not.toContain("Retry cleanup");
  });

  it("keeps a failed cleanup visible across restart without offering an already saved draft", async () => {
    await failCleanup();
    await click("Close project");
    vi.mocked(recovery.clearProjectRecovery).mockRejectedValueOnce(new Error("Storage unavailable"));
    await click("Open project");
    expect(element.textContent).not.toContain("Restore draft");
    await click("Retry cleanup");
    expect(draft).toBeNull();
    expect(host.ids("save")).toEqual(["s1"]);
  });

  it("retains a pending cleanup ID across a later lost save response", async () => {
    await failCleanup();
    await loseSaveResponse();
    await click("Reopen project");
    await rename("Next");
    expect(element.textContent).not.toContain("Newer draft");
  });

  it("retires the closed session even if resetting the warning fails", async () => {
    host.failDirtyReset = true;
    await click("Save project");
    await click("Close project");
    expect(host.active).toBe("");
    expect(element.textContent).not.toContain("Save project");
    host.failDirtyReset = false;
    await click("Retry cleanup");
    await tick();
    expect(host.ids("close")).toEqual(["s2"]);
    expect(host.ids("reload")).toEqual([]);
  });
});
