import { describe, expect, it, vi } from "vitest";
import type { BundleTag, BundleTagTable } from "../src/bundle/types";
import { TagStore, tagRefKey } from "../src/render/bindings/tagStore";
import type { TagRef } from "../src/render/bindings/tagStore";

const sourcePath = "Project/Panel/Screens/Home.screen.hmi.yml";
const tagsPath = "source/Project/Panel/HMI tags/Demo.hmi.yml";

const tag = (name: string, dataType: string, startValue?: string, members: readonly BundleTag[] = []) => ({
  name, dataType, members, ...(startValue !== undefined && { startValue }),
});

function fixture() {
  const tables: BundleTagTable[] = [{
    path: tagsPath, name: "Demo", tags: [
      tag("Enabled", "Bool", "True"), tag("Speed", "Int", "5"), tag("Flags", "LWord"), tag("Value", "Real"),
      tag("Text", "WString[3]"), tag("Until", "DateTime"), tag("Duration", "LTime"),
      tag("Motor", "Struct", undefined, [
        tag("Ready", "Bool"), tag("Counter", "DInt"),
      ]),
      tag("Buffer", "RefArray", undefined, [
        tag("3", "Struct", undefined, [tag("Code", "Int", "2")]),
        tag("4", "Unknown"),
      ]),
    ],
  }, {
    path: "source/Project/Other/HMI tags/Demo.hmi.yml", name: "Demo", tags: [tag("Enabled", "Bool", "False")],
  }];
  const store = new TagStore(tables);
  const scope = store.screenScope(sourcePath);
  return { store, scope, ref: (path: string) => ({ scope, path }) };
}

