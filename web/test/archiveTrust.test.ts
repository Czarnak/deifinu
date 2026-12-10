import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareDesktopArchive, rememberDesktopArchive } from "../src/scripts/archiveTrust";

describe("desktop archive receipts", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("recognizes only the saved archive's exact bytes", async () => {
    const data = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      get length() { return data.size; },
      key: (index: number) => [...data.keys()][index] ?? null,
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => { data.set(key, value); },
    });
    const exported = new Blob(["synthetic archive bytes"]);
    const digest = createHash("sha256").update("synthetic archive bytes").digest("hex");
    expect(await prepareDesktopArchive(exported)).toEqual({ archive: exported, desktopProduced: false });
    rememberDesktopArchive("malformed digest");
    expect(data.size).toBe(0);
    rememberDesktopArchive(digest);
    const prepared = await prepareDesktopArchive(exported);
    expect(prepared.desktopProduced).toBe(true);
    expect(prepared.archive).not.toBe(exported);
    expect(await prepared.archive.text()).toBe("synthetic archive bytes");
    const modified = new Blob(["modified archive bytes"]);
    expect(await prepareDesktopArchive(modified)).toEqual({ archive: modified, desktopProduced: false });
  });
});
