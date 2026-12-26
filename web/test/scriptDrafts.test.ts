import { describe, expect, it } from "vitest";
import { ScriptDraftBook, type ScriptSeed } from "../src/scriptEditing/scriptDrafts";

const seed: ScriptSeed = {
  target: { kind: "event", sourcePath: "D/Screens/Home", layer: "L", item: "Pump", binding: "Tapped" },
  label: "D / Home / Pump / Tapped", source: "run();\r\n", version: "v1", readOnly: false,
};
const created: ScriptSeed = {
  target: { kind: "global", path: "source/D/Scripts/Test.hmi.yml" }, name: "Test", directory: "source/D/Scripts",
  label: "D / Test", source: "/* header */\nexport function foo() {}", version: "v2", readOnly: false,
};

describe("project script drafts", () => {
  it("checks a new draft against other pending names on its device again at Create", () => {
    const book = new ScriptDraftBook();
    const next = book.open({ ...created, name: " test ", target: { kind: "new", key: "new:1" } });
    const other = book.open({ ...created, target: { kind: "new", key: "new:2" } });
    expect(() => book.assertCreateAvailable(next)).not.toThrow();
    book.change(other.id, { directory: "source/D/Scripts/Area" });
    expect(() => book.assertCreateAvailable(next)).toThrow(/draft already uses/);
    book.change(other.id, { directory: "source/Other/Scripts" });
    expect(() => book.assertCreateAvailable(next)).not.toThrow();
  });

  it("keeps a removed module's draft when a new module asks for its path", () => {
    const book = new ScriptDraftBook();
    const old = book.open(created);
    book.change(old.id, { text: "retained" });
    book.open({ ...created, version: "missing", readOnly: true });
    const next = book.open({ ...created, name: "test", target: { kind: "new", key: "new:1" } });
    expect(() => book.assertCreateAvailable(next)).toThrow(/draft already uses/);
    expect(book.get(old.id)?.text).toBe("retained");
    book.discard(old.id);
    expect(() => book.assertCreateAvailable(next)).not.toThrow();
  });
  it("isolates drafts and preserves text, imports and history when the base changes", () => {
    const book = new ScriptDraftBook();
    const a = book.open(seed);
    const b = book.open(created);
    expect(a.text).toBe("run();\n");
    book.change(a.id, { text: "other();", imports: [{ module: "Utils", alias: "u" }] });
    const incoming = { ...seed, source: "stop();", version: "v2" };
    const conflict = book.open(incoming);
    expect(conflict).toMatchObject({ text: "other();", dirty: true, conflict: true, imports: [{ module: "Utils" }] });
    expect(conflict.history).toBe(a.history);
    expect(book.get(b.id)).toBe(b);
    book.reconcile(incoming);
    expect(book.get(a.id)).toMatchObject({ conflict: false, dirty: true, source: "stop();", text: "other();" });
    book.discard(a.id);
    expect(book.get(a.id)).toMatchObject({ text: "stop();", dirty: false, imports: [] });
  });

  it("acknowledges only submitted text and imports, including when typing returns to the old baseline", () => {
    const book = new ScriptDraftBook();
    const a = book.open(seed);
    book.change(a.id, { text: "one();", imports: [{ module: "One", alias: "a" }] });
    const submission = book.get(a.id)!;
    book.change(a.id, { text: a.text, imports: [...submission.imports, { module: "Two", alias: "b" }] });
    book.accept(submission, { ...seed, source: "one();", version: "v2" });
    expect(book.get(a.id)).toMatchObject({ text: a.text, source: "one();", dirty: true, imports: [{ module: "Two", alias: "b" }] });
    expect(book.get(a.id)?.history).toBe(a.history);
  });

  it("promotes a temporary identity once and preserves a newer revision and independent new modules", () => {
    const book = new ScriptDraftBook();
    const temp = { ...created, source: "", version: "", name: "", target: { kind: "new", key: "new:1" } } as const;
    const a = book.open(temp);
    const b = book.open({ ...temp, target: { kind: "new", key: "new:2" } });
    book.change(b.id, { name: "Unsaved" });
    book.change(a.id, { name: "Test", text: "export function foo() {}" });
    const revision = book.get(a.id)!;
    book.fail(revision, "Recovery storage is full.");
    expect(book.get(a.id)).toMatchObject({ dirty: true, error: "Recovery storage is full." });
    book.change(a.id, { text: "export function foo() { return 1 }" });
    const promoted = book.accept(revision, created);
    expect(promoted).toMatchObject({ target: created.target, text: "export function foo() { return 1 }", dirty: true });
    expect(book.get(a.id)).toBeUndefined();
    expect(book.get(b.id)).toMatchObject({ name: "Unsaved", dirty: true });
    book.discard(b.id);
    expect(book.get(b.id)).toBeUndefined();
    book.accept(promoted, { ...created, source: promoted.text });
    expect(book.dirty()).toHaveLength(0);
  });
});
