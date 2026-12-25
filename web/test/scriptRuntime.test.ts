import { describe, expect, it, vi } from "vitest";
import type { BundleTag, BundleTagTable } from "../src/bundle/types";
import { TagStore } from "../src/render/bindings/tagStore";
import { createScriptItemView, createScriptRuntime, ScriptApiGap, type ScriptTimerRequest } from "../src/scripts/scriptRuntime";
import { isScriptUiEffect, type ScriptUiEffect } from "../src/scripts/scriptWorkerProtocol";

const slice = { scope: "", startTime: 50 };
const scalar = (name: string, dataType: string, startValue: string): BundleTag => ({ name, dataType, startValue, members: [] });
const tables: BundleTagTable[] = [{
  name: "Synthetic",
  path: "Synthetic.hmi.yml",
  tags: [
    scalar("Bit", "Bool", "false"), scalar("Counter", "DInt", "4"), scalar("Long", "LInt", "0"),
    scalar("Unsigned", "UInt", "0"), scalar("Source", "Int", "72"), scalar("Target", "Int", "0"),
    scalar("Flags", "Word", "0"),
    { name: "Record", dataType: "Struct", members: [
      scalar("Active", "Bool", "false"),
      { name: "Nested", dataType: "Struct", members: [scalar("Ready", "Bool", "false")] },
    ] },
    { name: "Array", dataType: "RefArray", members: [scalar("0", "Int", "8"), scalar("1", "Int", "9")] },
  ],
}];

function fixture() {
  const store = new TagStore(tables);
  const context = createScriptRuntime({ store }).createContext("screen");
  return { store, context };
}

