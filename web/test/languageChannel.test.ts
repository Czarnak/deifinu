import { afterEach, expect, it, vi } from "vitest";
import { LanguageChannel } from "../src/scriptEditing/languageChannel";
import type { ModuleFact } from "../src/language/contracts";
import type { Request, Task } from "../src/language/protocol";

const task = {
  project: 1, revision: 1, dependencies: 2, document: "test", draft: 1, device: "a",
  input: { kind: "global" as const, text: "", original: "", path: "test" },
  kind: "syntax" as const,
};

function setup() {
  const workers: Worker[] = [];
  const sent: Request[] = [];
  const create = () => {
    const worker = { postMessage: (request: Request) => sent.push(request), terminate: vi.fn() } as unknown as Worker;
    workers.push(worker);
    return Promise.resolve(worker);
  };
  const channel = new LanguageChannel(create, 40);
  function reply(index: number, generation: number) {
    workers[generation]!.onmessage?.({ data: { stamp: sent[index]!.stamp, result: { problems: [] } } } as MessageEvent);
  }
  return { channel, workers, sent, reply };
}
afterEach(() => vi.useRealTimers());

it("bounds startup and processing retries, ignores old generations and quarantines only the failing revision", async () => {
  vi.useFakeTimers();
  const { channel, workers, sent, reply } = setup();
  const stalled = channel.request(task);
  await vi.advanceTimersByTimeAsync(81);
  expect(await stalled).toBeUndefined();
  expect(await channel.request(task)).toBeUndefined();
  expect(workers).toHaveLength(2);
  expect(workers.every(w => vi.mocked(w).terminate.mock.calls.length === 1)).toBe(true);
  const next = channel.request({ ...task, document: "other" });
  await vi.advanceTimersByTimeAsync(1);
  expect(sent).toHaveLength(3);
  reply(0, 0);
  reply(1, 1);
  reply(2, 2);
  expect(await next).toEqual({ problems: [] });
  const corrected = channel.request({ ...task, draft: 2 });
  await vi.advanceTimersByTimeAsync(1);
  reply(3, 2);
  expect(await corrected).toEqual({ problems: [] });
  channel.dispose();
});

it("abandons stale requests and never leaks replies across project replacement", async () => {
  vi.useFakeTimers();
  const { channel, sent } = setup();
  const old = channel.request(task);
  const stale = channel.request(task, () => false);
  await vi.advanceTimersByTimeAsync(5);
  channel.dispose();
  expect(await old).toBeUndefined();
  expect(await stale).toBeUndefined();
  expect(sent).toHaveLength(1);
});

it("never waits forever for worker construction and terminates late workers", async () => {
  vi.useFakeTimers();
  let resolve!: (w: Worker) => void;
  const late = { promise: new Promise<Worker>(done => { resolve = done; }) };
  const channel = new LanguageChannel(() => late.promise, 10);
  const failed = channel.request(task);
  await vi.advanceTimersByTimeAsync(30);
  expect(await failed).toBeUndefined();
  const terminate = vi.fn();
  resolve({ terminate } as unknown as Worker);
  await vi.advanceTimersByTimeAsync(0);
  expect(terminate).toHaveBeenCalled();
  channel.dispose();
});

function analysis(name: string, drafts: Record<string, string>, dependencies = 1): Task {
  const overlays = Object.entries(drafts).map(([name, source]) => ({
    path: name + ".hmi.yml", draftId: name + ".hmi.yml", name, source,
  }));
  const path = name + ".hmi.yml";
  return { ...task, document: path, dependencies, kind: "analysis", overlays,
    input: { ...task.input, path, text: drafts[name]! },
    facts: { device: "a", modules: [{ name: "A", path: "A.hmi.yml", source: "applied copy" }],
      tags: [], screens: [], partial: [] } };
}

// Model the worker's cached overlays. A successful response proves the failing content
// was kept out of this request and any previous index reused by this worker.
function contentWorker(stalls: (request: Request, overlays: readonly ModuleFact[]) => boolean) {
  const seen: { request: Request; overlays: readonly ModuleFact[] }[] = [];
  const create = vi.fn(() => {
    let overlays: readonly ModuleFact[] = [];
    const worker = { terminate: vi.fn(), postMessage(request: Request) {
      if (request.overlays) overlays = request.overlays;
      seen.push({ request, overlays });
      if (stalls(request, overlays)) return;
      worker.onmessage?.({ data: { stamp: request.stamp, result: { problems: [] } } } as MessageEvent);
    } } as unknown as Worker;
    return Promise.resolve(worker);
  });
  const channel = new LanguageChannel(create, 10);
  const run = async (input: Task) => {
    const pending = channel.request(input);
    await vi.advanceTimersByTimeAsync(100);
    return pending;
  };
  return { channel, run, seen, create };
}

const failsOnA = (request: Request, overlays: readonly ModuleFact[]) => request.kind !== "syntax" &&
  (request.input.text === "bad" || overlays.some(entry => entry.source === "bad"));

