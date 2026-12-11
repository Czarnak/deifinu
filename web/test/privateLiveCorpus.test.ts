import { openAsBlob } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { expect, it } from "vitest";
import { readBundle, type BundleEntry } from "../src/bundle";
import { entriesFromArchive } from "../src/bundle/fromArchive";
import { createLiveResolver } from "../src/render/bindings";
import { TagStore, tagRefKey } from "../src/render/bindings/tagStore";
import { normalizeBundle, type RenderBindingResult } from "../src/render/normalize";
import { buildViewScene, prepareBundleTagAliases, updateViewScene, type ViewNode, type ViewScene } from "../src/render/view/scene";

const corpus = process.env.DEIFINU_PRIVATE_CORPUS;
const liveNoMatch = "live without a matching list entry";

async function corpusEntries(path: string): Promise<BundleEntry[]> {
  if ((await stat(path)).isFile()) return entriesFromArchive(await openAsBlob(path));

  const files = await readdir(path, { recursive: true, withFileTypes: true });
  return files.filter((file) => file.isFile()).map((file) => {
    const fullPath = join(file.parentPath, file.name);
    return {
      path: relative(path, fullPath).split(sep).join("/"),
      byteLength: async () => (await stat(fullPath)).size,
      read: () => readFile(fullPath, "utf8"),
      readBytes: async () => Uint8Array.from(await readFile(fullPath)),
    };
  });
}

function staticReason(result: Extract<RenderBindingResult, { status: "unresolved" }>): string {
  if (/^script dynamization\b/i.test(result.message)) return "script dynamization";
  if (/\bexpression\b/i.test(result.message)) return "expression failure";
  // Diagnostics can include a tag, path, or property name. Report only known codes.
  switch (result.code) {
    case "binding-not-evaluated":
    case "unresolved-tag":
    case "unresolved-property-link":
    case "missing-text-list":
    case "missing-graphic-list":
    case "unresolved-list-entry":
      return result.code;
    default:
      return "other unresolved binding";
  }
}

function* screenNodes(nodes: readonly ViewNode[]): Generator<ViewNode> {
  for (const node of nodes) {
    yield node;
    yield* screenNodes(node.children);
    // Each screen window is visited separately as a root, while each faceplate instance counts here.
    if (node.item.kind === "faceplate" && node.embed) yield* screenNodes(node.embed.nodes);
  }
}

it.skipIf(!corpus)("evaluates supported live bindings across the private M3 bundle", async () => {
  if (!corpus) throw new Error("Set DEIFINU_PRIVATE_CORPUS to the complete local M3 bundle.");
  const entries = await corpusEntries(corpus).catch(() => {
    throw new Error("Could not read the configured M3 bundle folder or archive.");
  });
  const opened = await readBundle(entries).catch(() => {
    throw new Error("Could not open the configured M3 bundle.");
  });
  if (!opened.ok) throw new Error(`The M3 bundle has ${opened.errors.length} validation errors.`);
  const { bundle } = opened;
  expect(bundle.manifest.schemaVersion).toBe("0.4");
  expect(bundle.screens).toHaveLength(181);
  expect(Boolean(bundle.lists)).toBe(true);

  const model = normalizeBundle(bundle);
  const store = new TagStore(bundle.tagTables, bundle.manifest.languages[0]);
  const resolver = createLiveResolver(store, bundle.lists);
  prepareBundleTagAliases(model, resolver);
  const counts = new Map<string, number>();
  const count = (name: string, amount = 1) => counts.set(name, (counts.get(name) ?? 0) + amount);
  let stress: { scene: ViewScene; instances: number } | undefined;
  for (const screen of model.screens) {
    const scene = buildViewScene(screen, model, bundle.entries, undefined, undefined, { resolver });
    let instances = 0;
    for (const { id, item } of screenNodes(scene.nodes)) {
      if (item.kind === "faceplate") instances++;
      const results = Object.values(item.bindingResults ?? {});
      for (const result of results) {
        if (result.status === "resolved") {
          count("live");
        } else if (result.status === "pending") {
          count("script dynamization");
        } else if (result.code === "unresolved-list-entry" && result.tag?.ref
          && scene.dependencies?.byTag.get(tagRefKey(result.tag.ref))?.has(id)) {
          count(liveNoMatch);
        } else {
          count(staticReason(result));
        }
      }
      if (item.bindings.length > results.length) count("missing trace", item.bindings.length - results.length);
    }
    if (!stress || stress.instances < instances) stress = { scene, instances };
  }
  console.table(Object.fromEntries(counts));
  if (!stress) throw new Error("The M3 bundle contains no scenes.");
  expect(stress.instances).toBeGreaterThanOrEqual(216);
  let scene = stress.scene;
  const candidate = [...scene.dependencies?.byNode.values() ?? []].flat()
    .find((ref) => typeof store.read(ref)?.value === "boolean");
  if (!candidate) throw new Error("The faceplate stress screen has no writable Boolean dependency.");
  const durations: number[] = [];
  let affected = 0;
  const stop = store.subscribe((changed) => {
    const revised = updateViewScene(scene, model, bundle.entries, undefined, resolver, changed);
    if (revised !== scene) affected++;
    scene = revised;
  });
  try {
    for (let iteration = 0; iteration < 10; iteration++) {
      const before = performance.now();
      expect(store.write(candidate, !store.read(candidate)?.value).ok).toBe(true);
      durations.push(performance.now() - before);
    }
  } finally {
    stop();
  }
  expect(affected).toBe(durations.length);
  durations.sort((first, second) => first - second);
  const median = (durations[4]! + durations[5]!) / 2;
  console.log(`Private stress scene, one write plus scene update: median ${median.toFixed(2)} ms, max ${Math.max(...durations).toFixed(2)} ms`);
  expect(counts.get("live") ?? 0).toBeGreaterThan(0);
  expect(counts.get("script dynamization") ?? 0).toBeGreaterThan(0);
  expect(Object.fromEntries([...counts].filter(([key]) =>
    key !== "live" && key !== liveNoMatch && key !== "script dynamization")))
    .toEqual({});
}, 60_000);

