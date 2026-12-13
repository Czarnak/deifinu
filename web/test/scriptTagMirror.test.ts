import { describe, expect, it } from "vitest";
import { TagStore } from "../src/render/bindings/tagStore";
import { ScriptTagMirror } from "../src/scripts/scriptTagMirror";

const userRef = new TagStore([]).resolve({ scope: "", path: "@UserName" });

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
