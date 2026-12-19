import { beforeEach, describe, expect, it } from "vitest";
import type { BundleEntry } from "../src/bundle";
import { useAppStore } from "../src/store";
import { HostError, type HostTransport } from "../src/transport";
import { exampleEntries, memoryEntries } from "./helpers";

function hostAnswering(answer: () => Promise<unknown>): HostTransport {
  return {
    mode: "desktop",
    request: <T>() => answer() as Promise<T>,
  };
}

const state = () => useAppStore.getState();

function deferredEntries() {
  let resolve: (entries: BundleEntry[]) => void = () => undefined;
  const promise = new Promise<BundleEntry[]>((finish) => { resolve = finish; });
  return { promise, resolve };
}

beforeEach(() => {
  useAppStore.setState(useAppStore.getInitialState(), true);
});

describe("openBundle", () => {
  it("starts with nothing opened", () => {
    expect(state().bundle).toEqual({ status: "idle" });
  });

  it("shows loading, then the opened bundle", async () => {
    const opening = state().openBundle(memoryEntries(exampleEntries()));
    expect(state().bundle).toEqual({ status: "loading" });

    await opening;

    expect(state().bundle).toMatchObject({
      status: "ready",
      bundle: { manifest: { name: "Minimal example" } },
    });
  });

  it("shows the reader's errors", async () => {
    await state().openBundle([]);

    expect(state().bundle).toEqual({
      status: "error",
      errors: [expect.stringContaining("No bundle.json found")],
    });
  });

  it("reports a dropped folder that cannot be listed", async () => {
    await state().openBundle(Promise.reject(new Error("denied")));

    expect(state().bundle).toEqual({
      status: "error",
      errors: ["The bundle folder could not be read (denied)"],
    });
  });

  it("keeps the latest selection when an older one finishes later", async () => {
    let finishSlow: (entries: BundleEntry[]) => void = () => undefined;
    const slow = state().openBundle(
      new Promise<BundleEntry[]>((resolve) => (finishSlow = resolve)),
    );
    await state().openBundle(memoryEntries(exampleEntries()));

    finishSlow([]);
    await slow;

    expect(state().bundle.status).toBe("ready");
  });

  it("publishes a new viewer identity each time the same bundle is opened", async () => {
    const entries = memoryEntries(exampleEntries());
    await state().openBundle(entries);
    const first = state().bundle;
    await state().openBundle(entries);
    const second = state().bundle;

    if (first.status !== "ready" || second.status !== "ready") throw new Error("Expected both bundles to open");
    expect(typeof first.openId).toBe("number");
    expect(typeof second.openId).toBe("number");
    expect(second.openId).not.toBe(first.openId);
  });

  it("discards the open VCI session", async () => {
    await state().openVciBundle(Promise.resolve(memoryEntries(exampleEntries())));
    state().discardVciBundle();
    expect(state().bundle).toEqual({ status: "idle" });
  });

  it("keeps desktop provenance separate from a manually selected VCI workspace", async () => {
    const entries = Promise.resolve(memoryEntries(exampleEntries()));
    await state().openVciBundle(entries, true);
    expect(state().bundle).toMatchObject({ status: "ready", source: "vciSession", desktopProduced: true });

    await state().openVciBundle(entries);
    expect(state().bundle).toMatchObject({ status: "ready", source: "vciSession" });
    expect(state().bundle).not.toHaveProperty("desktopProduced");
  });

  it("does not give a new bundle the receipt of an earlier archive", async () => {
    let accept: (value: boolean) => void = () => undefined;
    const receipt = new Promise<boolean>((resolve) => { accept = resolve; });
    const entries = memoryEntries(exampleEntries());
    const oldArchive = state().openBundle(entries, receipt);
    await state().openBundle(entries);
    const latest = state().bundle;

    accept(true);
    await oldArchive;
    expect(state().bundle).toBe(latest);
    expect(state().bundle).not.toHaveProperty("desktopProduced");
  });

  it("keeps a discarded VCI session from publishing when its pending load finishes", async () => {
    const entries = deferredEntries();
    const opening = state().openVciBundle(entries.promise);
    expect(state().bundle.status).toBe("loading");

    state().discardVciBundle();
    entries.resolve(memoryEntries(exampleEntries()));
    await opening;

    expect(state().bundle).toEqual({ status: "idle" });
  });

  it("keeps a newer portable bundle whether it is still loading or ready", async () => {
    const session = deferredEntries();
    const portable = deferredEntries();
    const openingSession = state().openVciBundle(session.promise);
    const openingPortable = state().openBundle(portable.promise);

    state().discardVciBundle();
    expect(state().bundle).toEqual({ status: "loading" });

    portable.resolve(memoryEntries(exampleEntries()));
    await openingPortable;
    const opened = state().bundle;
    expect(opened.status).toBe("ready");

    session.resolve([]);
    await openingSession;
    state().discardVciBundle();
    expect(state().bundle).toBe(opened);
  });
});

describe("openExample", () => {
  it("does not replace a local bundle with a slow example", async () => {
    const example = deferredEntries();
    const opening = state().openExample({ example: "demo" }, () => example.promise);
    await state().openBundle(memoryEntries(exampleEntries()));
    const local = state().bundle;

    example.resolve(memoryEntries(exampleEntries()));
    await opening;

    expect(state().bundle).toBe(local);
  });

  it("cancels a pending example without clearing the current work", async () => {
    await state().openBundle(memoryEntries(exampleEntries()));
    const local = state().bundle;
    const example = deferredEntries();
    const opening = state().openExample({ example: "demo" }, () => example.promise);
    state().cancelExample();
    example.resolve(memoryEntries(exampleEntries()));
    await opening;

    expect(state().bundle).toBe(local);
  });
});

describe("runSystemCheck", () => {
  const check = {
    id: "os",
    title: "Windows",
    status: "pass",
    detail: "Windows 11",
    fix: null,
  };

  it("shows loading, then the host.doctor checks", async () => {
    const methods: string[] = [];
    const transport: HostTransport = {
      mode: "desktop",
      request: <T>(method: string) => {
        methods.push(method);
        return Promise.resolve({ checks: [check] } as T);
      },
    };

    const running = state().runSystemCheck(transport);
    expect(state().doctor).toEqual({ status: "loading" });
    await running;

    expect(methods).toEqual(["host.doctor"]);
    expect(state().doctor).toEqual({ status: "ready", checks: [check] });
  });

  it("shows the host error message", async () => {
    await state().runSystemCheck(
      hostAnswering(() =>
        Promise.reject(new HostError("timeout", "No answer.")),
      ),
    );

    expect(state().doctor).toEqual({ status: "error", message: "No answer." });
  });

  it.each([null, {}, { checks: "none" }])(
    "rejects the malformed report %j",
    async (report) => {
      await state().runSystemCheck(
        hostAnswering(() => Promise.resolve(report)),
      );

      expect(state().doctor).toEqual({
        status: "error",
        message: "The desktop app sent a report this version cannot read.",
      });
    },
  );

  it("keeps the latest result when an older check finishes later", async () => {
    let finishSlow: (report: unknown) => void = () => undefined;
    const slow = state().runSystemCheck(
      hostAnswering(() => new Promise((resolve) => (finishSlow = resolve))),
    );
    await state().runSystemCheck(
      hostAnswering(() => Promise.resolve({ checks: [check] })),
    );

    finishSlow({ checks: [] });
    await slow;

    expect(state().doctor).toEqual({ status: "ready", checks: [check] });
  });
});
