// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { OpenedBundle } from "../src/bundle";
import type { Answer, ScriptAssistance } from "../src/language/contracts";
import { LanguageHost, useLanguage } from "../src/scriptEditing/LanguageTools";
import { LanguageSession } from "../src/scriptEditing/languageSession";
import { initialDraft, ScriptDraftBook } from "../src/scriptEditing/scriptDrafts";

it("keeps the applied Tools selectable in Open module from both a colliding Core draft and its caller", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const directory = "source/A/Scripts";
  const path = directory + "/Core.hmi.yml";
  const files = {
    [path]: "ScriptModules:\n  Tools:\n    ObjectType: HmiScriptModule\n    ScriptFile: Core.hmi.js",
    [directory + "/Core.hmi.js"]: "export function original() {}",
    [directory + "/Caller.hmi.js"]: 'import * as t from "Tools"; t.original();',
  };
  const bundle = { manifest: { source: {}, contents: { resources: Object.keys(files) } },
    entries: new Map(Object.entries(files).map(([path, text]) => [path, { path, read: () => Promise.resolve(text) }])),
    screens: [], tagTables: [], sourceDiagnostics: [] } as unknown as OpenedBundle;
  const book = new ScriptDraftBook();
  const session = new LanguageSession(book);
  const seed = { label: "Core", name: "Core", directory, source: "", version: "", readOnly: false };
  const core = book.open({ ...seed, target: { kind: "new", key: "new:1" } });
  book.change(core.id, { text: "export function pending() {}" });
  const caller = book.open({ ...seed, label: "Caller", name: "Caller",
    target: { kind: "global", path: directory + "/Caller.hmi.yml" } });
  const stop = session.start();
  session.update(bundle);
  const open = vi.fn();
  const host = document.createElement("div");
  const root = createRoot(host);
  const dialogs = HTMLDialogElement.prototype;
  const original = Object.getOwnPropertyDescriptors(dialogs);
  dialogs.showModal = function () { this.open = true; };
  dialogs.close = function () { this.open = false; };
  function Editor({ id }: { id: string }) {
    return useLanguage(book.get(id)!).tools;
  }
  try {
    for (const id of [core.id, caller.id, core.id]) {
      act(() => root.render(<LanguageHost.Provider value={{ session, open, openResource: () => false }}>
        <Editor id={id} />
      </LanguageHost.Provider>));
      const command = [...host.querySelectorAll("button")].find(button => button.textContent === "Open module")!;
      await act(() => { command.click(); return Promise.resolve(); });
      const menu = host.querySelector('dialog[aria-label="Open module"]')!;
      expect(menu.textContent).toContain("original");
      expect(menu.textContent).not.toContain("pending");
      const tools = [...menu.querySelectorAll("button")].find(button => button.textContent === "Tools")!;
      act(() => tools.click());
      expect(open).toHaveBeenLastCalledWith(path);
      open.mockClear();
    }
  } finally {
    act(() => root.unmount());
    stop();
    for (const name of ["showModal", "close"] as const) {
      if (original[name]) Object.defineProperty(dialogs, name, original[name]);
      else Reflect.deleteProperty(dialogs, name);
    }
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it("abandons a definition requested in an editor that has since unmounted", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const draft = initialDraft({ label: "A", version: "", readOnly: false, source: "",
    target: { kind: "global", path: "A" } });
  const session = new LanguageSession(new ScriptDraftBook());
  const open = vi.fn();
  const root = createRoot(document.createElement("div"));
  let commands: ScriptAssistance | undefined;
  function Editor() {
    commands = useLanguage(draft).assistance;
    return null;
  }
  let finish!: (answer: Answer) => void;
  vi.spyOn(session, "current").mockReturnValue(true);
  vi.spyOn(session, "query").mockReturnValue(new Promise(resolve => { finish = resolve; }));
  try {
    act(() => root.render(<LanguageHost.Provider value={{ session, open, openResource: () => false }}>
      <Editor />
    </LanguageHost.Provider>));
    act(() => commands!.command("definition", 0));
    act(() => root.unmount());
    await act(async () => {
      finish({ destinations: [{ path: "A/Logic", name: "logic", from: 0, to: 5 }] });
      await Promise.resolve();
    });
    expect(open).not.toHaveBeenCalled();
  } finally { vi.unstubAllGlobals(); }
});
