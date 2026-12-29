import { describe, expect, expectTypeOf, it } from "vitest";
import type { CompiledFaceplateElement, FaceplateDefinition } from "../src/generated/types";
import {
  validateBundleManifest,
  validateFaceplateDefinition,
  validateGraphicsIndex,
  validateListsIndex,
  validateScenarioFile,
} from "../src/schema/validate";
import { normalizeFaceplateScripts } from "../src/scripts/faceplateScripts";
import { clone, readExampleJson } from "./helpers";

type Json = Record<string, unknown>;

const exampleBundle = readExampleJson("bundle.json") as Json;
const exampleScenario = readExampleJson("scenarios/all-on.json") as Json;

function bundleErrors(mutate: (bundle: Json) => void): string[] {
  const bundle = clone(exampleBundle);
  mutate(bundle);
  const result = validateBundleManifest(bundle);
  expect(result.ok).toBe(false);
  return result.ok ? [] : result.errors;
}

function scenarioErrors(mutate: (scenario: Json) => void): string[] {
  const scenario = clone(exampleScenario);
  mutate(scenario);
  const result = validateScenarioFile(scenario);
  expect(result.ok).toBe(false);
  return result.ok ? [] : result.errors;
}

function contents(bundle: Json): Json {
  return bundle.contents as Json;
}

describe("example bundle", () => {
  it("bundle.json is a valid manifest", () => {
    const result = validateBundleManifest(exampleBundle);
    expect(result).toEqual({ ok: true, value: exampleBundle });
  });

  it.each(["scenarios/all-off.json", "scenarios/all-on.json"])(
    "%s is a valid scenario",
    (path) => {
      const result = validateScenarioFile(readExampleJson(path));
      expect(result.ok).toBe(true);
    },
  );
});

