import { describe, expect, it, vi } from "vitest";
import type { BundleTag, BundleTagTable } from "../src/bundle/types";
import { scenarioInstanceScope, TagStore, tagRefKey } from "../src/render/bindings/tagStore";
import type { TagRef } from "../src/render/bindings/tagStore";
import { ScriptTagMirror } from "../src/scripts/scriptTagMirror";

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
        tag("4", "Unknown", undefined, [tag("Calibration", "Int", "37"), tag("Limit", "Int", "52")]),
      ]),
      tag("Incomplete", "Unknown", undefined, [tag("Existing", "Int", "81")]),
      tag("UnspecifiedArray", "Unknown", undefined, [
        tag("2", "Unknown", undefined, [tag("Calibration", "Int", "185")]),
      ]),
    ],
  }, {
    path: "source/Project/Other/HMI tags/Demo.hmi.yml", name: "Demo", tags: [tag("Enabled", "Bool", "False")],
  }];
  const store = new TagStore(tables);
  const scope = store.screenScope(sourcePath);
  return { store, tables, scope, ref: (path: string) => ({ scope, path }) };
}

describe("simulator tag store", () => {
  it("keeps earlier log snapshots stable when the next write wraps the buffer", () => {
    const { store, ref } = fixture();
    const speed = ref("Speed");
    const empty = store.log;
    for (let value = 1; value <= 2_000; value++) store.write(speed, value);
    const full = store.log;
    store.write(speed, 2_001);
    expect(full[0]?.newValue).toBe(1);
    expect(full.at(-1)?.newValue).toBe(2_000);
    expect(empty).toHaveLength(0);
    expect(store.log[0]?.newValue).toBe(2);
    expect(store.log.at(-1)?.newValue).toBe(2_001);
  });

  it("evicts only the oldest changes and keeps ordered script diagnostics across wraparound", () => {
    const { store, ref } = fixture();
    const speed = ref("Speed");
    const enabled = ref("Enabled");
    using clock = vi.spyOn(Date, "now").mockReturnValue(100);
    store.write(enabled, false);
    clock.mockReturnValue(200);
    for (let value = 1; value <= 2_003; value++) store.write(speed, value, "script", "UpdateSpeed");
    expect(store.log).toHaveLength(2_000);
    expect(store.log[0]).toEqual({ time: 200, ref: speed, oldValue: 3, newValue: 4, source: "script", scriptName: "UpdateSpeed" });
    expect(store.log.at(-1)).toMatchObject({ oldValue: 2_002, newValue: 2_003 });
    expect(store.tagTimestamp(enabled)).toBe(100);
    expect(store.scenarioValues(speed.scope)).toEqual({ Enabled: false, Speed: 2_003 });
    store.reset(speed);
    expect(store.log.at(-1)).toMatchObject({ oldValue: 2_003, newValue: 5, source: "you" });
    expect(store.log[0]?.newValue).toBe(5);
  });

  it("mirrors canonical scalar leaves and authoritative write times", () => {
    const main = fixture();
    const worker = fixture();
    using clock = vi.spyOn(Date, "now").mockReturnValue(5_000);

    expect(main.store.write(main.ref("Motor"), { Ready: true, Counter: 8 }).ok).toBe(true);
    const values = main.store.snapshotScriptValues([main.ref("Motor"), main.ref("Motor.Ready")]);
    expect(values).toEqual([
      { ref: main.ref("Motor.Ready"), value: true, timestamp: 5_000 },
      { ref: main.ref("Motor.Counter"), value: 8, timestamp: 5_000 },
    ]);

    clock.mockReturnValue(5_120);
    worker.store.write(worker.ref("Motor.Ready"), true, "script");
    expect(worker.store.applyScriptValues(values).ok).toBe(true);
    expect(worker.store.read(worker.ref("Motor"))?.value).toEqual({ Ready: true, Counter: 8 });
    expect(worker.store.tagTimestamp(worker.ref("Motor"))).toBe(5_000);
    expect(worker.store.tagTimestamp(worker.ref("Motor.Ready"))).toBe(5_000);

    clock.mockReturnValue(6_000);
    main.store.reset(main.ref("Motor"));
    expect(main.store.snapshotScriptValues()).toContainEqual({
      ref: main.ref("Motor.Ready"), value: false, timestamp: 6_000, reset: true,
    });
  });

  it("plans a coerced scalar write through an alias without changing the store", () => {
    const { store, scope, ref } = fixture();
    const alias = { scope: "instance", path: "Local" };
    const speed = ref("Speed");
    store.registerInstance(alias.scope, [], scope, { Local: speed.path });
    using clock = vi.spyOn(Date, "now").mockReturnValue(5_000);
    expect(store.write(speed, 9)).toEqual({ ok: true });
    const revision = store.revision;
    const listener = vi.fn<(changed: readonly TagRef[]) => void>();
    store.subscribe(listener);
    clock.mockReturnValue(6_000);

    expect(store.planScalarWrite(alias, "2#101")).toEqual({ ok: true, ref: speed, value: 5 });
    expect(store.planScalarWrite(alias, "70000")).toEqual({
      ok: false, reason: "conversion", error: "Speed requires a valid Int value.",
    });
    expect(store.planScalarWrite(ref("Motor"), { Ready: true })).toMatchObject({ ok: false, reason: "invalid" });
    expect(store.read(alias)?.value).toBe(9);
    expect(store.revision).toBe(revision);
    expect(store.log).toEqual([{ ref: speed, oldValue: 5, newValue: 9, time: 5_000, source: "you" }]);
    expect(store.snapshotScriptValues()).toEqual([{ ref: speed, value: 9, timestamp: 5_000 }]);
    expect(store.scenarioValues(scope)).toEqual({ Speed: 9 });
    expect(listener).not.toHaveBeenCalled();
  });

  it("retires closed popup registrations and mirrored locals without retiring their shared aliases or saved placements", () => {
    const { store, tables, scope, ref } = fixture();
    const address = { rootScreen: sourcePath, route: [{ itemId: "faceplate", targetPath: "faceplate.json" }] };
    const persisted = scenarioInstanceScope(address);
    const locals = [{ name: "Local", dataType: "Int", startValue: "3" }, { name: "DeviceAlias", dataType: "Bool" }];
    store.registerInstance(persisted, locals, scope, { DeviceAlias: "Enabled" }, address);
    store.registerInstance("popup-outer", locals, scope, { DeviceAlias: "Enabled" }, undefined, "popup");
    store.registerInstance("popup-inner", [{ name: "OuterAlias", dataType: "Int" }], "popup-outer",
      { OuterAlias: "Local" }, undefined, "popup");
    const rootLocal = { scope: persisted, path: "Local" };
    const popupLocal = { scope: "popup-outer", path: "Local" };
    expect(store.write(rootLocal, 9)).toEqual({ ok: true });
    expect(store.write({ scope: "popup-inner", path: "OuterAlias" }, 12)).toEqual({ ok: true });
    expect(store.write({ scope: "popup-outer", path: "DeviceAlias" }, false)).toEqual({ ok: true });
    const worker = new ScriptTagMirror({ tables, startTime: 0, registrations: store.snapshotScriptRegistrations(),
      values: store.snapshotScriptValues() });
    expect(worker.store.read(popupLocal)?.value).toBe(12);
    const changed = vi.fn<(refs: readonly TagRef[]) => void>();
    const unsubscribe = store.subscribe(changed);
    store.retireInstanceNamespace("popup");
    unsubscribe();
    expect(changed).toHaveBeenCalledWith(expect.arrayContaining([popupLocal, { scope: "popup-inner", path: "" }]));
    expect(store.snapshotScriptRegistrations().map(({ scope }) => scope)).toEqual([persisted]);

    worker.synchronize({ removedScopes: ["popup-outer", "popup-inner", persisted] });
    for (const tags of [store, worker.store]) {
      expect(tags.read(popupLocal)).toBeUndefined();
      expect(tags.tagTimestamp(popupLocal)).toBeUndefined();
      expect(tags.read({ scope: "popup-inner", path: "OuterAlias" })).toBeUndefined();
      expect(tags.read(ref("Enabled"))?.value).toBe(false);
      expect(tags.scenarioInstanceValues(scope)).toEqual([{ ...address, values: { Local: 9 } }]);
    }
    expect(store.log).toContainEqual(expect.objectContaining({ ref: popupLocal, newValue: 12 }));
    store.registerInstance("popup-outer", locals, scope, { DeviceAlias: "Enabled" }, undefined, "popup");
    expect(store.read(popupLocal)?.value).toBe(3);
    expect(store.tagTimestamp(popupLocal)).toBeUndefined();
  });

  it.each([
    ["invalid calendar date", "Until", "2026-02-29T12:00Z"],
    ["overflow", "Flags", "18446744073709551616"],
    ["duplicate leaf", "Speed", 30],
    ["unavailable reference", "Missing", 25],
    ["non-leaf", "Motor", 0],
  ] as const)("rejects an invalid mirror batch (%s) without applying a preceding value", (_, path, value) => {
    const { store, ref } = fixture();
    const result = store.applyScriptValues([
      { ref: ref("Speed"), value: 25, timestamp: 1_000 },
      { ref: ref(path), value, timestamp: 1_000 },
    ]);
    expect(result.ok).toBe(false);
    expect(store.read(ref("Speed"))?.value).toBe(5);
    expect(store.tagTimestamp(ref("Speed"))).toBeUndefined();
    expect(store.snapshotScriptValues()).toEqual([]);
    expect(store.log).toEqual([]);
  });

  it("rejects a mirror reset that does not contain the declared start", () => {
    const { store, ref } = fixture();
    expect(store.applyScriptValues([{ ref: ref("Speed"), value: 10, reset: true, timestamp: 2 }]).ok).toBe(false);
    expect(store.read(ref("Speed"))?.value).toBe(5);
    expect(store.tagTimestamp(ref("Speed"))).toBeUndefined();
  });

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
    expect(store.read(ref("Buffer[4].Calibration"))?.value).toBe(37);
    expect(store.write(ref("Buffer[4].Limit"), 39).ok).toBe(true);
    store.registerInstance("instance", [{
      name: "Local", dataType: "ChromDataType_Struct", member: [
        { name: "Ready", dataType: "ChromDataType_Bool" },
        { name: "Calibration", dataType: "ChromDataType_Int" },
        { name: "Limit", dataType: "ChromDataType_Int" },
      ],
    }], scope, { Local: "Buffer[4]" });
    const aliased = { scope: "instance", path: "Local.Ready" };
    expect(store.read(aliased)).toMatchObject({ value: false, ref: ref("Buffer[4].Ready") });
    expect(store.write(aliased, true).ok).toBe(true);
    expect(store.read(ref("Buffer[4].Ready"))?.value).toBe(true);
    expect(store.read(ref("Buffer[4].Calibration"))?.value).toBe(37);
    expect(store.read(ref("Buffer[4].Limit"))).toMatchObject({ value: 39, source: "simulated" });
  });

  it("hydrates a partial device structure without masking declared start values or resetting edits", () => {
    const { store, scope, ref } = fixture();
    const compiled = [{
      name: "Local", dataType: "ChromDataType_Struct", member: [
        { name: "Existing", dataType: "ChromDataType_Int", startValue: "999" },
        { name: "Ready", dataType: "ChromDataType_Bool", startValue: "True" },
      ],
    }];
    expect(store.write(ref("Incomplete.Existing"), 83).ok).toBe(true);
    store.registerInstance("instance", compiled, scope, { Local: "Incomplete" });
    expect(store.read(ref("Incomplete.Existing"))).toMatchObject({ value: 83, source: "simulated" });
    expect(store.read(ref("Incomplete.Ready"))).toMatchObject({ value: false, source: "zero" });
    expect(store.read(ref("Incomplete"))?.value).toEqual({ Existing: 83, Ready: false });
    expect(store.inferredTags(scope)).toEqual([{ ref: ref("Incomplete.Ready"), dataType: "ChromDataType_Bool" }]);
    store.reset();
    expect(store.read(ref("Incomplete.Existing"))?.value).toBe(81);
  });

  it("shares an inferred alias with its exact device path and notifies the newly created parent", () => {
    const { store, scope, ref } = fixture();
    store.registerInstance("instance", [{
      name: "Local", dataType: "ChromDataType_Real", startValue: "11.1",
    }, {
      name: "Scalar", dataType: "ChromDataType_Int", startValue: "92",
    }], scope, { Local: "SyntheticOnly.Header.Speed", Scalar: "MissingScalar" });
    const path = "SyntheticOnly.Header.Speed";
    const alias = { scope: "instance", path: "Local" };
    expect(store.read(alias)).toMatchObject({ ref: ref(path), value: 0, source: "zero" });
    expect(store.read(ref("MissingScalar"))?.value).toBe(0);
    const listener = vi.fn<(changed: readonly TagRef[]) => void>();
    store.subscribe(listener);
    expect(store.write(alias, 2.5).ok).toBe(true);
    expect(store.read(ref(path))?.value).toBe(2.5);
    expect(listener).toHaveBeenLastCalledWith([ref(path), ref("SyntheticOnly.Header"), ref("SyntheticOnly")]);
    expect(store.applyScenario(scope, { [path]: 3.75 }).ok).toBe(true);
    expect(store.read(alias)?.value).toBe(3.75);
  });

  it("keeps the existing device entry for a bracket alias into a partially described array", () => {
    const { store, scope, ref } = fixture();
    store.registerInstance("instance", [{
      name: "Local", dataType: "ChromDataType_Struct", member: [
        { name: "Calibration", dataType: "ChromDataType_Int" },
        { name: "Ready", dataType: "ChromDataType_Bool" },
      ],
    }], scope, { Local: "UnspecifiedArray[2]" });
    expect(store.read({ scope: "instance", path: "Local.Calibration" })).toMatchObject({
      value: 185, ref: ref("UnspecifiedArray.2.Calibration"),
    });
    expect(store.read(ref("UnspecifiedArray[2].Ready"))?.value).toBe(false);
    expect(store.write({ scope: "instance", path: "Local.Calibration" }, 310).ok).toBe(true);
    expect(store.read(ref("UnspecifiedArray.2"))?.value).toEqual({ Calibration: 310, Ready: false });
  });

  it("uses the same indexed paths and aggregate keys for bracketed compiled member names", () => {
    const { store, scope, ref } = fixture();
    store.registerInstance("instance", [{
      name: "Flags", dataType: "ChromDataType_BoolArray", member: [
        { name: "[3]", dataType: "ChromDataType_Bool" },
        { name: "[-1,2]", dataType: "ChromDataType_Bool" },
      ],
    }], scope, { Flags: "Unlisted.Flags" });
    const alias = { scope: "instance", path: "Flags[3]" };
    expect(store.read(alias)).toMatchObject({ ref: ref("Unlisted.Flags[3]"), value: false });
    expect(store.write(alias, true).ok).toBe(true);
    expect(store.read(ref("Unlisted.Flags"))?.value).toEqual({ 3: true, "-1,2": false });
  });

  it("keeps conflicting inferred types unavailable and leaves explicitly typed device tags authoritative", () => {
    const { store, scope, ref } = fixture();
    const aliasedPath = "Unlisted.Value";
    store.registerInstance("first", [{ name: "Local", dataType: "ChromDataType_Bool" }], scope, { Local: aliasedPath });
    store.registerInstance("second", [{ name: "Local", dataType: "ChromDataType_Int" }], scope, { Local: aliasedPath });
    store.registerInstance("third", [{ name: "Local", dataType: "ChromDataType_Bool" }], scope, { Local: "Speed" });
    expect(store.read(ref(aliasedPath))).toBeUndefined();
    expect(store.read(ref("Unlisted"))?.value).toEqual({});
    expect(store.write(ref(aliasedPath), 1).ok).toBe(false);
    expect(store.inferredTags(scope)).toEqual([]);
    expect(store.read({ scope: "third", path: "Local" })).toMatchObject({ value: 5, dataType: "Int" });
  });

  it("does not use a local interface type to disambiguate duplicate device declarations", () => {
    const store = new TagStore([{ path: tagsPath, name: "Demo", tags: [
      tag("Duplicate", "Bool", "True"), tag("Duplicate", "Int", "1"),
    ] }]);
    const scope = store.screenScope(sourcePath);
    store.registerInstance("instance", [{
      name: "Local", dataType: "ChromDataType_Bool",
    }], scope, { Local: "Duplicate" });
    expect(store.read({ scope: "instance", path: "Local" })).toBeUndefined();
    expect(store.inferredTags(scope)).toEqual([]);
  });

  it("tracks explicit defaults independently of value changes, stale-write timestamps and unrelated devices", () => {
    const { store, scope, ref } = fixture();
    const bit = ref("Motor.Ready");
    const configured = ref("Enabled");
    const other = { scope: store.screenScope("Project/Other/Screens/Home.screen.hmi.yml"), path: "Enabled" };
    using clock = vi.spyOn(Date, "now").mockReturnValue(100);
    expect(store.isTriggerReady(bit)).toBe(false);
    expect(store.isTriggerReady(configured)).toBe(true);
    expect(store.write(other, false).ok).toBe(true);
    const changed = vi.fn<(refs: readonly TagRef[]) => void>();
    const unsubscribe = store.subscribe(changed);
    expect(store.write(bit, false).ok).toBe(true);
    unsubscribe();
    expect(changed).toHaveBeenCalledExactlyOnceWith([bit, ref("Motor")]);
    expect(store.isTriggerReady(bit)).toBe(true);
    expect(store.isTriggerReady(ref("Motor"))).toBe(true);
    expect(store.scenarioValues(scope)).toEqual({ "Motor.Ready": false });
    expect(store.log).toEqual([]);
    expect(store.applyScenario(scope, { Missing: false }).ok).toBe(false);
    expect(store.isTriggerReady(bit)).toBe(true);
    clock.mockReturnValue(200);
    store.reset(ref("Motor"));
    expect(store.isTriggerReady(bit)).toBe(false);
    expect(store.isTriggerReady(ref("Motor"))).toBe(false);
    expect(store.scenarioValues(scope)).toEqual({});
    expect(store.tagTimestamp(bit)).toBe(200);
    expect(store.applyScenario(scope, { "Motor.Ready": false, Enabled: true }).ok).toBe(true);
    expect(store.isTriggerReady(bit)).toBe(true);
    expect(store.scenarioValues(scope)).toEqual({ "Motor.Ready": false, Enabled: true });
    expect(store.applyScenario(scope, {}).ok).toBe(true);
    expect(store.isTriggerReady(bit)).toBe(false);
    expect(store.isTriggerReady(configured)).toBe(true);
    expect(store.scenarioValues(scope)).toEqual({});
    expect(store.scenarioValues(other.scope)).toEqual({ Enabled: false });
    expect(store.write(bit, false).ok).toBe(true);
    store.reset();
    expect(store.isTriggerReady(bit)).toBe(false);
    expect(store.scenarioValues(other.scope)).toEqual({});
    expect(store.log).toEqual([]);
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

  it("applies a scenario user and tags atomically, bypassing conflicting legacy user-name keys", () => {
    const { store, scope, ref } = fixture();
    const changed = vi.fn(() => ({
      user: store.simulatedUser, name: store.read(ref("@UserName"))?.value, enabled: store.read(ref("Enabled"))?.value,
    }));
    store.subscribe(changed);
    const user = { name: "Operator", roles: ["Start"] };
    expect(store.applyScenario(scope, { Enabled: false, Missing: 42 }, [], [], user).ok).toBe(false);
    expect(store.simulatedUser).toBeUndefined();
    expect(store.read(ref("Enabled"))?.value).toBe(true);
    expect(changed).not.toHaveBeenCalled();

    expect(store.applyScenario(scope, { Enabled: false, "@uSeRnAmE": 42, "@UserName": "Legacy" }, [], [], user))
      .toEqual({ ok: true });
    expect(changed).toHaveBeenCalledOnce();
    expect(changed.mock.results[0]?.value).toEqual({ user, name: "Operator", enabled: false });
    expect(store.applyScenario(scope, { "@USERNAME": "Legacy only", Enabled: false })).toEqual({ ok: true });
    expect(store.simulatedUser).toBeUndefined();
    expect(store.read(ref("@UserName"))?.value).toBe("Legacy only");
    expect(store.read(ref("Enabled"))?.value).toBe(false);
  });

  it("emits role-only updates without changing the user-name tag or its timestamp", () => {
    const { store, ref } = fixture();
    using clock = vi.spyOn(Date, "now").mockReturnValue(5_000);
    const roles = ["Read"];
    store.setSimulatedUser({ name: "Operator", roles });
    roles.push("External mutation");
    expect(store.simulatedUser).toEqual({ name: "Operator", roles: ["Read"] });
    const original = store.simulatedUser;
    const changed = vi.fn<(refs: readonly TagRef[]) => void>();
    store.subscribe(changed);
    clock.mockReturnValue(6_000);
    store.setSimulatedUser({ name: "Operator", roles: ["Read"] });
    expect(store.simulatedUser).toBe(original);
    expect(changed).not.toHaveBeenCalled();
    store.setSimulatedUser({ name: "Operator", roles: ["Read", "Write"] });
    expect(changed).toHaveBeenCalledExactlyOnceWith([]);
    expect(store.tagTimestamp(ref("@UserName"))).toBe(5_000);
  });

  it("keeps the active profile and aliases in sync across manual writes, logout, and reset", () => {
    const { store, scope, ref } = fixture();
    const nameRef = ref("@uSeRnAmE");
    const alias = { scope: "name-alias", path: "LocalUser" };
    store.registerInstance(alias.scope, [{ name: alias.path, dataType: "String" }], scope, { LocalUser: "@USERNAME" });
    store.setSimulatedUser({ name: "Operator", roles: ["Start"] });
    expect(store.write(nameRef, "Spoofed").ok).toBe(false);
    expect(store.write(alias, "Spoofed", "script").ok).toBe(false);
    store.reset(nameRef);
    store.reset(alias);
    expect(store.read(nameRef)?.value).toBe("Operator");
    expect(store.read(alias)?.value).toBe("Operator");

    store.setSimulatedUser({ name: " \t", roles: ["Should not survive logout"] }, "script", "LogOff");
    expect(store.simulatedUser).toEqual({ name: "", roles: [] });
    expect(store.read(nameRef)?.value).toBe("");
    expect(store.log.at(-1)).toMatchObject({ source: "script", scriptName: "LogOff" });
    store.setSimulatedUser({ name: "Operator", roles: ["Start"] });
    const reset = vi.fn(() => ({ user: store.simulatedUser, name: store.read(nameRef)?.value }));
    store.subscribe(reset);
    store.reset();
    expect(reset).toHaveBeenCalledOnce();
    expect(reset.mock.results[0]?.value).toEqual({ user: undefined, name: "" });
    expect(store.write(alias, "Legacy").ok).toBe(true);
    expect(store.read(nameRef)?.value).toBe("Legacy");
  });

  it("clears omitted instance values on a legacy scenario switch within the current device", () => {
    const { store, scope } = fixture();
    const localTags = [{ name: "Local", dataType: "ChromDataType_Int" }];
    store.registerInstance("current-instance", localTags, scope);
    store.registerInstance("other-instance", localTags, "other-device");
    const current = { scope: "current-instance", path: "Local" };
    const other = { scope: "other-instance", path: "Local" };
    expect(store.write(current, 22).ok).toBe(true);
    expect(store.write(other, 38).ok).toBe(true);

    expect(store.applyScenario(scope, { Speed: 11 }).ok).toBe(true);

    expect(store.read(current)?.value).toBe(0);
    expect(store.read(other)?.value).toBe(38);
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