it.skipIf(!corpus)("resolves every referenced script in the private bundle", async () => {
  if (!corpus) throw new Error("Set DEIFINU_PRIVATE_CORPUS to the complete local bundle.");
  const opened = await corpusEntries(corpus).then(readBundle).catch(() => {
    throw new Error("Could not read the private script bundle.");
  });
  if (!opened.ok) throw new Error("The private script bundle did not pass validation.");
  const { scriptCatalog } = opened.bundle;
  const screens = [...scriptCatalog.screens.values()];
  const screenEvents = screens.flatMap(({ events }) => events);
  const dynamizations = screens.flatMap((screen) => screen.dynamizations);
  const faceplateEvents = [...scriptCatalog.faceplates.values()].flatMap(({ events }) => events);
  const unresolved = [...screenEvents, ...dynamizations, ...faceplateEvents]
    .filter(({ source }) => source === undefined).length;
  const problems = scriptCatalog.diagnostics.filter(({ code }) => code !== "orphan-script-module").length;
  const orphanModules = scriptCatalog.diagnostics.length - problems;
  const scriptedFaceplateTypes = [...scriptCatalog.faceplates.values()].filter(({ events }) => events.length > 0).length;
  console.log("Private script catalog", {
    screenEvents: screenEvents.length, dynamizations: dynamizations.length, faceplateEvents: faceplateEvents.length,
    modules: scriptCatalog.modules.size, orphanModules, scriptedFaceplateTypes, unresolved, problems,
  });
  expect(screenEvents.length).toBe(399);
  for (const [type, expected] of Object.entries({ Loaded: 25, Down: 304, Up: 24, Tapped: 6, InputFinished: 40 })) {
    expect(screenEvents.filter(({ event }) => event === type).length).toBe(expected);
  }
  expect(dynamizations.length).toBe(8);
  expect(dynamizations.filter(({ trigger }) => trigger.kind === "cyclic" && trigger.cycle === "T1s").length).toBe(6);
  expect(dynamizations.filter(({ trigger }) => trigger.kind === "automatic").length).toBe(2);
  expect(faceplateEvents.length).toBe(91);
  expect(faceplateEvents.filter(({ event }) => event === "Down").length).toBe(78);
  expect(faceplateEvents.filter(({ event }) => event === "Up").length).toBe(13);
  expect(scriptedFaceplateTypes).toBe(17);
  expect(scriptCatalog.modules.size).toBe(104);
  expect(orphanModules).toBe(1);
  expect(scriptCatalog.globals.size).toBe(1);
  expect([...scriptCatalog.modules.values()].reduce((sum, module) => sum + module.imports.length, 0)).toBe(0);
  expect(unresolved).toBe(0);
  expect(problems).toBe(0);

  const { totals } = scriptCatalog.apiInventory;
  const expectedApiCounts = {
    "HMIRuntime.UI.SysFct.OpenScreenInPopup": 155,
    "HMIRuntime.UI.SysFct.ChangeScreen": 67,
    "HMIRuntime.Trace": 88,
    "Tags().Read": 162,
    "Tags().Write": 48,
    "Tags().Value": 31,
    "Tags.SysFct.SetTagValue": 69,
    "Tags.SysFct.SetBitInTag": 83,
    "Tags.SysFct.ResetBitInTag": 60,
    "Tags.SysFct.InvertBitInTag": 43,
    "Tags.SysFct.IncreaseTag": 4,
    "Tags.SysFct.DecreaseTag": 4,
    "HMIRuntime.UserManagement.HasUserRole": 9,
    "HMIRuntime.UI.SysFct.LogOff": 8,
    "HMIRuntime.UI.UserManagement.SysFct.ShowLoginDialog": 3,
    "HMIRuntime.UI.SysFct.SetLanguage": 2,
    "HMIRuntime.UI.SysFct.ClosePopup": 1,
    "HMIRuntime.UI.SysFct.SetFocusOnElement": 0,
    "Tags.CreateTagSet": 5,
    "Tags.CreateTagSet().Read": 5,
    "Screen.Items().ProcessValue": 2,
    "Screen.Items().Text": 1,
    "HMIRuntime.UI.RootWindow.InteractiveZooming": 0,
    "HMIRuntime.Device.SysFct.StopRuntime": 0,
  };
  const fileSystem = totals.filter(({ api }) => api.startsWith("HMIRuntime.FileSystem."));
  const count = (path: string) => totals.filter(({ api }) => api === path).reduce((sum, use) => sum + use.count, 0);
  const observedApiCounts = Object.fromEntries(Object.keys(expectedApiCounts).map((api) => [api, count(api)]));
  const fileSystemCount = fileSystem.reduce((sum, use) => sum + use.count, 0);
  const gapCount = totals.filter(({ classification }) => classification === "gap").reduce((sum, use) => sum + use.count, 0);
  const unknownCount = totals.filter(({ classification }) => classification === "unknown").reduce((sum, use) => sum + use.count, 0);
  console.log("Private API totals", {
    ...observedApiCounts, fileSystem: fileSystemCount, gaps: gapCount, unknown: unknownCount,
  });
  expect(observedApiCounts).toEqual(expectedApiCounts);
  expect(fileSystemCount).toBe(19);
  expect(fileSystem.filter(({ classification }) => classification !== "not-simulated").length).toBe(0);
  expect(gapCount).toBe(0);
  expect(unknownCount).toBe(0);
}, 60_000);