describe("Tier 1 script runtime", () => {
  it("provides callable and indexed trigger snapshots without recording them as process reads", () => {
    const { context } = fixture();
    const data = context.triggerDataArgument([
      { name: "Bit", value: false, changed: true, timeStamp: 650 },
      { name: "Absent", value: undefined, changed: false, timeStamp: undefined },
    ]);

    const result = context.run(slice, () => {
      const changed = data("Bit");
      const missing = data.Item(1);
      return {
        count: data.Count, sameItem: changed === data.Item("Bit"), name: changed?.Name, value: changed?.Value,
        changed: changed?.HasChanged, quality: changed?.QualityCode, timeStamp: changed?.TimeStamp,
        missingValue: missing?.Value, missingChanged: missing?.HasChanged, missingQuality: missing?.QualityCode,
        missingTime: missing?.TimeStamp, outOfRange: data.Item(2),
      };
    });

    expect(result).toMatchObject({ ok: true, value: {
      count: 2, sameItem: true, name: "Bit", value: false, changed: true, quality: 0xc0, timeStamp: new Date(650),
      missingValue: undefined, missingChanged: false, missingQuality: 0, missingTime: 0, outOfRange: undefined,
    }, effects: { reads: [] } });
  });

  it("attributes automatic dependencies to canonical tag reads instead of write metadata", () => {
    const { store, context } = fixture();
    store.registerInstance("instance", [], "", {
      Bit: "Bit", Member: "Source", Counter: "Counter", Source: "Source", Target: "Target", Flags: "Flags",
    });
    const result = context.run({ ...slice, scope: "instance" }, () => {
      const { Tags } = context.globals;
      Tags("Bit").Read();
      Tags.CreateTagSet(["Member"]).Read();
      Tags.SysFct.IncreaseTag("Counter", 1);
      Tags.SysFct.ShiftAndMask("Source", "Target", 3, 2478);
      Tags.SysFct.SetTagValue("Flags", 2);
    });

    expect(result.ok).toBe(true);
    expect(result.effects.reads).toEqual([
      { scope: "", path: "Bit" }, { scope: "", path: "Source", accessPath: "Member" }, { scope: "", path: "Counter" },
      { scope: "", path: "Source" },
    ]);
    expect(result.effects.writes.map(({ path }) => path)).toEqual(["Counter", "Target", "Flags"]);
  });

  it("uses buffered tag values and returns canonical writes under the original in-scope paths", () => {
    const store = new TagStore(tables);
    const context = createScriptRuntime({ store, timestampOf: ({ path }) => path === "Counter" ? 600 : undefined })
      .createContext("screen");
    const result = context.run(slice, () => {
      const { Tags } = context.globals;
      const tag = Tags.Item("Counter");
      const before = tag.Read();
      expect(tag.Name).toBe("Counter");
      expect(tag.Quality).toBe(0xc0);
      expect(tag.QualityCode).toBe(0xc0);
      expect(tag.TimeStamp).toEqual(new Date(600));
      tag.Value = "12";
      expect(store.read({ ...slice, path: "Counter" })?.value).toBe(4);
      expect(tag.Write()).toBe(0);
      expect(tag.LastError).toBe(0);
      return before;
    });
    expect(result).toMatchObject({
      ok: true, value: 4, effects: {
        reads: [{ scope: "", path: "Counter" }],
        writes: [{ path: "Counter", ref: { scope: "", path: "Counter" }, previousValue: 4, value: 12 }],
      },
    });
  });

  it("handles all tag system functions with exact signed, unsigned, mask and device-only behavior", () => {
    const { store, context } = fixture();
    const result = context.run(slice, () => {
      const sys = context.globals.Tags.SysFct;
      expect(sys.SetTagValue("Counter", 6)).toBe(0);
      expect(sys.IncreaseTag("Counter", 7)).toBe(0);
      expect(sys.DecreaseTag("Counter", 5)).toBe(0);
      expect(sys.SetBitInTag("Long", 63)).toBe(0);
      expect(sys.ResetBitInTag("Long", 63)).toBe(0);
      expect(sys.InvertBitInTag(context.globals.Tags("Long"), 63)).toBe(0);
      expect(sys.InvertBitInTag("Long", 64)).not.toBe(0);
      expect(sys.SetBitInTag("Unsigned", 0)).not.toBe(0);
      expect(sys.SetBitInTag("Flags", 15)).toBe(0);
      expect(sys.ShiftAndMask("Source", "Target", 3, 2478)).toBe(0);
      expect(sys.ShiftAndMask("Source", "Target", -1, 0xffff)).toBe(0);
      expect(sys.ShiftAndMask("Source", "Counter", 0, 0xffff)).not.toBe(0);
      expect(sys.UpdateTag(7)).not.toBe(0);
      expect(sys.ChangeDBName("SyntheticData", "SyntheticBlock")).toBeInstanceOf(Promise);
    });
    expect(result.ok).toBe(true);
    expect(store.read({ scope: "", path: "Counter" })?.value).toBe(8);
    expect(store.read({ scope: "", path: "Unsigned" })?.value).toBe(0);
    expect(store.read({ scope: "", path: "Flags" })?.value).toBe(32768);
    expect(store.read({ scope: "", path: "Long" })?.value).toBe("-9223372036854775808");
    expect(store.read({ scope: "", path: "Target" })?.value).toBe(144);
    expect(result.effects.problems.filter(({ code }) => code === "not-simulated")).toHaveLength(2);
  });

  it("replays three write-and-read clicks using the committed value inside each handler", () => {
    const { store, context } = fixture();
    const ref = { scope: "", path: "Counter" };
    expect(store.write(ref, 0).ok).toBe(true);

    const clicks = [1, 2, 1].map((value) => {
      const read = context.run(slice, () => {
        const tag = context.globals.Tags(ref.path);
        expect(tag.Write(value)).toBe(0);
        return tag.Read();
      });
      return { read, settled: store.read(ref)?.value };
    });

    expect(clicks.map(({ read, settled }) => [read.ok && read.value, settled])).toEqual([[0, 1], [1, 2], [2, 1]]);
  });

  it("shares one ordered write chain across an alias and a canonical name", () => {
    const { store, context } = fixture();
    const ref = { scope: "", path: "Counter" };
    store.registerInstance("instance", [], "", { Alias: ref.path, Counter: ref.path });
    const { Tags } = context.globals;
    const result = context.run({ ...slice, scope: "instance" }, () => {
      expect(Tags("Alias").Write("12")).toBe(0);
      expect(Tags(ref.path).Write(0)).toBe(0);
      return Tags("Alias").Read();
    });

    expect(result).toMatchObject({ ok: true, value: 4, effects: { writes: [
      { path: "Alias", ref, previousValue: 4, value: 12 },
      { path: ref.path, ref, previousValue: 12, value: 0 },
    ] } });
    expect(store.read(ref)?.value).toBe(0);
  });

  it("reports conversion errors in wait mode and silently drops invalid no-wait values with a diagnostic", () => {
    const { store, context } = fixture();
    const { Tags, HMIRuntime } = context.globals;
    const { hmiWriteWait } = Tags.Enums.hmiWriteType;
    const result = context.run(slice, () => {
      const tag = Tags("Counter");
      expect(tag.Write("invalid")).toBe(0);
      expect(tag.LastError).toBe(0);
      expect(tag.ErrorDescription).toBe("");
      expect(tag.Write("invalid", hmiWriteWait)).toBe(0x8010_340f);
      expect(tag.LastError).toBe(0x8010_340f);
      expect(tag.ErrorDescription).toBe("Conversion not allowed.");
      expect(HMIRuntime.GetDetailedErrorDescription(tag.LastError)).toBe(tag.ErrorDescription);
      expect(Tags.SysFct.SetTagValue("Counter", "invalid")).toBe(2);
      expect(Tags("@CurrentLanguage").Write("invalid")).toBe(2);
      return tag.Read();
    });

    expect(result).toMatchObject({ ok: true, value: 4, effects: { writes: [] } });
    expect(result.effects.problems.map(({ code }) => code)).toEqual([
      "tag-write-conversion-ignored", "invalid-tag-value", "invalid-tag-value", "invalid-tag-value",
    ]);
    expect(store.log).toEqual([]);
  });

  it("commits writes even when a handler throws", () => {
    const { store, context } = fixture();
    const failure = new Error("Handler failed");
    const result = context.run(slice, () => {
      context.globals.Tags("Counter").Write(7);
      throw failure;
    });

    expect(result).toMatchObject({ ok: false, error: failure, effects: { writes: [{ value: 7 }] } });
    expect(store.read({ scope: "", path: "Counter" })?.value).toBe(7);
  });

  it("commits on close once and ignores a stale lease while a newer lease is active", () => {
    const { store, context } = fixture();
    const ref = { scope: "", path: "Counter" };
    const first = context.begin(slice);
    const tag = context.globals.Tags(ref.path);
    tag.Write(5);
    expect(store.read(ref)?.value).toBe(4);
    first.close();
    first.close();

    const second = context.begin(slice);
    tag.Write(6);
    first.close();
    expect(tag.Read()).toBe(5);
    expect(store.read(ref)?.value).toBe(5);
    second.close();
    expect(store.read(ref)?.value).toBe(6);
    expect(store.log.map(({ newValue }) => newValue)).toEqual([5, 6]);
  });

  it("flushes the queue on hmiWriteWait and reports unknown write types as no-wait", () => {
    const { store, context } = fixture();
    const { Tags, HMIRuntime } = context.globals;
    const { hmiWriteWait, hmiWriteNoWait } = HMIRuntime.Tags.Enums.hmiWriteType;
    const result = context.run(slice, () => {
      const tag = Tags("Counter");
      expect(Tags("Bit").Write(true, hmiWriteNoWait)).toBe(0);
      expect(tag.Write(7, hmiWriteWait)).toBe(0);
      expect(Tags("Bit").Read()).toBe(true);
      expect(tag.Read()).toBe(7);
      expect(tag.Write(8, 99)).toBe(0);
      return tag.Read();
    });

    expect(result).toMatchObject({ ok: true, value: 7, effects: {
      writes: [{ previousValue: false, value: true }, { previousValue: 4, value: 7 }, { previousValue: 7, value: 8 }],
      problems: [{
        code: "invalid-tag-value",
        message: "Tags().Write received an unsupported write type; using hmiWriteNoWait.",
      }],
    } });
    expect(store.read({ scope: "", path: "Counter" })?.value).toBe(8);
  });

  it("flushes direct reads and forwards the read type through a TagSet", () => {
    const { store, context } = fixture();
    const { Tags } = context.globals;
    const { hmiReadCache, hmiReadDirect } = Tags.Enums.hmiReadType;
    const result = context.run(slice, () => {
      const tag = Tags("Counter");
      const set = Tags.CreateTagSet(["Counter", "Bit"]);
      expect(tag.Write(7)).toBe(0);
      expect(tag.Read(hmiReadCache)).toBe(4);
      expect(tag.Read(99)).toBe(4);
      expect(tag.Read(hmiReadDirect)).toBe(7);
      expect(Tags("Bit").Write(true)).toBe(0);
      expect(tag.Write(9)).toBe(0);
      set.Read(hmiReadDirect);
      return [set.Item(0)?.Value, set.Item(1)?.Value, tag.Read()];
    });

    expect(result).toMatchObject({ ok: true, value: [9, true, 9], effects: {
      problems: [{
        code: "invalid-tag-value",
        message: "Tags().Read received an unsupported read type; using hmiReadCache.",
      }],
    } });
    expect(store.log.map(({ newValue }) => newValue)).toEqual([7, true, 9]);
  });

  it("commits the FIFO queue after successful system functions and leaves failed operations deferred", () => {
    const { store, context } = fixture();
    const { Tags } = context.globals;
    const result = context.run(slice, () => {
      const sys = Tags.SysFct;
      expect(Tags("Bit").Write(true)).toBe(0);
      expect(sys.SetTagValue("Counter", "invalid")).toBe(2);
      expect(Tags("Bit").Read()).toBe(false);
      expect(sys.SetTagValue("Counter", 10)).toBe(0);
      expect(Tags("Bit").Read()).toBe(true);
      expect(Tags("Counter").Read()).toBe(10);
      expect(sys.IncreaseTag("Counter", 1)).toBe(0);
      expect(Tags("Counter").Read()).toBe(11);
      expect(Tags("Counter").Write(13)).toBe(0);
      expect(sys.DecreaseTag("Counter", 1)).toBe(0);
      expect(Tags("Counter").Read()).toBe(12);
      expect(sys.SetBitInTag("Flags", 0)).toBe(0);
      expect(Tags("Flags").Read()).toBe(1);
      expect(sys.SetBitInTag("Flags", 2)).toBe(0);
      expect(Tags("Flags").Read()).toBe(5);
      expect(sys.ResetBitInTag("Flags", 2)).toBe(0);
      expect(Tags("Flags").Read()).toBe(1);
      expect(sys.InvertBitInTag("Flags", 2)).toBe(0);
      expect(Tags("Flags").Read()).toBe(5);
      expect(sys.ShiftAndMask("Source", "Target", 3, 0xffff)).toBe(0);
      return Tags("Target").Read();
    });

    expect(result).toMatchObject({ ok: true, value: 9 });
    expect(result.effects.writes.map(({ previousValue, value }) => [previousValue, value])).toEqual([
      [false, true], [4, 10], [10, 11], [11, 13], [13, 12],
      [0, 1], [1, 5], [5, 1], [1, 5], [0, 9],
    ]);
    expect(store.read({ scope: "", path: "Counter" })?.value).toBe(12);
    expect(store.read({ scope: "", path: "Flags" })?.value).toBe(5);
  });

  it("reports missing tags without throwing, supports scalar paths, and refuses whole arrays", () => {
    const { context } = fixture();
    const result = context.run(slice, () => {
      const { Tags, HMIRuntime } = context.globals;
      const missing = Tags("Absent");
      expect(missing.Read()).toBeUndefined();
      expect(missing.TimeStamp).toBe(0);
      expect(missing.LastError).not.toBe(0);
      expect(missing.ErrorDescription).toContain("Absent");
      expect(HMIRuntime.GetDetailedErrorDescription(missing.LastError)).toMatch(/unavailable/i);
      expect(missing.Write(true)).not.toBe(0);
      expect(Tags("Record.Active").Write(true)).toBe(0);
      expect(Tags("Array[1]").Read()).toBe(9);
      expect(Tags("Array").Read()).toBeUndefined();
      expect(Tags("Array").Write({ "0": 12 })).not.toBe(0);
    });
    if (!result.ok) throw new Error("Structured tag invocation failed.", { cause: result.error });
    expect(result.effects.problems.map(({ code }) => code)).toEqual([
      "unresolved-tag", "unresolved-tag", "invalid-tag-value", "invalid-tag-value",
    ]);
  });

  it("reads and writes TagSets through stable handles and resolves an alias per invocation", () => {
    const { store } = fixture();
    store.registerInstance("first", [], "", { Member: "Source" });
    store.registerInstance("second", [], "", { Member: "Target" });
    const context = createScriptRuntime({ store }).createContext("faceplate");
    const first = context.run({ ...slice, scope: "first" }, () => {
      const tags = context.globals.Tags.CreateTagSet(["Member"]);
      tags.Read();
      expect(tags.Count).toBe(1);
      expect(tags.Item(0)?.Value).toBe(72);
      const [counter] = tags.Add([["Counter", 7]]);
      expect(counter?.Value).toBe(7);
      tags.Remove("Counter");
      expect(tags.Item("Counter")).toBeUndefined();
      const member = tags("Member")!;
      member.Value = 11;
      tags.Write();
      return member;
    });
    expect(first).toMatchObject({
      ok: true, effects: { writes: [{ path: "Member", ref: { scope: "", path: "Source" }, value: 11 }] },
    });
    if (!first.ok) throw new Error("The first invocation failed.");
    const second = context.run({ ...slice, scope: "second" }, () => first.value.Read());
    expect(second).toMatchObject({ ok: true, value: 0, effects: {
      reads: [{ scope: "", path: "Target", accessPath: "Member" }],
    } });
  });

  it("captures interface arguments at RaiseEvent time without exposing a destination", () => {
    const { store } = fixture();
    const runtime = createScriptRuntime({ store });
    const context = runtime.createContext("faceplate");
    const report = context.run(slice, () => {
      const params = { Code: 17, Samples: [1, 2] };
      context.globals.Faceplate.RaiseEvent("Pulse", params);
      params.Code = 23;
      params.Samples.push(3);
      context.globals.Faceplate.RaiseEvent("Reset");
    });
    expect(report).toMatchObject({ ok: true, effects: { raisedEvents: [
      { name: "Pulse", params: { Code: 17, Samples: [1, 2] } }, { name: "Reset", params: {} },
    ] } });
    const screen = runtime.createContext("screen");
    expect(screen.run(slice, () => screen.globals.Faceplate.RaiseEvent("Pulse", { Code: 17 })).ok).toBe(false);
  });

  it("limits event bursts per invocation and admits later independent events", () => {
    const { store } = fixture();
    const context = createScriptRuntime({ store }).createContext("faceplate");
    const burst = context.run(slice, () => {
      for (let i = 0; i < 65; i++) context.globals.Faceplate.RaiseEvent("Pulse");
    });
    expect(burst.ok).toBe(false);
    if (!burst.ok) expect(burst.error).toHaveProperty("message", expect.stringContaining("RaiseEvent"));
    expect(burst.effects.raisedEvents).toHaveLength(64);
    expect(context.run(slice, () => context.globals.Faceplate.RaiseEvent("Pulse")).ok).toBe(true);
  });

  it("uses the current faceplate instance for shared handles, aliases, local tags and named items", () => {
    const { store } = fixture();
    store.registerInstance("first", [{ name: "Local", dataType: "Int", startValue: "2" }], "", { Member: "Source" });
    store.registerInstance("second", [{ name: "Local", dataType: "Int", startValue: "3" }], "", { Member: "Target" });
    const context = createScriptRuntime({ store }).createContext("faceplate");
    const { Faceplate, Tags } = context.globals;
    const initialized = context.run({ ...slice, scope: "first" }, () => Tags.CreateTagSet(["Local"]));
    if (!initialized.ok) throw new Error("Could not initialize the shared tag set.", { cause: initialized.error });
    const tags = initialized.value;
    const items = Faceplate.Items as (name: string) => { Text: string };
    const invoke = (scope: string, label: string, memberBefore: number, localBefore: number) => context.run({
      ...slice, scope, faceplateProperties: { "Display Name": label },
      items: createScriptItemView({ items: [{
        nodeId: `${scope}/status`, name: "Status", values: { Text: "Previous status" }, writable: ["Text"],
      }] }),
    }, () => {
      expect(Tags("Member").Read()).toBe(memberBefore);
      expect(Tags.Item("Local").Read()).toBe(localBefore);
      const [member] = tags.Add("Member");
      tags.Read();
      expect(member?.Value).toBe(memberBefore);
      tags.Remove("Member");
      tags.Item("Local")!.Value = localBefore + 10;
      tags.Write();
      expect(Tags.SysFct.InvertBitInTag(member, 0)).toBe(0);
      const title = Faceplate.Properties["Display Name"];
      if (typeof title !== "string") throw new Error("Expected an instance display name.");
      items("Status").Text = title;
      return title;
    });

    expect(invoke("first", "First", 72, 2)).toMatchObject({ ok: true, value: "First", effects: {
      writes: [
        { path: "Local", ref: { scope: "first", path: "Local" }, value: 12 },
        { path: "Member", ref: { scope: "", path: "Source" }, value: 73 },
      ],
      itemWrites: [{ nodeId: "first/status", property: "Text", value: "First" }],
    } });
    expect(invoke("second", "Second", 0, 3)).toMatchObject({ ok: true, value: "Second", effects: {
      writes: [
        { path: "Local", ref: { scope: "second", path: "Local" }, value: 13 },
        { path: "Member", ref: { scope: "", path: "Target" }, value: 1 },
      ],
      itemWrites: [{ nodeId: "second/status", property: "Text", value: "Second" }],
    } });
    expect(store.read({ scope: "", path: "Source" })?.value).toBe(73);
    expect(store.read({ scope: "first", path: "Local" })?.value).toBe(12);
  });

  it("reads exact declared faceplate property names and protects their nested values", () => {
    const context = createScriptRuntime({ store: new TagStore(tables) }).createContext("faceplate");
    const properties = context.globals.Faceplate.Properties;
    const faceplateSlice = { ...slice, faceplateProperties: {
      "Title Text": "Display text", "Exact.Name": 4, Unresolved: undefined, Options: { Nested: { Enabled: true } },
    } };
    const read = context.run(faceplateSlice, () => {
      const options = properties.Options;
      if (typeof options !== "object" || typeof options.Nested !== "object") throw new Error("Expected record.");
      return {
        caption: properties["Title Text"], dotted: properties["Exact.Name"], unresolved: properties.Unresolved,
        declared: "Unresolved" in properties, missing: "Missing" in properties,
        mutated: Reflect.set(options.Nested, "Enabled", false), enabled: options.Nested.Enabled,
      };
    });
    expect(read).toMatchObject({ ok: true, value: {
      caption: "Display text", dotted: 4, unresolved: undefined, declared: true, missing: false,
      mutated: false, enabled: true,
    } });
    const missing = context.run(faceplateSlice, () => properties.Missing);
    expect(missing).toMatchObject({ ok: false, error: { path: "Faceplate.Properties[Missing]" } });
    const write = context.run(faceplateSlice, () => Reflect.set(properties, "Title Text", "Change"));
    expect(write).toMatchObject({ ok: false, error: { path: "Faceplate.Properties[Title Text]" } });
  });

  it("keeps local edits to a structured Read result out of the tag store", () => {
    const { store, context } = fixture();
    const result = context.run(slice, () => {
      const record = context.globals.Tags("Record").Read();
      if (typeof record !== "object" || typeof record.Nested !== "object") {
        throw new Error("Expected a nested record value.");
      }
      const local = record.Nested as { Ready: boolean };
      local.Ready = true;
      return local.Ready;
    });
    expect(result).toMatchObject({ ok: true, value: true, effects: {
      reads: [{ scope: "", path: "Record" }], writes: [],
    } });
    expect(store.read({ scope: "", path: "Record.Nested.Ready" })?.value).toBe(false);
    expect(store.read({ scope: "", path: "Record" })?.value).toEqual({ Active: false, Nested: { Ready: false } });
    expect(store.log).toEqual([]);
  });

  it("rejects unknown API keys and one-key lookalikes without affecting the next invocation", () => {
    const { context } = fixture();
    const first = context.run(slice, () => {
      const root = context.globals.HMIRuntime as unknown as Record<string, unknown>;
      return root["Tags.SysFct.SetTagValue"];
    });
    expect(first.ok).toBe(false);
    if (!first.ok) {
      expect(first.error).toBeInstanceOf(ScriptApiGap);
      expect(first.error).toMatchObject({ path: "HMIRuntime[Tags.SysFct.SetTagValue]" });
    }
    const second = context.run(slice, () => context.globals.Tags("Counter").Read());
    expect(second).toMatchObject({ ok: true, value: 4 });
  });

  it("stops a faceplate invocation at the documented database name restriction", () => {
    const context = createScriptRuntime({ store: new TagStore(tables) }).createContext("faceplate");
    const result = context.run(slice, () => context.globals.Tags.SysFct.ChangeDBName("SyntheticData", "SyntheticBlock"));
    expect(result).toMatchObject({ ok: false, error: { path: "Tags.SysFct.ChangeDBName" } });
    expect(result.effects.problems).toEqual([]);
  });

  it("returns success and records placement-relative focus from a faceplate script", () => {
    const context = createScriptRuntime({ store: new TagStore(tables) }).createContext("faceplate");
    const { HMIRuntime } = context.globals;
    const result = context.run(slice, () => {
      HMIRuntime.Trace("before");
      const code = HMIRuntime.UI.SysFct.SetFocusOnElement("InnerField");
      HMIRuntime.Trace(`code=${code}`);
      return code;
    });

    expect(result).toMatchObject({ ok: true, value: 0, effects: {
      ui: [{ kind: "focus", path: "InnerField" }],
      traces: [{ message: "before" }, { message: "code=0" }],
      problems: [],
    } });
  });

  it("reports screen transitions, pop-ups, language and focus as ordered worker intents", () => {
    const { context } = fixture();
    const { UI, HMIRuntime } = context.globals;
    const result = context.run(slice, () => {
      expect(UI.SysFct.ChangeScreen("Overview", "")).toBe(0);
      expect(HMIRuntime.UI.SysFct.ChangeScreen("Detail", "~/Frame")).toBe(0);
      expect(UI.SysFct.OpenScreenInPopup("Details", "Detail", true, "", -12, 24, false, "~/Frame")).toBe(0);
      expect(UI.SysFct.OpenScreenInPopup("Unlinked", "Detail", false, "Caption", 0, 0, true)).toBe(0);
      expect(UI.SysFct.ClosePopup("/Details")).toBe(0);
      expect(UI.SysFct.SetLanguage(1033)).toBe(0);
      expect(UI.SysFct.SetFocusOnElement("Input")).toBe(0);
      UI.RootWindow.InteractiveZooming = false;
    });

    expect(result.ok).toBe(true);
    expect(result.effects.ui).toEqual([
      { kind: "changeScreen", screen: "Overview", window: "" },
      { kind: "changeScreen", screen: "Detail", window: "~/Frame" },
      { kind: "openPopup", name: "Details", screen: "Detail", toggleOpen: true, caption: "",
        left: -12, top: 24, hideCloseButton: false, parentScreenPath: "~/Frame" },
      { kind: "openPopup", name: "Unlinked", screen: "Detail", toggleOpen: false, caption: "Caption",
        left: 0, top: 0, hideCloseButton: true },
      { kind: "closePopup", path: "/Details" },
      { kind: "language", lcid: 1033 },
      { kind: "focus", path: "Input" },
    ] satisfies ScriptUiEffect[]);
    expect(result.effects.problems.map(({ code }) => code)).toEqual(["ui-call-ignored"]);
  });

  it("rejects malformed effect payloads and keeps invalid UI call arguments out of reports", () => {
    const { context } = fixture();
    const { UI } = context.globals;
    const result = context.run(slice, () => [
      UI.SysFct.OpenScreenInPopup("Details", "Detail", true, "", 3.5, 0, false),
      UI.SysFct.OpenScreenInPopup("Details", "Detail", true, "", 0, -0x8000_0001, false),
      UI.SysFct.SetLanguage(0x1_0000_0000),
    ]);

    expect(result).toMatchObject({ ok: true, value: [2, 2, 2], effects: { ui: [] } });
    expect(result.effects.problems.map(({ code }) => code)).toEqual([
      "invalid-ui-arguments", "invalid-ui-arguments", "invalid-ui-arguments",
    ]);
    expect(isScriptUiEffect({ kind: "focus", path: "Input", extra: true })).toBe(false);
    expect(isScriptUiEffect({ kind: "changeScreen", screen: "Detail", window: { path: "~/Frame" } })).toBe(false);
    expect(isScriptUiEffect({ kind: "language", lcid: "1033" })).toBe(false);
    expect(isScriptUiEffect({ kind: "language", lcid: 0xffff_ffff })).toBe(true);
  });

  it("keeps screen navigation unavailable to faceplates and asynchronous variants unsupported", () => {
    const { store, context } = fixture();
    const faceplate = createScriptRuntime({ store }).createContext("faceplate");
    const denied = faceplate.run(slice, () => faceplate.globals.UI.SysFct.ChangeScreen("Overview", ""));
    expect(denied).toMatchObject({ ok: false, error: { path: "HMIRuntime.UI.SysFct.ChangeScreen" }, effects: { ui: [] } });

    const obsolete = context.run(slice, () => {
      const sys = context.globals.UI.SysFct as unknown as Readonly<Record<string, unknown>>;
      return sys.ChangeScreenAsync;
    });
    expect(obsolete).toMatchObject({
      ok: false, error: { path: "HMIRuntime.UI.SysFct.ChangeScreenAsync" }, effects: { ui: [] },
    });
  });

  it("uses exact simulated roles and logs off immediately through UserManagement", () => {
    const { store, context } = fixture();
    const { HMIRuntime, Tags, UI } = context.globals;
    const roles = HMIRuntime.UserManagement;
    expect(context.run(slice, () => roles.HasUserRole("Viewer"))).toMatchObject({ ok: true, value: true });

    store.setSimulatedUser({ name: "Synthetic viewer", roles: ["Viewer"] });
    const result = context.run(slice, () => {
      const before = [roles.HasUserRole("Viewer"), roles.HasUserRole("viewer"), Tags("@UserName").Read()];
      expect(UI.UserManagement.SysFct.ShowLoginDialog()).toBe(0);
      expect(Tags("@UserName").Read()).toBe("Synthetic viewer");
      expect(HMIRuntime.UI.SysFct.LogOff()).toBe(0);
      expect(Tags("Counter").Write(6)).toBe(0);
      return { before, after: [roles.HasUserRole("Viewer"), Tags("@UserName").Read(), Tags("Counter").Read()] };
    });

    expect(result).toMatchObject({ ok: true, value: {
      before: [true, false, "Synthetic viewer"], after: [false, "", 4],
    }, effects: { ui: [{ kind: "login" }, { kind: "logout" }], writes: [{ previousValue: 4, value: 6 }] } });
    expect(store.simulatedUser).toEqual({ name: "", roles: [] });
    expect(store.read({ scope: "", path: "Counter" })?.value).toBe(6);
    expect(context.run(slice, () => roles.HasUserRole("Viewer"))).toMatchObject({ ok: true, value: false });
    expect(isScriptUiEffect({ kind: "login", name: "Synthetic viewer" })).toBe(false);
    expect(isScriptUiEffect({ kind: "logout" })).toBe(true);
  });

  it.each(["", " \t"])("denies configured roles on an unnamed simulated profile %j", (name) => {
    const { store, context } = fixture();
    vi.spyOn(store, "simulatedUser", "get").mockReturnValue({ name, roles: ["Viewer"] });
    const result = context.run(slice, () => context.globals.HMIRuntime.UserManagement.HasUserRole("Viewer"));
    expect(result).toMatchObject({ ok: true, value: false });
  });

  it("reports unsupported calls by member and lets the script proceed without settling their promises", async () => {
    const { context } = fixture();
    const { HMIRuntime } = context.globals;
    const { FileSystem } = HMIRuntime as unknown as {
      FileSystem: { IsDirectory(path: string): number; ReadFile(path: string): Promise<never> };
    };
    const result = context.run(slice, () => {
      const status = FileSystem.IsDirectory("synthetic");
      const pending = FileSystem.ReadFile("synthetic.txt");
      HMIRuntime.Trace("Execution continued");
      return { status, pending };
    });

    if (!result.ok) throw new Error("Unsupported API stopped the invocation.", { cause: result.error });
    expect(result.value.status).not.toBe(0);
    expect(result.value.pending).toBeInstanceOf(Promise);
    expect(result.effects.problems).toEqual([
      { code: "not-simulated", message: "HMIRuntime.FileSystem.IsDirectory is not simulated." },
      { code: "not-simulated", message: "HMIRuntime.FileSystem.ReadFile is not simulated." },
    ]);
    expect(result.effects.traces).toMatchObject([{ message: "Execution continued" }]);
    const settled = vi.fn();
    void result.value.pending.then(settled, settled);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();
  });

  it("records trace severity, packs colors, and delegates timer creation and cancellation", () => {
    const store = new TagStore(tables);
    const fired = vi.fn();
    const schedule = vi.fn<(timer: ScriptTimerRequest) => number>().mockReturnValue(3);
    const clearTimer = vi.fn();
    const context = createScriptRuntime({ store, schedule, clearTimer }).createContext("screen");
    const result = context.run(slice, () => {
      const { HMIRuntime } = context.globals;
      HMIRuntime.Trace("Synthetic trace", 2);
      expect(HMIRuntime.Math.RGB(1, 2, 3)).toBe(0xff010203);
      expect(HMIRuntime.Math.RGBWeb(0x040506, 127)).toBe(0x7f040506);
      const first = HMIRuntime.Timers.SetTimeout(fired, 200);
      const second = HMIRuntime.Timers.SetInterval(fired, 500);
      HMIRuntime.Timers.ClearTimeout(first);
      HMIRuntime.Timers.ClearInterval(second);
    });
    expect(result).toMatchObject({ ok: true, effects: { traces: [{ message: "Synthetic trace", severity: 2 }] } });
    expect(schedule).toHaveBeenNthCalledWith(1, { callback: fired, context, delay: 200, repeat: false, slice });
    expect(schedule).toHaveBeenNthCalledWith(2, { callback: fired, context, delay: 500, repeat: true, slice });
    expect(clearTimer).toHaveBeenCalledWith(3, context);
  });

  it("uses the captured clock when a script changes Date.now", () => {
    const context = createScriptRuntime({ store: new TagStore(tables) }).createContext("screen");
    const changedClock = vi.spyOn(Date, "now").mockReturnValue(0);
    try {
      const result = context.run(slice, () => context.globals.HMIRuntime.Trace("Synthetic trace"));
      expect(result.ok).toBe(true);
      expect(result.effects.traces[0]?.time).toBeGreaterThan(0);
    } finally {
      changedClock.mockRestore();
    }
  });

  it("uses one invocation item view across slices and leaves the input snapshot untouched", () => {
    const snapshot = {
      screenName: "Synthetic screen",
      itemId: "root/control",
      items: [
        { nodeId: "root/control", name: "Control", values: { Visible: true }, writable: ["Visible"] },
        { nodeId: "root/status", name: "Status", values: { ForeColor: 0xff000000 }, writable: ["ForeColor"] },
      ],
    };
    const itemSlice = { ...slice, items: createScriptItemView(snapshot) };
    const context = createScriptRuntime({ store: new TagStore(tables) }).createContext("screen");
    const item = context.globals.Item as { Name: string; Visible: boolean };
    type Status = { Name: string; ForeColor: number | string };
    const screen = context.globals.Screen as {
      Name: string;
      Items: ((name: string) => Status) & { Item(name: string): Status };
    };

    const first = context.run(itemSlice, () => {
      expect(screen.Name).toBe("Synthetic screen");
      expect(item.Name).toBe("Control");
      item.Visible = false;
      const status = screen.Items.Item("Status");
      status.ForeColor = "#123456";
      expect(item.Visible).toBe(false);
      return screen.Items("Status").ForeColor;
    });
    expect(first).toMatchObject({
      ok: true, value: 0xff123456, effects: { itemWrites: [
        { nodeId: "root/control", property: "Visible", value: false },
        { nodeId: "root/status", property: "ForeColor", value: 0xff123456 },
      ] },
    });
    expect(context.run(itemSlice, () => item.Visible)).toMatchObject({
      ok: true, value: false, effects: { itemWrites: [] },
    });
    const newSlice = { ...slice, items: createScriptItemView(snapshot) };
    expect(context.run(newSlice, () => item.Visible)).toMatchObject({ ok: true, value: true });
  });

  it("uses packed color and numeric enum readback for scripted line writes", () => {
    const itemSlice = { ...slice, items: createScriptItemView({ items: [{
      nodeId: "line", name: "Line", values: { LineColor: 0xff000000, StartType: 0, EndType: 0 },
      writable: ["LineColor", "StartType", "EndType"],
    }] }) };
    const context = createScriptRuntime({ store: new TagStore(tables) }).createContext("screen");
    const screen = context.globals.Screen as {
      Items(name: string): { LineColor: number, StartType: number | string, EndType: number | string },
    };
    const report = context.run(itemSlice, () => {
      const line = screen.Items("Line");
      line.LineColor = context.globals.HMIRuntime.Math.RGB(0, 0, 255, 128);
      line.StartType = "EmptyArrow";
      line.EndType = "HmiLineEndType.Arrow";
      return [line.LineColor, line.StartType, line.EndType];
    });
    expect(report).toMatchObject({ ok: true, value: [0x800000ff, 1, 2], effects: { itemWrites: [
      { nodeId: "line", property: "LineColor", value: 0x800000ff },
      { nodeId: "line", property: "StartType", value: 1 },
      { nodeId: "line", property: "EndType", value: 2 },
    ] } });
  });

  it.each([4, 7, "abc"])("keeps the previous line end when a script assigns %s", (invalid) => {
    const itemSlice = { ...slice, items: createScriptItemView({ items: [{
      nodeId: "line", name: "Line", values: { EndType: 2 }, writable: ["EndType"],
    }] }) };
    const context = createScriptRuntime({ store: new TagStore(tables) }).createContext("screen");
    const screen = context.globals.Screen as { Items(name: string): { EndType: number | string } };
    const report = context.run(itemSlice, () => {
      const line = screen.Items("Line");
      line.EndType = invalid;
      return line.EndType;
    });
    expect(report).toMatchObject({ ok: true, value: 2, effects: { itemWrites: [], problems: [
      { code: "invalid-line-end-write", message: "Kept the previous value of Screen.Items().EndType." },
    ] } });
  });

  it("refuses an item write outside that item's writable properties", () => {
    const itemSlice = { ...slice, items: createScriptItemView({
      itemId: "root/control",
      items: [{ nodeId: "root/control", name: "Control", values: { Visible: true }, writable: [] }],
    }) };
    const context = createScriptRuntime({ store: new TagStore(tables) }).createContext("screen");
    const item = context.globals.Item as { Visible: boolean; Unknown: unknown };
    const write = context.run(itemSlice, () => { item.Visible = false; });
    expect(write.ok).toBe(false);
    if (!write.ok) expect(write.error).toBeInstanceOf(ScriptApiGap);
    expect(write.effects.itemWrites).toEqual([]);
    const read = context.run(itemSlice, () => item.Unknown);
    expect(read.ok).toBe(false);
    if (!read.ok) expect(read.error).toBeInstanceOf(ScriptApiGap);
  });

  it("keeps retained item arguments and named handles bound to their original nodes", () => {
    const context = createScriptRuntime({ store: new TagStore(tables) }).createContext("screen");
    type Item = { Name: string; Visible: boolean };
    const globalItem = context.globals.Item as Item;
    const screen = context.globals.Screen as { Items(name: string): Item };
    const alpha = { nodeId: "root/alpha", name: "Alpha", values: { Visible: true }, writable: ["Visible"] };
    const beta = { nodeId: "root/beta", name: "Beta", values: { Visible: true }, writable: ["Visible"] };
    const root = { nodeId: "root", name: "Alpha", named: false as const, values: {}, writable: [] };
    const first = { ...slice, items: createScriptItemView({ itemId: alpha.nodeId, items: [root, alpha, beta] }) };
    const saved = context.run(first, () => ({
      event: context.itemArgument(alpha.nodeId) as Item,
      named: screen.Items("Alpha"),
    }));
    if (!saved.ok) throw new Error("The first invocation could not retain its items.");
    const second = { ...slice, items: createScriptItemView({ itemId: beta.nodeId, items: [
      { ...alpha, name: "Renamed" }, { ...beta, name: "Alpha" },
    ] }) };
    const result = context.run(second, () => {
      expect(globalItem.Name).toBe("Alpha");
      expect(saved.value.event.Name).toBe("Renamed");
      saved.value.named.Visible = false;
      return saved.value.event.Visible;
    });
    expect(result).toMatchObject({ ok: true, value: false, effects: {
      itemWrites: [{ nodeId: alpha.nodeId, property: "Visible", value: false }],
    } });
  });

  it.each([
    ["placement ID", { scope: "shared", placementId: "first" }, { scope: "shared", placementId: "second" }],
    ["tag scope fallback", { scope: "first" }, { scope: "second" }],
  ] as const)("keeps retained faceplate item handles in the original %s", (_label, firstPlacement, secondPlacement) => {
    const context = createScriptRuntime({ store: new TagStore(tables) }).createContext("faceplate");
    type Status = { Name: string; Visible: boolean };
    const items = context.globals.Faceplate.Items as (name: string) => Status;
    const item = { nodeId: "shared/status", name: "Status", values: { Visible: true }, writable: ["Visible"] };
    const snapshot = { itemId: item.nodeId, items: [item] };
    const first = { ...slice, ...firstPlacement, items: createScriptItemView(snapshot) };
    const second = { ...slice, ...secondPlacement, items: createScriptItemView(snapshot) };
    const retained = context.run(first, () => ({
      event: context.itemArgument(item.nodeId) as Status,
      named: items("Status"),
    }));
    if (!retained.ok) throw new Error("Could not retain the first placement handles.", { cause: retained.error });

    expect(context.run(second, () => { retained.value.event.Visible = false; })).toMatchObject({
      ok: false, error: { path: "Item.Visible" }, effects: { itemWrites: [] },
    });
    expect(context.run(second, () => retained.value.named.Name)).toMatchObject({
      ok: false, error: { path: "Faceplate.Items().Name" }, effects: { itemWrites: [] },
    });
    expect(context.run(second, () => items("Status").Visible)).toMatchObject({ ok: true, value: true });
    expect(context.run(first, () => retained.value.event.Name)).toMatchObject({ ok: true, value: "Status" });
  });
});
