import { describe, expect, it, vi } from "vitest";
import { readBundle } from "../src/bundle";
import type { Bundle, Scenario, ScreenNode, ScreenView } from "../src/generated/types";
import { createLiveResolver } from "../src/render/bindings";
import { scenarioInstanceScope, TagStore } from "../src/render/bindings/tagStore";
import { normalizeBundle } from "../src/render/normalize";
import { buildViewScene, prepareBundleTagAliases, updateViewScene } from "../src/render/view/scene";
import { createScenarioReplay, scenarioSnapshot } from "../src/render/view/scenarioReplay";
import { readExampleJson } from "./helpers";

const rootPath = "Station/Panel/Screens/Home.screen.hmi.yml";
const firstTarget = "Station/Panel/Screens/One.screen.hmi.yml";
const secondTarget = "Station/Panel/Screens/Two.screen.hmi.yml";
const otherPath = "Station/Other/Screens/Home.screen.hmi.yml";
const drivePath = "faceplates/Drive/1.0/definition.json";
const nestedDrivePath = "faceplates/NestedDrive/1.0/definition.json";
const wide = "18446744073709551615";

function node(id: string, values: Partial<ScreenNode> = {}): ScreenNode {
  return {
    id, name: id, kind: "item", objectType: "HmiRectangle", visible: true,
    children: [], properties: {}, geometry: null, faceplateType: null, ...values,
  };
}

function placement(id: string, path: string, type: string): ScreenNode {
  return node(id, { objectType: "HmiFaceplateContainer", faceplateType: type,
    faceplate: { status: "resolved", path, contentHash: null } });
}

function screen(sourcePath: string, children: ScreenNode[]): ScreenView {
  return { sourcePath, name: sourcePath.split("/").at(-1)!.split(".")[0]!, width: 400, height: 300,
    root: node("root", { kind: "screen", children }), diagnostics: [] };
}

function files(): Record<string, unknown> {
  const screens = [
    screen(rootPath, [
      placement("first", drivePath, "Drive"), placement("second", drivePath, "Drive"),
      node("window", { objectType: "HmiScreenWindow", properties: {
        Screen: firstTarget, Dynamics: { Screen: { ObjectType: "HmiTagDynamic", Tag: "WindowTarget" } },
      } }),
    ]),
    screen(firstTarget, [placement("shared-item", nestedDrivePath, "NestedDrive")]),
    screen(secondTarget, [placement("shared-item", nestedDrivePath, "NestedDrive")]),
    screen(otherPath, [placement("first", drivePath, "Drive")]),
  ];
  const manifest = readExampleJson("bundle.json") as Bundle;
  const faceplates = [[drivePath, "Drive", "DeviceFlag"], [nestedDrivePath, "NestedDrive", "InferredSignal"]] as const;
  manifest.schemaVersion = "0.2";
  manifest.source.tiaVersion = "V21.1";
  manifest.contents = {
    screens: screens.map((_, index) => `screens/${index}.json`),
    scenarios: [],
    sources: screens.map(({ sourcePath }) => `source/${sourcePath}`),
    faceplates: faceplates.map(([path, type]) => ({ path, type, version: "1.0", containedType: `${type}_V_1_0`, files: [] })),
  };
  return {
    "bundle.json": manifest,
    ...Object.fromEntries(screens.map((view, index) => [`screens/${index}.json`, view])),
    ...Object.fromEntries(screens.map(({ sourcePath }) => [`source/${sourcePath}`, "#Version: 2.0\n"])),
    ...Object.fromEntries(faceplates.map(([path, type, alias]) => [path, {
      type, version: "1.0", compiledName: `${type}_V_1_0`,
      interface: [{ name: "Interface", localTagName: "Alias", defaultValue: { tag: alias } }],
      localTags: [
        { name: "Count", dataType: "ChromDataType_ULInt" },
        { name: "Alias", dataType: "ChromDataType_Bool" },
      ],
      screenItems: [{ type: "HmiRectangle", elementId: 1 }],
    }])),
  };
}

async function open(input = files(), prepareAliases = true) {
  const result = await readBundle(Object.entries(input).map(([path, content]) => {
    const text = typeof content === "string" ? content : JSON.stringify(content) ?? "";
    return { path, read: () => Promise.resolve(text), readBytes: () => Promise.resolve(new TextEncoder().encode(text)) };
  }));
  if (!result.ok) throw new Error(result.errors.join("\n"));
  const bundle = result.bundle;
  const model = normalizeBundle(bundle);
  const store = new TagStore([
    { path: "source/Station/Panel/HMI tags/Test.hmi.yml", name: "Device", tags: [
      { name: "DeviceFlag", dataType: "Bool", members: [] },
      { name: "WindowTarget", dataType: "WString", startValue: firstTarget, members: [] },
    ] },
    { path: "source/Station/Other/HMI tags/Test.hmi.yml", name: "Other", tags: [] },
  ]);
  const resolver = createLiveResolver(store);
  const scope = store.screenScope(rootPath);
  if (prepareAliases) prepareBundleTagAliases(model, resolver);
  return { bundle, model, resolver, store, scope, replay: createScenarioReplay(model, bundle, store) };
}

