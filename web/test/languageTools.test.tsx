// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { Answer, ScriptAssistance } from "../src/language/contracts";
import { LanguageHost, useLanguage } from "../src/scriptEditing/LanguageTools";
import { LanguageSession } from "../src/scriptEditing/languageSession";
import { initialDraft, ScriptDraftBook } from "../src/scriptEditing/scriptDrafts";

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
