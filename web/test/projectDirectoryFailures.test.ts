// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { readProjectDirectory, saveProjectDirectory } from "../src/editor/projectDirectory";
import { folderFixture } from "./projectFolderFixture";

const first = "source/Edited.screen.hmi.yml";
const second = "source/Other.screen.hmi.yml";
const created = "source/New.screen.hmi.yml";
const change = (path: string, value: string) => ({ path, bytes: new TextEncoder().encode(value) });

async function setup() {
  const folder = folderFixture();
  const original = new Map(folder.onDisk);
  const files = await readProjectDirectory(folder.root);
  const save = (...changes: ReturnType<typeof change>[]) =>
    saveProjectDirectory(folder.root, "fixture", files, changes);
  return { ...folder, original, save };
}

describe("browser folder save boundaries", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it.each([true, false])("preserves the winning tab's bytes with Web Locks = %s", async withLocks => {
    const { save, step, onDisk, original, root } = await setup();
    const otherSnapshot = await readProjectDirectory(root);
    let tail: Promise<unknown> = Promise.resolve();
    const request = vi.fn((_name: string, operation: () => Promise<unknown>) => {
      const current = tail.then(operation);
      tail = current.catch(() => undefined);
      return current;
    });
    vi.stubGlobal("navigator", withLocks ? { locks: { request } } : {});
    let release!: () => void;
    let ready!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    const pending = new Promise<void>(resolve => { ready = resolve; });
    step.mockImplementation((phase, path) => {
      if (phase === "write" && path === first) {
        ready();
        return hold;
      }
    });

    const tabOne = save(change(first, "one"));
    await pending;
    const tabTwo = saveProjectDirectory(root, "fixture", otherSnapshot, [change(second, "two")]);
    // Disjoint file streams can run independently without a cooperating directory lock.
    if (!withLocks) await Promise.allSettled([tabTwo]);
    release();
    const results = await Promise.allSettled([tabOne, tabTwo]);
    const winner = withLocks ? first : second;
    expect(results[withLocks ? 0 : 1]?.status).toBe("fulfilled");
    await expect(withLocks ? tabTwo : tabOne).rejects.toThrow(winner + " changed on disk");
    expect(onDisk).toEqual(original.set(winner, withLocks ? "one" : "two"));
    expect(request.mock.calls.map(([key]) => key)).toEqual(withLocks
      ? ["deifinu-editor-write:fixture", "deifinu-editor-write:fixture"] : []);
  });

  it.each(["write", "close", "closed"] as const)("compensates a failed %s, including its current path", async phase => {
    const { save, step, original, onDisk } = await setup();
    let interrupted = false;
    step.mockImplementation((at, path) => {
      if (!interrupted && at === phase && path === second) {
        interrupted = true;
        throw new Error("storage failure");
      }
    });
    await expect(save(change(first, "one"), change(second, "two"))).rejects.toThrow("storage failure");
    expect(interrupted).toBe(true);
    expect(onDisk).toEqual(original);
  });

  it("preserves an external replacement observed just before close", async () => {
    const { save, step, onDisk, original } = await setup();
    step.mockImplementation((at, path) => {
      if (at === "write" && path === second) onDisk.set(second, "external");
    });
    await expect(save(change(first, "one"), change(second, "two"))).rejects.toThrow(second);
    expect(onDisk).toEqual(original.set(second, "external"));
  });

  it("reports the initial conflict alongside a failed compensation", async () => {
    const { save, step, onDisk } = await setup();
    step.mockImplementation((at, path) => {
      if (at === "write" && path === second) {
        onDisk.set(first, "external one");
        onDisk.set(second, "external two");
      }
    });
    const failed = save(change(first, "one"), change(second, "two"));
    await expect(failed).rejects.toThrow(first);
    await expect(failed).rejects.toThrow(second);
    expect(onDisk.get(first)).toBe("external one");
    expect(onDisk.get(second)).toBe("external two");
  });

  it("reports final verification conflicts even when another file cannot be restored", async () => {
    const { save, step, onDisk } = await setup();
    let restoring = false;
    step.mockImplementation((at, path) => {
      if (at === "closed" && path === first) {
        onDisk.set(second, "external");
        restoring = true;
      } else if (at === "write" && restoring) {
        throw new Error("storage failure");
      }
    });
    const failed = save(change(first, "one"));
    await expect(failed).rejects.toThrow(first);
    await expect(failed).rejects.toThrow(second);
    expect(onDisk.get(first)).toBe("one");
    expect(onDisk.get(second)).toBe("external");
  });

  it("names the current placeholder and every failed compensation, preserving newer external bytes", async () => {
    const { save, step, onDisk } = await setup();
    let compensating = false;
    step.mockImplementation((at, path) => {
      if (path === created && at === "write") {
        compensating = true;
        onDisk.set(first, "external");
        throw new Error("write failed");
      }
      if ((at === "remove" && path === created) || (compensating && at === "close" && path === second)) {
        throw new Error("cleanup failed");
      }
    });
    const error: unknown = await save(change(first, "one"), change(second, "two"), change(created, "three"))
      .catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(Error);
    for (const path of [first, second, created]) expect((error as Error).message).toContain(path);
    expect((error as Error).message).toMatch(/reopen.*ZIP/iu);
    expect(onDisk.get(first)).toBe("external");
    expect(onDisk.get(second)).toBe("two");
    expect(onDisk.get(created)).toBe("");
  });

  it("names the current path when close committed but a competing edit prevents recovery", async () => {
    const { save, step, onDisk, original } = await setup();
    step.mockImplementation((at, path) => {
      if (at === "closed" && path === second) {
        onDisk.set(second, "external");
        throw new Error("lost acknowledgement");
      }
    });
    await expect(save(change(first, "one"), change(second, "two"))).rejects.toThrow(second);
    expect(onDisk).toEqual(original.set(second, "external"));
  });

  it("removes a newly committed file if its close acknowledgement was lost", async () => {
    const { save, step, original, onDisk } = await setup();
    step.mockImplementation((at, path) => {
      if (at === "closed" && path === created) throw new Error("lost acknowledgement");
    });
    await expect(save(change(created, "new"))).rejects.toThrow("lost acknowledgement");
    expect(onDisk).toEqual(original);
  });

  it("does not mistake an externally emptied file for an uncommitted placeholder", async () => {
    const { save, step, original, onDisk } = await setup();
    step.mockImplementation((at, path) => {
      if (at === "write" && path === second) {
        onDisk.set(created, "");
        throw new Error("storage failure");
      }
    });
    await expect(save(change(created, "new"), change(second, "two"))).rejects.toThrow(created);
    expect(onDisk).toEqual(original.set(created, ""));
  });
});
