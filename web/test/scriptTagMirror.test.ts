import { describe, expect, it, vi } from "vitest";
import type { ScalarTagValue } from "../src/render/bindings/tagInput";
import { TagStore } from "../src/render/bindings/tagStore";
import { createScriptRuntime } from "../src/scripts/scriptRuntime";
import { ScriptTagMirror } from "../src/scripts/scriptTagMirror";

const userRef = new TagStore([]).resolve({ scope: "", path: "@UserName" });

it.each([10_000, 100_000])("bounds host history and retains no mirror writes after %i toggles", (count) => {
  const ref = { scope: "", path: "Bit" };
  const tables = [{ name: "Synthetic", path: "Synthetic.hmi.yml", tags: [
    { name: ref.path, dataType: "Bool", members: [] },
  ] }];
  const host = new TagStore(tables);
  const mirror = new ScriptTagMirror({ tables, startTime: 0 });
  let notifications = 0;
  const unsubscribe = [host, mirror.store].map((store) =>
    store.subscribe(([changed]) => {
      const time = Math.floor(notifications / 2) + 1;
      if (store !== (notifications % 2 === 0 ? host : mirror.store) || changed?.path !== ref.path ||
        store.tagTimestamp(ref) !== time || store.read(ref)?.value !== (time % 2 !== 0)) {
        throw new Error(`Out-of-order toggle notification at ${time}`);
      }
      notifications++;
    }));
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    for (let index = 1; index <= count; index++) {
      vi.setSystemTime(index);
      host.write(ref, index % 2 !== 0);
      mirror.synchronize({ values: host.snapshotScriptValues([ref]) });
    }
    expect(notifications).toBe(2 * count);
    expect(host.log).toHaveLength(2_000);
    expect(host.log.map(({ time }) => time)).toEqual(Array.from({ length: 2_000 }, (_, i) => count - 1_999 + i));
    expect(mirror.store.log).toEqual([]);
    expect(mirror.timestampOf(ref)).toBe(count);
    expect(mirror.store.read(ref)?.value).toBe(false);
    for (const stop of unsubscribe) stop();
    mirror.commitWrites([{ ref, value: true }]);
    expect(mirror.store.read(ref)?.value).toBe(true);
    expect(mirror.store.log).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
}, 15_000);

// Each family is replayed with an implicit default and a configured start. The
// captured literal stays available even when its scalar representation differs.
const scalars: readonly [type: string, zero: ScalarTagValue, literal: string, start: ScalarTagValue, edit: ScalarTagValue][] = [
  ["Bool", false, "0", false, true],
  ["Int", 0, "Int#-2", -2, 4],
  ["UDInt", 0, "12", 12, 9],
  ["LWord", 0, "16#FFFFFFFFFFFFFFFF", "18446744073709551615", 7],
  ["LInt", 0, "-9223372036854775808", "-9223372036854775808", -3],
  ["Real", 0, "2.5e-2", 0.025, -1.5],
  ["LReal", 0, "1e50", 1e50, -0.5],
  ["String[3]", "", "001", "001", "abc"],
  ["WChar", "", "Ł", "Ł", "a"],
  ["Time", 0, "T#1s", 1000, -50],
  ["LTime", 0, "LT#2us", 2000, "9223372036854775807"],
  ["Date", 0, "2028-02-29", "2028-02-29", "2026-01-01"],
  ["DateTime", 0, "DT#2028-02-29-12:34:56", "2028-02-29T12:34:56", "2026-01-01T10:00:00Z"],
  ["ChromDataType_LDT", 0, "2028-02-29T00:00Z", "2028-02-29T00:00Z", "2026-01-01T12:34Z"],
];