describe("bundle manifest validation", () => {
  it("reports a missing required property", () => {
    expect(bundleErrors((b) => delete b.name)).toContain(
      '(root): missing required property "name"',
    );
  });

  it("reports an empty name", () => {
    expect(bundleErrors((b) => (b.name = ""))).toContain(
      "name: must not be empty",
    );
  });

  it("reports an unexpected property", () => {
    expect(bundleErrors((b) => (b.extra = 1))).toContain(
      '(root): unexpected property "extra"',
    );
  });

  it("reports a wrong schema version", () => {
    expect(bundleErrors((b) => (b.schemaVersion = "1.0"))).toContain(
      'schemaVersion: must be one of "0.1", "0.2", "0.3", "0.4", "0.5", "0.6"',
    );
  });

  it("only allows the fixed graphics index path for a 0.3 manifest", () => {
    const bundle = clone(exampleBundle);
    bundle.schemaVersion = "0.2";
    (bundle.source as Json).tiaVersion = "V21.1";
    contents(bundle).sources = [];
    expect(validateBundleManifest(bundle).ok).toBe(true);

    contents(bundle).graphics = "graphics/index.json";
    expect(validateBundleManifest(bundle).ok).toBe(false);
    bundle.schemaVersion = "0.3";
    expect(validateBundleManifest(bundle).ok).toBe(true);

    contents(bundle).graphics = "graphics/other.json";
    expect(validateBundleManifest(bundle).ok).toBe(false);
    delete contents(bundle).graphics;
    expect(validateBundleManifest(bundle).ok).toBe(false);
  });

  it("requires the fixed list index path for 0.4 and permits optional graphics", () => {
    const bundle = clone(exampleBundle);
    bundle.schemaVersion = "0.4";
    (bundle.source as Json).tiaVersion = "V21.1";
    const files = contents(bundle);
    files.sources = [];
    expect(validateBundleManifest(bundle).ok).toBe(false);
    files.lists = "lists/other.json";
    expect(validateBundleManifest(bundle).ok).toBe(false);
    files.lists = "lists/index.json";
    expect(validateBundleManifest(bundle).ok).toBe(true);
    files.graphics = "graphics/index.json";
    expect(validateBundleManifest(bundle).ok).toBe(true);
    bundle.schemaVersion = "0.3";
    expect(validateBundleManifest(bundle).ok).toBe(false);
  });

  it("keeps V21 and the original file restrictions for 0.1", () => {
    expect(bundleErrors((bundle) => {
      (bundle.source as Json).tiaVersion = "V21.1";
    })).toContain('source.tiaVersion: must be "V21"');

    for (const [field, value] of Object.entries({
      sources: [],
      inventory: "inventory.json",
      resources: [],
      graphics: "graphics/index.json",
      lists: "lists/index.json",
    })) {
      expect(bundleErrors((bundle) => { contents(bundle)[field] = value; })).not.toHaveLength(0);
    }
  });

  it.each(["0.1", "0.2", "0.3", "0.4"])("keeps producer out of legacy bundle %s", (version) => {
    const bundle = clone(exampleBundle);
    bundle.schemaVersion = version;
    if (version !== "0.1") {
      (bundle.source as Json).tiaVersion = "V21.1";
      contents(bundle).sources = [];
    }
    if (version === "0.3") contents(bundle).graphics = "graphics/index.json";
    if (version === "0.4") contents(bundle).lists = "lists/index.json";
    expect(validateBundleManifest(bundle).ok).toBe(true);

    bundle.producer = { name: "Deifinu", version: "0.1.0-rc.1" };
    expect(validateBundleManifest(bundle).ok).toBe(false);
  });

  it("reports a date that is not an RFC 3339 date-time", () => {
    const errors = bundleErrors((b) => (b.createdAt = "yesterday"));
    expect(errors).toEqual([
      expect.stringMatching(
        /^createdAt: must be a date and time .*2026-01-31T12:00:00Z/,
      ),
    ]);
  });

  it("reports an unknown device type with the allowed values", () => {
    const errors = bundleErrors(
      (b) => ((b.source as Json).deviceType = "Panel"),
    );
    expect(errors).toEqual([
      'source.deviceType: must be one of "PcRuntime", "UnifiedComfortPanel", "UnifiedBasicPanel", null',
    ]);
  });

  it("reports a wrong type", () => {
    expect(bundleErrors((b) => ((b.source as Json).project = 5))).toContain(
      "source.project: must be string or null",
    );
  });

  it("reports an invalid culture name", () => {
    expect(bundleErrors((b) => (b.languages = ["english"]))).toContain(
      'languages[0]: must be a culture name such as "en-US"',
    );
  });

  it("reports duplicate languages", () => {
    expect(bundleErrors((b) => (b.languages = ["en-US", "en-US"]))).toContain(
      "languages: must not contain duplicates (items 0 and 1 are the same)",
    );
  });

  it.each([
    "../outside.json",
    "/absolute.json",
    "scenarios\\windows.json",
    "C:/drive.json",
    "a//b.json",
    "a/../b.json",
    ".",
    "./x.json",
    "a/./b.json",
    "a/.",
    "scenarios/",
  ])("rejects the unusable relative path %s", (badPath) => {
    const errors = bundleErrors((b) => (contents(b).scenarios = [badPath]));
    expect(errors).toEqual([
      'contents.scenarios[0]: must be a relative path to a file inside the bundle (forward slashes, no leading or trailing "/", no "." or ".." segments)',
    ]);
  });

  it("accepts safe relative paths with dots in names", () => {
    const bundle = clone(exampleBundle);
    contents(bundle).screens = [
      "screens/Main..v2.json",
      "screens/.hidden/x.json",
      "a.b/c.json",
    ];
    expect(validateBundleManifest(bundle).ok).toBe(true);
  });

  it("reports an invalid faceplate version and a missing faceplate path", () => {
    const errors = bundleErrors(
      (b) => (contents(b).faceplates = [{ type: "Motor", version: "v1" }]),
    );
    expect(errors).toContain(
      'contents.faceplates[0]: missing required property "path"',
    );
    expect(errors).toContain(
      'contents.faceplates[0].version: must be a version such as "1.0.2"',
    );
  });

  it("reports every problem at once", () => {
    const errors = bundleErrors((b) => {
      delete b.name;
      b.registry = 3;
    });
    expect(errors).toHaveLength(2);
  });

  it("rejects values that are not objects", () => {
    expect(validateBundleManifest(null)).toEqual({
      ok: false,
      errors: ["(root): must be object"],
    });
  });
});

