import { afterEach, expect, it, vi } from "vitest";
import type { OpenedBundle } from "../src/bundle";
import type { Task } from "../src/language/protocol";
import { LanguageSession } from "../src/scriptEditing/languageSession";
import { ScriptDraftBook } from "../src/scriptEditing/scriptDrafts";
import { LanguageChannel } from "../src/scriptEditing/languageChannel";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("checks active and affected drafts without reindexing an independent inactive caller", async () => {
  vi.useFakeTimers();
  const book = new ScriptDraftBook();
  const session = new LanguageSession(book);
  const analyzed: string[] = [];
  const preview = { entries: new Map(), screens: [], tagTables: [], sourceDiagnostics: [], manifest: {
    source: { tiaVersion: "V21.1" }, contents: { resources: [], sources: [] },
  } } as unknown as OpenedBundle;
  const stop = session.start();
  try {
    session.update(preview);
    vi.spyOn(LanguageChannel.prototype, "request").mockImplementation((task: Task) => {
      if (task.kind === "analysis") analyzed.push(task.document);
      return Promise.resolve({ problems: [], imports: task.document === "new:caller" ? ["Motor"] : [] });
    });
    function open(name: string) {
      const draft = book.open({ target: { kind: "new", key: "new:" + name }, label: name, name,
        directory: "source/Device/Scripts", version: "", readOnly: false, source: "" });
      const unwatch = session.watch(draft.id);
      book.change(draft.id, { text: "export function run() {}" });
      return unwatch;
    }
    const hide = open("independent");
    const hideCaller = open("caller");
    open("Motor");
    await vi.advanceTimersByTimeAsync(300);
    expect(analyzed).toHaveLength(3);
    hide();
    hideCaller();
    analyzed.length = 0;
    book.change("new:Motor", { text: "export function launch() {}" });
    await vi.advanceTimersByTimeAsync(159);
    expect(analyzed).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(analyzed).toEqual(["new:Motor", "new:caller"]);
    session.watch("new:independent");
    await vi.advanceTimersByTimeAsync(180);
    expect(analyzed.at(-1)).toBe("new:independent");
  } finally { stop(); }
});
