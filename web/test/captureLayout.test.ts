import { afterEach, describe, expect, it, vi } from "vitest";
import { captureEntries } from "../src/capture/captureEntries";
import { findOverlaps } from "../src/capture/layoutReport";

describe("capture file transport", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("encodes each bundle path segment and reads requested files lazily", async () => {
    const fetch = vi.fn(() => Promise.resolve(new Response("graphic body")));
    vi.stubGlobal("fetch", fetch);
    const [image] = captureEntries(["graphics/Żółć #20%.png", "bundle.json"]);
    expect(fetch).not.toHaveBeenCalled();
    expect(await image!.byteLength?.()).toBe(12);
    expect(await image!.read()).toBe("graphic body");
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "/bundle/graphics/%C5%BB%C3%B3%C5%82%C4%87%20%2320%25.png",
      { redirect: "error", cache: "no-store" },
    );
  });

  it.each(["../bundle.json", "/bundle.json", "other\\bundle.json", "C:/file", "other//file", "./file"])(
    "rejects an unsafe staged path %s", (path) => {
      expect(() => captureEntries([path])).toThrow("invalid bundle path");
    },
  );

  it("rejects filenames that collide on Windows", () => {
    expect(() => captureEntries(["bundle.json", "Bundle.json"])).toThrow("duplicate bundle paths");
  });
});

describe("capture layout overlaps", () => {
  const box = (name: string, left: number, top: number, parentId: string | null = null) => ({
    id: name, name, layer: null, parentId, bounds: { left, top, right: left + 10, bottom: top + 10 },
  });

  it("reports the positive overlap of visible siblings, excluding touching edges and other parents", () => {
    const result = findOverlaps([
      box("left", 0, 0), box("middle", 8, 2), box("edge", 18, 2), box("above", 8, -10),
      box("container-child", 0, 0, "left"),
    ]);
    expect(result).toEqual({ issues: [{
      code: "overlap",
      objects: [{ id: "left", name: "left", layer: null }, { id: "middle", name: "middle", layer: null }],
      overlap: { left: 8, top: 2, right: 10, bottom: 10 },
    }], truncated: false });
  });

  it("caps reports for heavily overlapping screens", () => {
    const result = findOverlaps(Array.from({ length: 60 }, (_, index) => box(String(index), 0, 0)));
    expect(result.issues).toHaveLength(1_000);
    expect(result.truncated).toBe(true);
  });
});