describe("simulator tag store", () => {
  it("uses each device's own starts and shares a device between its windows", () => {
    const { store, scope, ref } = fixture();
    expect(store.tableScope(tagsPath)).toBe(scope);
    expect(store.screenScope("Project/Panel/Screens/Popup.screen.hmi.yml")).toBe(scope);
    expect(store.read(ref("Enabled"))).toMatchObject({ value: true, source: "start" });
    const otherScope = store.screenScope("Project/Other/Screens/Home.screen.hmi.yml");
    expect(store.read({ scope: otherScope, path: "Enabled" })).toMatchObject({ value: false, source: "start" });
    expect(store.read({ scope: otherScope, path: "Speed" })).toBeUndefined();
  });

  it("accepts typed inputs, preserves the top bit, and refuses overflow or unsafe JavaScript integers", () => {
    const { store, ref } = fixture();
    expect(store.write(ref("Speed"), "70000")).toEqual({ ok: false, error: "Speed requires a valid Int value." });
    expect(store.read(ref("Speed"))?.value).toBe(5);
    expect(store.write(ref("Speed"), "2#101")).toEqual({ ok: true });
    expect(store.write(ref("Speed"), "-0x10")).toEqual({ ok: true });
    expect(store.read(ref("Speed"))?.value).toBe(-16);
    expect(store.write(ref("Flags"), "16#FFFFFFFFFFFFFFFF")).toEqual({ ok: true });
    expect(store.read(ref("Flags"))?.value).toBe("18446744073709551615");
    expect(store.write(ref("Flags"), Number.MAX_SAFE_INTEGER + 1).ok).toBe(false);
    expect(store.write(ref("Flags"), "18446744073709551616").ok).toBe(false);
    expect(store.write(ref("Enabled"), "0").ok).toBe(true);
    expect(store.write(ref("Enabled"), "2").ok).toBe(false);
    expect(store.write(ref("Value"), "1e49").ok).toBe(false);
    expect(store.write(ref("Value"), "-2.25").ok).toBe(true);
  });

  it("validates string lengths, real dates and long durations", () => {
    const { store, ref } = fixture();
    expect(store.write(ref("Text"), "a b").ok).toBe(true);
    expect(store.write(ref("Text"), "abcd").ok).toBe(false);
    expect(store.write(ref("Until"), "2026-02-29T13:00:00Z").ok).toBe(false);
    expect(store.write(ref("Until"), "2028-02-29T13:00:00Z").ok).toBe(true);
    expect(store.write(ref("Duration"), "LT#-1s_5ms").ok).toBe(true);
    expect(store.read(ref("Duration"))?.value).toBe(-1_005_000_000);
    expect(store.write(ref("Duration"), "LT#500000d").ok).toBe(false);
  });

  it("notifies only the changed parent and leaf paths and refreshes structured snapshots", () => {
    const { store, ref } = fixture();
    const listener = vi.fn<(changed: readonly TagRef[]) => void>();
    store.subscribe(listener);
    const unrelated = store.read(ref("Motor"))?.value;
    expect(store.write(ref("Buffer[3].Code"), 12).ok).toBe(true);
    expect(store.read(ref("Buffer[3]"))?.value).toEqual({ Code: 12 });
    expect(store.read(ref("Motor"))?.value).toBe(unrelated);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(new Set(listener.mock.calls[0]?.[0].map(tagRefKey))).toEqual(new Set(
      ["Buffer", "Buffer[3]", "Buffer[3].Code"].map((path) => tagRefKey(ref(path))),
    ));
    expect(store.reset(ref("Buffer[3]"))).toBeUndefined();
    expect(store.read(ref("Buffer[3].Code"))?.value).toBe(2);
  });

  it("validates an entire structured write before touching any member", () => {
    const { store, ref } = fixture();
    expect(store.write(ref("Motor"), { Ready: true, Counter: "bad" }).ok).toBe(false);
    expect(store.read(ref("Motor.Ready"))?.value).toBe(false);
    expect(store.write(ref("Motor"), { Ready: true, Counter: 2 }).ok).toBe(true);
    expect(store.read(ref("Motor"))?.value).toEqual({ Ready: true, Counter: 2 });
  });

  it("links aliased faceplate members to their screen tags and isolates unaliased tags per instance", () => {
    const { store, scope, ref } = fixture();
    const localTags = [
      { name: "Local", dataType: "ChromDataType_Int" },
      { name: "Interface", dataType: "ChromDataType_Struct", member: { name: "Ready", dataType: "ChromDataType_Bool" } },
    ];
    store.registerInstance("instance-one", localTags, scope, { Local: "Speed", Interface: "Motor" });
    store.registerInstance("instance-two", localTags, scope);
    const linked = { scope: "instance-one", path: "Local" };
    expect(store.read(linked)?.value).toBe(5);
    expect(store.write(linked, 6, "io-field").ok).toBe(true);
    expect(store.read(ref("Speed"))?.value).toBe(6);
    expect(store.read({ scope: "instance-two", path: "Local" })?.value).toBe(0);
    expect(store.log.at(-1)).toMatchObject({ ref: ref("Speed"), oldValue: 5, newValue: 6, source: "io-field" });
    const linkedMember = { scope: "instance-one", path: "Interface.Ready" };
    expect(store.write(linkedMember, true).ok).toBe(true);
    expect(store.read(ref("Motor.Ready"))?.value).toBe(true);
    expect(store.read({ scope: "instance-two", path: "Interface.Ready" })?.value).toBe(false);
  });

  it("supplies the compiled member type for an exported array element that has no member schema", () => {
    const { store, scope, ref } = fixture();
    store.registerInstance("instance", [{
      name: "Local", dataType: "ChromDataType_Struct", member: { name: "Ready", dataType: "ChromDataType_Bool" },
    }], scope, { Local: "Buffer[4]" });
    const aliased = { scope: "instance", path: "Local.Ready" };
    expect(store.read(aliased)).toMatchObject({ value: false, ref: ref("Buffer[4].Ready") });
    expect(store.write(aliased, true).ok).toBe(true);
    expect(store.read(ref("Buffer[4].Ready"))?.value).toBe(true);
  });

  it("applies a scenario atomically and round-trips the modified scalar paths", () => {
    const { store, scope, ref } = fixture();
    store.write(ref("Speed"), 22);
    expect(store.applyScenario(scope, { Speed: 31, Enabled: "invalid" }).ok).toBe(false);
    expect(store.read(ref("Speed"))?.value).toBe(22);
    const listener = vi.fn<(changed: readonly TagRef[]) => void>();
    store.subscribe(listener);
    expect(store.applyScenario(scope, { "Buffer[3].Code": 7, Enabled: false }).ok).toBe(true);
    expect(store.read(ref("Speed"))?.value).toBe(5);
    expect(store.scenarioValues(scope)).toEqual({ "Buffer[3].Code": 7, Enabled: false });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.log.at(-1)?.source).toBe("scenario");
    store.reset();
    expect(store.scenarioValues(scope)).toEqual({});
  });

  it("changes the shared language tag and leaves it intact when values reset", () => {
    const { store, ref } = fixture();
    expect(store.read(ref("@CurrentLanguage"))?.value).toBe(1033);
    const listener = vi.fn<(changed: readonly TagRef[]) => void>();
    const unsubscribe = store.subscribe(listener);
    store.setLanguage("pl-PL");
    expect(store.read(ref("@CurrentLanguage"))?.value).toBe(1045);
    expect(listener.mock.calls[0]?.[0]).toContainEqual(store.resolve(ref("@CurrentLanguage")));
    expect(store.write(ref("@CurrentLanguage"), 1033).ok).toBe(false);
    expect(store.write(ref("@UserName"), "Viewer").ok).toBe(true);
    store.reset();
    unsubscribe();
    expect(store.read(ref("@UserName"))?.value).toBe("");
    expect(store.read(ref("@CurrentLanguage"))?.value).toBe(1045);
  });
});