describe("0.5 bundle manifest", () => {
  function bundleWithProducer(): Json {
    const bundle = clone(exampleBundle);
    bundle.schemaVersion = "0.5";
    (bundle.source as Json).tiaVersion = "V21.1";
    contents(bundle).sources = [];
    bundle.producer = { name: "Deifinu", version: "0.1.0-rc.1" };
    return bundle;
  }

  it.each([
    [false, false],
    [true, false],
    [false, true],
    [true, true],
  ])("accepts graphics %s and lists %s independently", (graphics, lists) => {
    const bundle = bundleWithProducer();
    if (graphics) contents(bundle).graphics = "graphics/index.json";
    if (lists) contents(bundle).lists = "lists/index.json";
    expect(validateBundleManifest(bundle)).toEqual({ ok: true, value: bundle });
  });

  it.each([
    ["graphics", "graphics/other.json"],
    ["lists", "lists/other.json"],
  ])("rejects a nonstandard %s index path", (field, path) => {
    const bundle = bundleWithProducer();
    contents(bundle)[field] = path;
    expect(validateBundleManifest(bundle).ok).toBe(false);
  });

  it("requires V21.1 source information and the sources list", () => {
    const bundle = bundleWithProducer();
    (bundle.source as Json).tiaVersion = "V21";
    expect(validateBundleManifest(bundle).ok).toBe(false);

    (bundle.source as Json).tiaVersion = "V21.1";
    delete contents(bundle).sources;
    expect(validateBundleManifest(bundle).ok).toBe(false);
  });

  it("requires producer metadata", () => {
    const bundle = bundleWithProducer();
    delete bundle.producer;
    expect(validateBundleManifest(bundle).ok).toBe(false);
  });

  it.each([
    null,
    { version: "0.1.0" },
    { name: "Deifinu" },
    { name: "", version: "0.1.0" },
    { name: " \t", version: "0.1.0" },
    { name: "Deifinu", version: 1 },
    { name: "Deifinu", version: "0.1" },
    { name: "Deifinu", version: "01.0.0" },
    { name: "Deifinu", version: "0.1.0-rc.01" },
    { name: "Deifinu", version: "0.1.0-rc..1" },
    { name: "Deifinu", version: "0.1.0-rc.1\n" },
    { name: "Deifinu", version: "0.1.0+build123" },
    { name: "Deifinu", version: "0.1.0", commit: "badd00d" },
  ])("rejects malformed producer metadata %j", (producer) => {
    const bundle = bundleWithProducer();
    bundle.producer = producer;
    expect(validateBundleManifest(bundle).ok).toBe(false);
  });

  it.each(["0.1.0", "0.1.0-rc.1", "12.34.56-beta.0.01x"])("accepts product version %s", (version) => {
    const bundle = bundleWithProducer();
    bundle.producer = { name: "Deifinu", version };
    expect(validateBundleManifest(bundle).ok).toBe(true);
  });
});

describe("graphics index validation", () => {
  const png = {
    name: "Gate open",
    id: 1,
    file: "graphics/Gate-open.png",
    format: "png",
    width: 20,
    height: 10,
    bytes: 42,
    sha256: "ab".repeat(32),
  };
  const svg = {
    ...png,
    name: null,
    id: 2,
    file: "graphics/graphic-2.svg",
    format: "svg",
    width: null,
    height: null,
  };
  const index = {
    source: {
      kind: "compiled",
      device: "I/2",
      compiledAt: "2026-01-31T12:00:00Z",
      tool: "Archived producer",
    },
    graphics: [png, svg],
    diagnostics: [{ code: "unnamed", message: "No project name was recovered.", id: 2 }],
  };

  it("accepts named PNGs and unnamed SVGs with unknown dimensions", () => {
    expect(validateGraphicsIndex(index)).toEqual({ ok: true, value: index });
  });

  it.each([
    { file: "graphics/../outside.png" },
    { file: "graphics/mislabeled.svg" },
    { height: null },
    { sha256: "not-a-hash" },
  ])("rejects malformed entries %o", (overrides) => {
    expect(validateGraphicsIndex({ ...index, graphics: [{ ...png, ...overrides }] }).ok).toBe(false);
  });

  it.each([
    { name: png.name, id: 2, file: "graphics/new.png" },
    { name: "Other", id: png.id, file: "graphics/new.png" },
    { name: "Other", id: 2, file: "graphics/gate-open.png" },
  ])("rejects ambiguous indexes with a duplicate name, ID, or path %o", (overrides) => {
    expect(validateGraphicsIndex({ ...index, graphics: [png, { ...png, ...overrides }] }).ok).toBe(false);
  });
});

