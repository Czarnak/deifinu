import { describe, expect, it } from "vitest";
import type { BundleListsIndex } from "../src/bundle";
import { resolveResourceList } from "../src/render/bindings/resourceLists";

const index: BundleListsIndex = {
  schemaVersion: "0.4",
  textLists: {
    Status: {
      id: 8,
      mode: "value",
      entries: [
        { from: -2, to: 2, text: { "en-US": "Ready", "pl-PL": "Gotowy" } },
        { value: 2, text: { "en-US": "Later entry" } },
        { value: 3, text: { "en-US": "" } },
      ],
      default: { text: { "en-US": "Out of range" } },
    },
    Power: {
      mode: "bit",
      entries: [
        { value: 0, text: { "en-US": "Off" } },
        { value: 1, text: { "en-US": "On" } },
      ],
    },
    Step: {
      mode: "bit-number",
      entries: [
        { value: 2, text: { "en-US": "Fill" } },
        { value: 31, text: { "en-US": "Empty" } },
      ],
      default: { text: { "en-US": "Idle" } },
    },
  },
  graphicLists: {
    Symbol: {
      id: 8,
      mode: "value",
      entries: [
        { value: 0, graphic: "Open valve" },
        { value: 1, graphic: "Closed valve" },
      ],
    },
    Motor: {
      mode: "value",
      entries: [{ from: 0, to: 5, graphic: "Turning" }],
      default: { graphic: "Stopped" },
    },
  },
};

describe("resolveResourceList", () => {
  it("uses the first inclusive range and resolves names, named screen references and compiled IDs", () => {
    for (const reference of ["Status", "@Default.Status", "list-8", 8]) {
      expect(resolveResourceList(index, "text", reference, "-2", "PL-pl"))
        .toEqual({ ok: true, matched: 0, value: "Gotowy" });
      expect(resolveResourceList(index, "text", reference, 2, "en-US"))
        .toEqual({ ok: true, matched: 0, value: "Ready" });
    }
  });

  it("selects the default on a miss and preserves a deliberately empty translation", () => {
    expect(resolveResourceList(index, "text", "Status", 8, "pl-PL"))
      .toEqual({ ok: true, matched: "default", value: "Out of range" });
    expect(resolveResourceList(index, "text", "Status", 3, "en-US"))
      .toEqual({ ok: true, matched: 2, value: "" });
    expect(resolveResourceList(index, "text", "Status", 0, "pl"))
      .toEqual({ ok: true, matched: 0, value: "Gotowy" });
  });

  it("uses the compiled object and element IDs together when list IDs repeat", () => {
    const repeated: BundleListsIndex = {
      ...index,
      graphicLists: {
        Left: { id: 8, objectId: 1, mode: "value", entries: [{ value: 0, graphic: "Left arrow" }] },
        Right: { id: 8, objectId: 2, mode: "value", entries: [{ value: 0, graphic: "Right arrow" }] },
      },
    };
    expect(resolveResourceList(repeated, "graphic", { systemId: 3, objectId: 2, elementId: 8 }, 0))
      .toEqual({ ok: true, matched: 0, value: "Right arrow" });
    expect(resolveResourceList(repeated, "graphic", "list-1-8", 0))
      .toEqual({ ok: true, matched: 0, value: "Left arrow" });
    expect(resolveResourceList(repeated, "graphic", 8, 0))
      .toMatchObject({ ok: false, code: "missing-graphic-list" });
  });

  it("handles Boolean and numeric bit selectors without treating other numbers as true", () => {
    expect(resolveResourceList(index, "text", "Power", false))
      .toEqual({ ok: true, matched: 0, value: "Off" });
    expect(resolveResourceList(index, "text", "Power", 1))
      .toEqual({ ok: true, matched: 1, value: "On" });
    expect(resolveResourceList(index, "text", "Power", 2))
      .toMatchObject({ ok: false, code: "unresolved-list-entry" });
  });

  it("takes the least significant set bit and defaults when that bit is undefined", () => {
    expect(resolveResourceList(index, "text", "Step", 0x8000_0004))
      .toEqual({ ok: true, matched: 0, value: "Fill" });
    expect(resolveResourceList(index, "text", "Step", -0x8000_0000))
      .toEqual({ ok: true, matched: 1, value: "Empty" });
    for (const value of [0, 5, "4294967296"]) {
      expect(resolveResourceList(index, "text", "Step", value))
        .toEqual({ ok: true, matched: "default", value: "Idle" });
    }
  });

  it("uses a configured graphic default before considering the first entry fallback", () => {
    expect(resolveResourceList(index, "graphic", "Motor", 8))
      .toEqual({ ok: true, matched: "default", value: "Stopped" });
    expect(resolveResourceList(index, "graphic", 8, 8))
      .toEqual({ ok: true, matched: "first", value: "Open valve" });
    expect(resolveResourceList(index, "graphic", 8, 1))
      .toEqual({ ok: true, matched: 1, value: "Closed valve" });
  });

  it("diagnoses missing lists by kind, including inherited object properties", () => {
    expect(resolveResourceList(index, "text", "constructor", 0))
      .toMatchObject({ ok: false, code: "missing-text-list" });
    expect(resolveResourceList(undefined, "graphic", "Symbol", 0))
      .toMatchObject({ ok: false, code: "missing-graphic-list" });
  });
});