function direct(itemId: string, rootScreen = rootPath) {
  return { rootScreen, route: [{ itemId, targetPath: drivePath }] };
}

function embedded(targetPath: string) {
  return { rootScreen: rootPath, route: [
    { itemId: "window", targetPath }, { itemId: "shared-item", targetPath: nestedDrivePath },
  ] };
}

function ref(address: ReturnType<typeof direct>, path = "Count") {
  return { scope: scenarioInstanceScope(address), path };
}

async function snapshot() {
  const context = await open();
  const { bundle, model, resolver, store, scope, replay } = context;
  let scene = buildViewScene(model.screens[0]!, model, bundle.entries, undefined, undefined, { resolver });
  let tagScope = scene.byId.get(JSON.stringify(["window", "shared-item", "1"]))?.tagScope;
  expect(tagScope).toBe(ref(embedded(firstTarget)).scope);

  expect(store.write(ref(direct("first")), wide).ok).toBe(true);
  expect(store.write(ref(direct("second")), "2").ok).toBe(true);
  expect(store.write(ref(direct("first"), "Alias"), true).ok).toBe(true);
  expect(store.write(ref(embedded(firstTarget)), "11").ok).toBe(true);
  const window = { scope, path: "WindowTarget" };
  expect(store.write(window, secondTarget).ok).toBe(true);
  scene = updateViewScene(scene, model, bundle.entries, undefined, resolver, [window]);
  tagScope = scene.byId.get(JSON.stringify(["window", "shared-item", "1"]))?.tagScope;
  expect(tagScope).toBe(ref(embedded(secondTarget)).scope);
  expect(store.write(ref(embedded(secondTarget)), "12").ok).toBe(true);
  const saved = await replay.save(scope, "Shift A", "0.2", store.scenarioInstanceValues(scope));
  if (!saved.ok) throw new Error(saved.error);
  return saved.scenario;
}