describe("scenario validation", () => {
  it("reports a tag value that is an object, quoting dotted tag names", () => {
    const errors = scenarioErrors(
      (s) => ((s.values as Json)["Demo.Motor1.Running"] = { on: true }),
    );
    expect(errors).toEqual([
      'values["Demo.Motor1.Running"]: must be number, boolean or string',
    ]);
  });

  it("reports an empty tag name as such", () => {
    expect(
      scenarioErrors((s) => (s.values = { "": 1, "Demo.Motor1.Speed": 2 })),
    ).toEqual(["values: contains an empty tag name"]);
  });

  function brokenValues(count: number): string[] {
    return scenarioErrors(
      (s) =>
        (s.values = Object.fromEntries(
          Array.from({ length: count }, (_, i) => [`Demo.Tag${i}`, null]),
        )),
    );
  }

  it("lists up to 50 problems of one file in full", () => {
    const errors = brokenValues(50);
    expect(errors).toHaveLength(50);
    expect(errors.at(-1)).toBe(
      'values["Demo.Tag49"]: must be number, boolean or string',
    );
  });

  it.each([
    [51, "and 1 more problem"],
    [5000, "and 4950 more problems"],
  ])("cuts a list of %i problems after 50", (count, summary) => {
    const errors = brokenValues(count);
    expect(errors).toHaveLength(51);
    expect(errors.at(-1)).toBe(summary);
  });

  it("reports a missing values object", () => {
    expect(scenarioErrors((s) => delete s.values)).toContain(
      '(root): missing required property "values"',
    );
  });

  it.each(["0.1", "0.2", "0.3", "0.4"])("accepts legacy tag-only scenario format %s", (version) => {
    const scenario = clone(exampleScenario);
    scenario.schemaVersion = version;
    expect(validateScenarioFile(scenario).ok).toBe(true);
  });

  it("reports an unknown schema version", () => {
    expect(scenarioErrors((s) => (s.schemaVersion = "9.9"))).toContain(
      'schemaVersion: must be one of "0.1", "0.2", "0.3", "0.4", "0.5", "0.6"',
    );
  });

  it("requires guarded instances in 0.5 and accepts them in 0.6", () => {
    const instances = [{
      rootScreen: "device/Screens/Start.screen.hmi.yml",
      route: [{ itemId: "7", targetPath: "faceplates/Drive/definition.json" }],
      contentHashes: { "screens/Start.json": "a".repeat(64), "faceplates/Drive/definition.json": "b".repeat(64) },
      values: { Local: 42, Armed: true },
    }];
    expect(validateScenarioFile({ schemaVersion: "0.5", name: "Start", values: {}, instances }).ok).toBe(true);
    expect(validateScenarioFile({ schemaVersion: "0.6", name: "Start", values: {}, instances }).ok).toBe(true);
    expect(validateScenarioFile({ schemaVersion: "0.4", name: "Start", values: {}, instances }).ok).toBe(false);
    expect(validateScenarioFile({ schemaVersion: "0.5", name: "Start", values: {} }).ok).toBe(false);
    expect(validateScenarioFile({ schemaVersion: "0.5", name: "Start", values: {}, instances: [] }).ok).toBe(false);
    expect(validateScenarioFile({
      schemaVersion: "0.5", name: "Start", values: {}, instances, user: { name: "Operator", roles: [] },
    }).ok).toBe(false);
    expect(validateScenarioFile({
      schemaVersion: "0.5", name: "Start", values: {},
      instances: [{ ...instances[0], contentHashes: { "screens/Start.json": "not-a-hash" } }],
    }).ok).toBe(false);
  });

  it("accepts an optional simulated user and enforces unauthenticated roles in scenario 0.6", () => {
    const scenario = { schemaVersion: "0.6", name: "Start", values: {} };
    expect(validateScenarioFile(scenario).ok).toBe(true);
    expect(validateScenarioFile({ ...scenario, user: { name: "Operator", roles: [] } }).ok).toBe(true);
    expect(validateScenarioFile({ ...scenario, user: { name: "Operator", roles: ["Start"] } }).ok).toBe(true);
    expect(validateScenarioFile({ ...scenario, user: { name: "", roles: [] } }).ok).toBe(true);
    expect(validateScenarioFile({ ...scenario, user: { name: "", roles: ["Start"] } }).ok).toBe(false);
    expect(validateScenarioFile({ ...scenario, user: { name: "  ", roles: [] } }).ok).toBe(false);
    expect(validateScenarioFile({ ...scenario, user: { name: "Operator", roles: [42] } }).ok).toBe(false);
    expect(validateScenarioFile({ ...scenario, schemaVersion: "0.4", user: { name: "Operator", roles: [] } }).ok).toBe(false);
  });

  it("accepts an optional description", () => {
    const scenario = clone(exampleScenario);
    delete scenario.description;
    expect(validateScenarioFile(scenario).ok).toBe(true);
  });
});

