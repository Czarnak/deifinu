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