describe("replaying typed starts", () => {
  for (const [dataType, zero, literal, start, edit] of scalars) {
    for (const configured of [false, true]) {
      it(`restores the ${configured ? "configured" : "implicit"} ${dataType} start by delta and snapshot`, () => {
        const ref = { scope: "", path: "Value" };
        const tag = { name: ref.path, dataType, members: [], ...(configured && { startValue: literal }) };
        const tables = [{ name: "Synthetic", path: "Synthetic.hmi.yml", tags: [tag] }];
        const store = new TagStore(tables);
        const mirror = new ScriptTagMirror({ tables, startTime: 0 });
        const initial = configured ? start : zero;
        using clock = vi.spyOn(Date, "now").mockReturnValue(10);
        let time = 10;

        function verify(value: ScalarTagValue, timestamp: number | undefined) {
          const values = store.snapshotScriptValues();
          expect(values).toEqual(timestamp === undefined ? [] : [{ ref, value, timestamp, ...(value === initial && { reset: true }) }]);
          mirror.synchronize({ values: store.snapshotScriptValues([ref]) });
          const fresh = new ScriptTagMirror({ tables, startTime: 0, values });
          for (const tags of [store, mirror.store, fresh.store]) {
            const sample = tags.read(ref);
            expect(sample).toMatchObject({ dataType, value,
              source: value === edit ? "simulated" : configured ? "start" : "zero" });
            expect(sample?.startValue).toBe(configured ? literal : undefined);
            expect(tags.tagStartValue(ref)).toBe(initial);
            expect(tags.tagTimestamp(ref)).toBe(timestamp);
            expect(tags.isTriggerReady(ref)).toBe(configured || value === edit);
            expect(tags.scenarioValues("")).toEqual(value === edit ? { Value: edit } : {});
          }
        }

        verify(initial, undefined);
        for (const reset of [() => store.reset(ref), () => store.reset(), () => {
          expect(store.applyScenario("", {})).toEqual({ ok: true });
        }]) {
          clock.mockReturnValue(++time);
          expect(store.write(ref, edit)).toEqual({ ok: true });
          verify(edit, time);
          clock.mockReturnValue(++time);
          reset();
          verify(initial, time);
        }
      });
    }
  }
});

describe("replay validation", () => {
  it.each([
    ["DateTime", "0", "2028-02-29T12:34Z"],
    ["Date", "2026-02-29", "2028-02-29"],
    ["Int", "1.0", 5],
    ["USInt", "256", 12],
    ["Time", "1e2", 500],
    ["String[2]", "abc", "ok"],
  ] as const)("never accepts a malformed captured %s start (%s) as a default", (dataType, startValue, edit) => {
    const ref = { scope: "", path: "Value" };
    const tables = [{ name: "Synthetic", path: "Synthetic.hmi.yml", tags: [
      { name: ref.path, dataType, startValue, members: [] },
    ] }];
    const store = new TagStore(tables);
    expect(store.write(ref, edit)).toEqual({ ok: true });
    store.reset(ref);
    const values = store.snapshotScriptValues();
    expect(() => new ScriptTagMirror({ tables, startTime: 0, values })).toThrow("requires a valid");
  });

  it("only replays implicit temporal zero through the mirror", () => {
    const ref = { scope: "", path: "Until" };
    const tables = [{ name: "Synthetic", path: "Synthetic.hmi.yml", tags: [
      { name: ref.path, dataType: "DateTime", members: [] },
    ] }];
    const store = new TagStore(tables);
    expect(store.write(ref, 0).ok).toBe(false);
    expect(store.planScalarWrite(ref, 0).ok).toBe(false);
    expect(store.applyScenario("", { Until: 0 }).ok).toBe(false);
    for (const value of ["0", 0, 1, false]) {
      expect(store.applyScriptValues([{ ref, value, timestamp: 1 }]).ok).toBe(false);
    }
    expect(store.tagTimestamp(ref)).toBeUndefined();
  });

  it("blocks slices after an invalid mixed delta until a full snapshot replaces the mirror", () => {
    const ref = { scope: "placement", path: "Local" };
    const snapshot = { tables: [], startTime: 50, user: { name: "First", roles: [] } };
    const mirror = new ScriptTagMirror(snapshot);
    const registrations = [{ scope: ref.scope, upstream: "", aliases: {}, localTags: [
      { name: ref.path, dataType: "Int" }, { name: "Bad", dataType: "Date" },
    ] }];
    const delta = { registrations, language: "pl-PL", user: { name: "Next", roles: ["View"] },
      values: [{ ref, value: 7, timestamp: 100 }] };
    expect(() => mirror.synchronize({ ...delta, values: [
      ...delta.values, { ref: { ...ref, path: "Bad" }, value: "2026-02-29", timestamp: 100 },
    ] })).toThrow("requires a valid Date");
    expect(mirror.store.read(ref)?.value).toBe(0);
    expect(mirror.store.tagTimestamp(ref)).toBeUndefined();
    expect(() => mirror.synchronize(delta)).toThrow("full resynchronization");
    expect(() => mirror.commitWrites([{ ref, value: 9 }])).toThrow("full resynchronization");

    const handler = vi.fn(() => "ran");
    function run(active: ScriptTagMirror) {
      const context = createScriptRuntime({ store: active.store, timestampOf: active.timestampOf,
        commitWrites: active.commitWrites }).createContext("screen");
      return context.run({ scope: ref.scope, startTime: active.startTime }, handler);
    }
    expect(() => run(mirror)).toThrow("full resynchronization");
    expect(handler).not.toHaveBeenCalled();
    const fresh = new ScriptTagMirror({ ...snapshot, ...delta });
    expect(fresh.store.language).toBe(delta.language);
    expect(fresh.store.simulatedUser).toEqual(delta.user);
    expect(fresh.store.read(ref)?.value).toBe(7);
    expect(run(fresh)).toMatchObject({ ok: true, value: "ran" });
  });
});