describe("list index validation", () => {
  const index = { schemaVersion: "0.4", textLists: {}, graphicLists: {} };

  it("preserves kind-specific blocked IDs and rejects invalid blocked IDs", () => {
    const withBlocked = { ...index, blockedTextIds: [8], blockedGraphicIds: [10] };
    expect(validateListsIndex(withBlocked)).toEqual({ ok: true, value: withBlocked });
    for (const blockedTextIds of [[8, 8], [-1], [2147483648]]) {
      expect(validateListsIndex({ ...index, blockedTextIds }).ok).toBe(false);
    }
  });

  it("rejects a row that gives an exact value and a range at once", () => {
    expect(validateListsIndex({
      ...index,
      graphicLists: {
        Status: { mode: "value", entries: [{ value: 1, from: 0, to: 2, graphic: "Motor" }] },
      },
    }).ok).toBe(false);
  });

  it("rejects duplicate compiled identities but allows the same ID in a different object", () => {
    const list = { id: 8, objectId: 1, mode: "bit", entries: [{ value: 0, text: { "en-US": "Off" } }] };
    expect(validateListsIndex({ ...index, textLists: { First: list, Duplicate: list } }).ok).toBe(false);
    expect(validateListsIndex({ ...index, textLists: { First: list, Second: { ...list, objectId: 2 } } }).ok).toBe(true);
  });
});

describe("faceplate definition", () => {
  const identity = { type: "Demo", version: "1.0", compiledName: "Demo_V_1_0" };

  it("retains populated and empty objects in dynamics and parts", () => {
    const definition = {
      ...identity,
      screenItems: [{
        elementId: 7,
        dynamics: {
          Text: {
            dynamicType: "ScriptDynamic",
            scriptDynamic: {
              scriptHandler: { objectId: 2, elementId: 3 },
              tagTriggerMode: "Automatic",
            },
            extension: [true, null],
          },
          BackColor: {},
        },
        parts: [{ name: "Panel", id: 1, extension: { visible: true } }, {}],
      }],
    } satisfies FaceplateDefinition;

    expect(validateFaceplateDefinition(clone(definition))).toEqual({ ok: true, value: definition });
  });

  it("excludes primitive dynamics and array parts from the generated element type", () => {
    expectTypeOf({ dynamics: { Text: 1 } }).not.toExtend<CompiledFaceplateElement>();
    expectTypeOf({ parts: [["Panel"]] }).not.toExtend<CompiledFaceplateElement>();
  });

  it.each([
    { value: 1 },
    { value: "invalid" },
    { value: false },
    { value: null },
    { value: [] },
  ])("rejects $value as a dynamic value and a part", ({ value }) => {
    const result = validateFaceplateDefinition({
      ...identity,
      screenItems: [{ dynamics: { Text: value }, parts: [value] }],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toContain("screenItems[0].dynamics.Text: must be object");
      expect(result.errors).toContain("screenItems[0].parts[0]: must be object");
    }
  });

  it("normalizes singleton and array collections without changing the decoded values", () => {
    const script = {
      elementID: 8, functionName: "Press", scriptType: "Event",
      code: "function Press() { return 7; }",
    };
    const event = {
      eventId: "Down", eventName: null, eventType: "Script", script: script.code,
      eventHandler: { objectId: 12, elementId: 8, systemId: 0, flags: 4 },
    };
    const definition = {
      ...identity,
      faceplate: { events: event },
      screenItems: [{}, { events: [event], proprietaryShape: true }],
      scriptModules: [
        {},
        { objectID: 12, name: "Events", scriptType: "Event", globalSection: "", scripts: script },
        { scripts: [script] },
      ],
    };
    const result = validateFaceplateDefinition(definition);
    if (!result.ok) throw new Error(result.errors.join("\n"));

    const normalized = normalizeFaceplateScripts(result.value);
    expect(normalized.modules.map(({ scripts }) => scripts)).toEqual([[], [script], [script]]);
    expect(normalized.elements.map(({ index, events }) => ({ index, events }))).toEqual([
      { index: null, events: [event] },
      { index: 1, events: [event] },
    ]);
    expect(normalized.elements[1]?.element.proprietaryShape).toBe(true);
    expect(result.value).toBe(definition);
    expect(result.value.faceplate?.events).toBe(event);
    expect(result.value.scriptModules?.[1]?.scripts).toBe(script);
  });

  it.each([
    [{ scriptModules: [{ objectID: 1.5 }] }, "scriptModules[0].objectID"],
    [{ scriptModules: [{ scripts: { code: 4 } }] }, "scriptModules[0].scripts.code"],
    [{ scriptModules: [{ scripts: [false] }] }, "scriptModules[0].scripts[0]"],
    [{ faceplate: { events: false } }, "faceplate.events"],
    [{ screenItems: [{ events: [{ eventName: 9 }] }] }, "screenItems[0].events[0].eventName"],
  ])("rejects malformed script data at %j (%s)", (fields, path) => {
    const result = validateFaceplateDefinition({ ...identity, ...fields });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors).toContainEqual(expect.stringContaining(`${path}:`));
  });
});