it("quarantines the failing global revision across requests, unrelated edits and query kinds", async () => {
  vi.useFakeTimers();
  const { channel, run, seen } = contentWorker(failsOnA);
  const drafts = { A: "bad", B: "fine", C: "also fine" };
  expect(await run(analysis("A", drafts))).toBeUndefined();
  const result = await run(analysis("B", drafts));
  expect(result?.partial?.length).toBeGreaterThan(0);
  expect(seen.at(-1)?.overlays).toContainEqual({ name: "A", draftId: "A.hmi.yml", path: "A.hmi.yml" });
  expect(seen.at(-1)?.overlays.find(m => m.name === "C")?.source).toBe("also fine");
  const edited = { ...drafts, B: "changed" };
  const count = seen.length;
  expect(await run(analysis("A", edited, 2))).toBeUndefined();
  expect(await run({ ...analysis("A", edited, 2), kind: "hover" })).toBeUndefined();
  expect(seen).toHaveLength(count);
  expect(await run({ ...task, document: "A.hmi.yml", input: { ...task.input, text: "bad" } })).toEqual({ problems: [] });
  expect((await run(analysis("B", edited, 2)))?.partial?.length).toBeGreaterThan(0);
  expect(seen.filter(({ request, overlays }) => failsOnA(request, overlays))).toHaveLength(2);
  const corrected = { ...edited, A: "fixed" };
  expect(await run({ ...analysis("A", corrected, 3), draft: 2 })).toEqual({ problems: [] });
  expect(seen.at(-1)?.overlays.find(m => m.name === "A")?.source).toBe("fixed");
  channel.dispose();
});

it("recovers a healthy caller even when it encounters a different failing draft first", async () => {
  vi.useFakeTimers();
  const { channel, run, seen } = contentWorker(failsOnA);
  const drafts = { A: "bad", B: "fine", C: "healthy" };
  expect((await run(analysis("B", drafts)))?.partial?.length).toBeGreaterThan(0);
  expect((await run(analysis("C", drafts)))?.partial?.length).toBeGreaterThan(0);
  expect((await run(analysis("B", drafts)))?.partial?.length).toBeGreaterThan(0);
  expect(seen.at(-1)?.overlays.find(m => m.name === "C")?.source).toBe("healthy");
  expect(seen.filter(({ request, overlays }) => failsOnA(request, overlays))).toHaveLength(1);
  expect(await run(analysis("A", drafts))).toBeUndefined();
  expect((await run(analysis("B", { ...drafts, B: "new" }, 2)))?.partial?.length).toBeGreaterThan(0);
  expect(seen.filter(({ request, overlays }) => failsOnA(request, overlays))).toHaveLength(2);
  channel.dispose();
});

it("limits a failing shared index across documents while retaining syntax and permitting a fresh index", async () => {
  vi.useFakeTimers();
  const { channel, run, seen } = contentWorker(request => request.kind !== "syntax" && request.stamp.revision === 1);
  const drafts = { A: "fine", B: "fine" };
  expect(await run(analysis("A", drafts))).toBeUndefined();
  expect(await run(analysis("B", drafts, 2))).toBeUndefined();
  expect(await run({ ...analysis("B", drafts, 3), kind: "complete", draft: 2 })).toBeUndefined();
  expect(seen).toHaveLength(2);
  expect(await run(task)).toEqual({ problems: [] });
  expect(await run({ ...analysis("B", drafts, 4), revision: 2 })).toEqual({ problems: [] });
  channel.dispose();
});

it("shares the startup budget across drafts and permits a deliberate restart", async () => {
  vi.useFakeTimers();
  const create = vi.fn(() => Promise.reject<Worker>(new Error("unavailable")));
  const channel = new LanguageChannel(create, 10);
  expect(await channel.request(task)).toBeUndefined();
  expect(await channel.request({ ...task, document: "other", draft: 2, dependencies: 9 })).toBeUndefined();
  expect(create).toHaveBeenCalledTimes(2);
  channel.dispose();
  const restarted = contentWorker(() => false);
  expect(await restarted.run(task)).toEqual({ problems: [] });
  restarted.channel.dispose();
});

it("caps asynchronous worker load errors before the first reply per device index", async () => {
  const create = vi.fn(() => {
    const worker = { terminate: vi.fn(), postMessage() {
      worker.onerror?.(new Event("error") as ErrorEvent);
    } } as unknown as Worker;
    return Promise.resolve(worker);
  });
  const channel = new LanguageChannel(create, 10);
  expect(await channel.request(task)).toBeUndefined();
  expect(await channel.request({ ...task, document: "other", draft: 2 })).toBeUndefined();
  expect(create).toHaveBeenCalledTimes(2);
  expect(await channel.request({ ...task, device: "b" })).toBeUndefined();
  expect(create).toHaveBeenCalledTimes(4);
  channel.dispose();
});
