import { afterEach, expect, it, vi } from "vitest";
import { LanguageChannel } from "../src/scriptEditing/languageChannel";
import type { Request } from "../src/language/protocol";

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
