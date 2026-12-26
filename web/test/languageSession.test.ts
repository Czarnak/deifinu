import { afterEach, expect, it, vi } from "vitest";
import type { OpenedBundle } from "../src/bundle";
import type { Task } from "../src/language/protocol";
import { LanguageService } from "../src/language/service";
import { LanguageSession } from "../src/scriptEditing/languageSession";
import { ScriptDraftBook } from "../src/scriptEditing/scriptDrafts";
import { LanguageChannel } from "../src/scriptEditing/languageChannel";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("rebinds callers after a correction, discard, device change and project replacement", async () => {
  vi.useFakeTimers();
  const service = new LanguageService();
  let request = 0;
  vi.spyOn(LanguageChannel.prototype, "request").mockImplementation(task =>
    Promise.resolve(service.handle({ ...task, stamp: { ...task, generation: 1, request: ++request } })));
  const book = new ScriptDraftBook();
  const session = new LanguageSession(book);
  const stop = session.start();
  const directory = "source/A/Scripts";
  const seed = { label: "Caller", name: "Caller", version: "", readOnly: false, directory, source: "",
    target: { kind: "new", key: "new:caller" } } as const;
  const preview = (value: string) => {
    const files = {
      [directory + "/Core.hmi.yml"]: "ScriptModules:\n  Tools:\n    ObjectType: HmiScriptModule\n    ScriptFile: Core.hmi.js",
      [directory + "/Core.hmi.js"]: "throw new Error('inert'); export function " + value + "() {}",
      "source/B/Scripts/Tools.hmi.js": "export function otherDevice() {}",
    };
    return { entries: new Map(Object.entries(files).map(([path, text]) => [path, { path, read: () => Promise.resolve(text) }])),
      screens: [], tagTables: [], sourceDiagnostics: [], manifest: { source: {}, contents: { resources: Object.keys(files) } },
    } as unknown as OpenedBundle;
  };
  try {
    session.update(preview("original"));
    const caller = book.open(seed);
    const core = book.open({ ...seed, name: "Core", target: { kind: "new", key: "new:core" } });
    book.change(core.id, { text: "export function pending() {}" });
    session.watch(caller.id);
    const version = () => session.snapshot().get(caller.id)!.version;
    async function members(module: string) {
      const text = 'import * as m from "' + module + '"; m.value();';
      book.change(caller.id, { text });
      await vi.advanceTimersByTimeAsync(300);
      const result = await session.query(book.get(caller.id)!, version(), "complete", text.indexOf("value"), true);
      return result?.suggestions?.map(s => s.label) ?? [];
    }
    expect(await members("Tools")).toEqual(["original"]);
    book.change(core.id, { name: "Available" });
    expect(await members("Available")).toEqual(["pending"]);
    book.discard(core.id);
    expect(await members("Available")).toEqual([]);
    book.change(caller.id, { directory: "source/B/Scripts" });
    expect(await members("Tools")).toEqual(["otherDevice"]);
    book.change(caller.id, { directory });
    expect(await members("Tools")).toEqual(["original"]);
    const prior = version();
    const old = book.get(caller.id)!;
    session.reveal({ id: caller.id, from: 1, to: 2 });
    session.update(undefined);
    book.reset();
    session.update(preview("replacement"));
    book.open(seed);
    expect(await members("Tools")).toEqual(["replacement"]);
    expect(session.takeLocation(caller.id)).toBeUndefined();
    expect(session.current(caller.id, prior)).toBe(false);
    expect(await session.query(old, prior, "definition", 0)).toBeUndefined();
    expect(book.get(core.id)).toBeUndefined();
  } finally { stop(); }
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