describe("faceplate scenario replay", () => {
  it("writes 0.6 only for an explicit identity, including logout", () => {
    expect(scenarioSnapshot("Legacy", "0.2", { "@UserName": "Legacy" })).toEqual({
      schemaVersion: "0.2", name: "Legacy", values: { "@UserName": "Legacy" },
    });
    expect(scenarioSnapshot("Signed out", "0.2", { "@USERNAME": "Legacy", DeviceFlag: true }, { name: "", roles: [] }))
      .toEqual({ schemaVersion: "0.6", name: "Signed out", values: { DeviceFlag: true }, user: { name: "", roles: [] } });
  });

  it("snapshots an explicit user and global and instance values before verifying content hashes", async () => {
    const { store, scope, replay } = await open();
    const user = { name: "First operator", roles: ["Start"] };
    const device = { scope, path: "DeviceFlag" };
    const local = ref(direct("first"));
    store.setSimulatedUser(user);
    expect(store.write(device, true).ok).toBe(true);
    expect(store.write(local, "12").ok).toBe(true);
    const saving = replay.save(scope, "Live snapshot", "0.2", store.scenarioInstanceValues(scope));
    store.setSimulatedUser({ name: "Second operator", roles: [] });
    expect(store.write(device, false).ok).toBe(true);
    expect(store.write(local, "42").ok).toBe(true);

    const saved = await saving;
    if (!saved.ok) throw new Error(saved.error);
    expect(saved.scenario).toMatchObject({
      schemaVersion: "0.6", values: { DeviceFlag: true }, user,
      instances: [{ rootScreen: rootPath, values: { Count: 12 } }],
    });
    expect(Object.hasOwn(saved.scenario.values, "@UserName")).toBe(false);
    const reopened = await open();
    expect(await reopened.replay.apply(reopened.scope, saved.scenario)).toEqual({ ok: true });
    expect(reopened.store.simulatedUser).toEqual(user);
    expect(reopened.store.read({ scope: reopened.scope, path: "@UserName" })?.value).toBe(user.name);
    expect(reopened.store.read(local)?.value).toBe(12);
  });

  it("reopens a saved scenario and applies dormant instances in one batch", async () => {
    const saved = await snapshot();
    expect(saved.schemaVersion).toBe("0.5");
    expect(saved.values).toEqual({ DeviceFlag: true, WindowTarget: secondTarget });
    expect(saved.instances).toHaveLength(4);
    const reopened = await open({ ...files(), "scenarios/current.json": JSON.stringify(saved) });
    const { bundle, store, scope, replay } = reopened;
    expect(bundle.scenarios).toHaveLength(1);
    expect(store.read(ref(embedded(firstTarget)))).toBeUndefined();
    expect(store.read(ref(embedded(secondTarget)))).toBeUndefined();
    expect(store.write(ref(direct("first", otherPath)), "91").ok).toBe(true);
    const changed = vi.fn();
    store.subscribe(changed);

    expect(await replay.apply(scope, bundle.scenarios[0]!.scenario)).toEqual({ ok: true });

    expect(changed).toHaveBeenCalledOnce();
    expect(store.read(ref(direct("first")))?.value).toBe(wide);
    expect(store.read(ref(direct("second")))?.value).toBe(2);
    expect(store.read(ref(embedded(firstTarget)))?.value).toBe(11);
    expect(store.read(ref(embedded(secondTarget)))?.value).toBe(12);
    expect(store.read(ref(direct("second"), "Alias"))?.value).toBe(true);
    expect(store.log.filter(({ ref, source }) => source === "scenario" && ref.path === "DeviceFlag")).toHaveLength(1);
    expect(store.read(ref(direct("first", otherPath)))?.value).toBe(91);

    expect(store.applyScenario(scope, {}).ok).toBe(true);
    expect(store.read(ref(embedded(firstTarget)))?.value).toBe(0);
    expect(store.read(ref(direct("first", otherPath)))?.value).toBe(91);
  });

  it("rejects edited projections and cross-device routes before changing tags", async () => {
    const saved = await snapshot();
    const edited = files();
    const original = edited["screens/2.json"];
    const afterEdit = await open({ ...edited, "screens/2.json": JSON.stringify(original, null, 2) });
    expect((await afterEdit.replay.apply(afterEdit.scope, saved)).ok).toBe(false);
    expect(afterEdit.store.log).toEqual([]);
    const crossDevice = await open();
    const wrongRoot: Scenario = { ...saved, instances: [{ ...saved.instances![0], rootScreen: otherPath }] };
    expect((await crossDevice.replay.apply(crossDevice.scope, wrongRoot)).ok).toBe(false);
    expect(crossDevice.store.log).toEqual([]);
  });

  it("saves supported values with a warning when a live window embeds a different HMI device", async () => {
    const { bundle, model, resolver, store, scope, replay } = await open();
    const scene = buildViewScene(model.screens[0]!, model, bundle.entries, undefined, undefined, { resolver });
    const window = { scope, path: "WindowTarget" };
    expect(store.write(window, otherPath).ok).toBe(true);
    const changed = updateViewScene(scene, model, bundle.entries, undefined, resolver, [window]);
    const crossDevice = {
      rootScreen: rootPath, route: [{ itemId: "window", targetPath: otherPath }, { itemId: "first", targetPath: drivePath }],
    };
    expect(changed.byId.get(JSON.stringify(["window", "first", "1"]))?.tagScope).toBe(ref(crossDevice).scope);
    expect(store.write(ref(crossDevice), 95).ok).toBe(true);
    expect(store.write(ref(direct("first")), 42).ok).toBe(true);

    const saved = await replay.save(scope, "Supported values", "0.2", store.scenarioInstanceValues(scope));

    if (!saved.ok) throw new Error(saved.error);
    expect(saved.warning).toBe("Skipped 1 faceplate placement in windows targeting another HMI device.");
    expect(saved.scenario.schemaVersion).toBe("0.5");
    expect(saved.scenario.values).toEqual({ WindowTarget: otherPath });
    expect(saved.scenario.instances).toHaveLength(1);
    expect(saved.scenario.instances?.[0]?.route).toEqual(direct("first").route);
    expect(saved.scenario.instances?.[0]?.values).toEqual({ Count: 42 });
  });

  it("keeps values, log, subscriptions and prior alias inference unchanged on a failed cold apply", async () => {
    const saved = await snapshot();
    const { store, scope, replay } = await open(files(), false);
    store.registerInstance("existing", [{ name: "Alias", dataType: "ChromDataType_Int" }], scope, { Alias: "InferredSignal" });
    const inferred = { scope, path: "InferredSignal" };
    expect(store.write(inferred, 93).ok).toBe(true);
    const before = store.read(inferred);
    const previousLog = [...store.log];
    const changed = vi.fn();
    store.subscribe(changed);
    const [first, ...rest] = saved.instances!;
    const instances: NonNullable<Scenario["instances"]> = [first, ...rest.map((instance, index) => index === 2
      ? { ...instance, values: { ...instance.values, Alias: false } } : instance)];
    const result = await replay.apply(scope, { ...saved, instances });

    if (result.ok) throw new Error("Expected an aliased instance value to fail.");
    expect(result.error).toContain("alias");
    expect(store.read(inferred)).toEqual(before);
    expect(store.read(ref(embedded(firstTarget)))).toBeUndefined();
    expect(store.read({ scope, path: "DeviceFlag" })?.value).toBe(false);
    expect(store.log).toEqual(previousLog);
    expect(changed).not.toHaveBeenCalled();
  });
});