describe("committing planned tag writes", () => {
  it("requires a fresh snapshot after a failed commit, including after a partial application", () => {
    const snapshot = { tables: [{
      name: "Synthetic", path: "Synthetic.hmi.yml",
      tags: [{ name: "Counter", dataType: "DInt", startValue: "4", members: [] }],
    }], startTime: 50 };
    const mirror = new ScriptTagMirror(snapshot);
    const ref = { scope: "", path: "Counter" };

    expect(() => mirror.commitWrites([{ ref, value: 7 }, { ref: { ...ref, path: "Missing" }, value: 8 }]))
      .toThrow("Tag Missing is unavailable.");
    expect(mirror.store.read(ref)?.value).toBe(7);
    expect(() => mirror.startTime).toThrow("full resynchronization");
    expect(() => mirror.commitWrites([{ ref, value: 8 }])).toThrow("full resynchronization");
    expect(() => mirror.timestampOf(ref)).toThrow("Script tags need a full resynchronization.");
    expect(() => mirror.synchronize({})).toThrow("Script tags need a full resynchronization.");
    expect(new ScriptTagMirror(snapshot).store.read(ref)?.value).toBe(4);
  });
});

describe("mirroring simulated users", () => {
  it("preserves a legacy username when no simulated user is supplied", () => {
    const mirror = new ScriptTagMirror({
      tables: [],
      startTime: 0,
      values: [{ ref: userRef, value: "Legacy user", timestamp: 10 }],
    });
    expect(mirror.store.simulatedUser).toBeUndefined();
    expect(mirror.store.read(userRef)?.value).toBe("Legacy user");
    expect(mirror.timestampOf(userRef)).toBe(10);

    mirror.synchronize({ user: { name: "Operator", roles: ["Operate"] } });
    mirror.synchronize({ user: null, values: [{ ref: userRef, value: "Another legacy user", timestamp: 20 }] });
    expect(mirror.store.simulatedUser).toBeUndefined();
    expect(mirror.store.read(userRef)?.value).toBe("Another legacy user");
    expect(mirror.timestampOf(userRef)).toBe(20);
  });

  it("keeps the explicit user name and preserves tag time on a role-only update", () => {
    const mirror = new ScriptTagMirror({
      tables: [],
      startTime: 0,
      user: { name: "Operator", roles: ["Operate"] },
      values: [{ ref: userRef, value: "Legacy user", timestamp: 10 }],
    });
    expect(mirror.store.read(userRef)?.value).toBe("Operator");
    const before = mirror.timestampOf(userRef);

    mirror.synchronize({ user: { name: "Operator", roles: ["Diagnose"] } });
    expect(mirror.store.simulatedUser).toEqual({ name: "Operator", roles: ["Diagnose"] });
    expect(mirror.store.read(userRef)?.value).toBe("Operator");
    expect(mirror.timestampOf(userRef)).toBe(before);
  });
});
