import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { bundleArchiveInput, bundleFolderInput } from "./workspace.mjs";

// Independent consumer example. The optional producer check uses the unmodified
// folder and archive from the paired CLI, with no registry or Saved files.
async function createExample(folder, { windowed = false, mismatch = false, guard } = {}) {
  const original = { type: "Inner", version: "1.1", containedType: "Inner_V_1_1",
    path: "faceplates/Inner/definition.json", contentHash: "1".repeat(64) };
  const inner = mismatch ? { type: "Inner", version: "1.2", containedType: "Inner_V_1_2",
    path: "faceplates/Changed/definition.json", contentHash: "3".repeat(64) } : original;
  const outer = { type: "Outer", version: "1.0", containedType: "Outer_V_1_0",
    path: "faceplates/Outer/definition.json", contentHash: "2".repeat(64), children: [{ ...inner, itemId: "5" }] };
  const faceplates = mismatch ? [outer, original, inner] : [outer, inner];
  // Both placements share Inner. Only the Valve wrapper carries the compiled restriction.
  const protectedOuter = { ...outer, type: "Restricted", containedType: "Restricted_V_1_0",
    path: "faceplates/Restricted/definition.json", contentHash: "4".repeat(64) };
  if (guard === "authorization") faceplates.push(protectedOuter);
  const sourcePath = "Demo/Panel/Screens/Overview.screen.hmi.yml";
  const source = "Demo/Panel/Screens/Overview.screen.VirtualEventModule.hmi.js";
  const instances = ["Valve", "Pump"];
  async function save(file, value) {
    const path = join(folder, file);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, typeof value === "string" ? value : JSON.stringify(value));
  }
  const screens = ["screens/Overview.json"];
  const sources = ["source/" + sourcePath, "source/" + source];
  if (windowed) {
    const host = "Demo/Panel/Screens/Host.screen.hmi.yml";
    screens.unshift("screens/Host.json");
    sources.unshift("source/" + host);
    const properties = { Left: 0, Top: 0, Width: 504, Height: 120, Screen: "Overview" };
    await save("screens/Host.json", { name: "Host", sourcePath: host, width: 504, height: 120, diagnostics: [],
      root: { id: "host", name: "Host", objectType: "HmiScreen", kind: "screen", visible: true,
        properties: { Width: 504, Height: 120 }, geometry: null, faceplateType: null,
        children: [{ id: "portal", name: "Portal", kind: "item", objectType: "HmiScreenWindow", visible: true,
          geometry: { kind: "box", x: 0, y: 0, width: 504, height: 120, points: null },
          faceplateType: null, children: [], properties }] } });
    await save("source/" + host, { Screens: { Host: { ObjectType: "HmiScreen", Width: 504, Height: 120,
      Layers: { Main: { ObjectType: "HmiLayerPart", Items: { Portal: { ObjectType: "HmiScreenWindow", ...properties } } } },
    } } });
  }
  await save("bundle.json", {
    schemaVersion: "0.6", name: "Interface events", createdAt: "2026-12-10T00:00:00Z",
    producer: { name: "Synthetic", version: "1.0.0" },
    source: { tiaVersion: "V21.1", project: null, hmiDevice: "Panel", deviceType: null },
    languages: ["en-US"], registry: null,
    contents: { screens, sources, faceplates, scenarios: [] },
  });
  const screen = {
    name: "Overview", sourcePath, width: 504, height: 120, diagnostics: [],
    root: { id: "1", name: "Overview", objectType: "HmiScreen", kind: "screen", visible: true,
      properties: { Width: 504, Height: 120 }, geometry: null, faceplateType: null,
      children: instances.map((name, index) => {
        const wrapper = index === 0 && guard === "authorization" ? protectedOuter : outer;
        return {
          id: String(index + 3), name, kind: "item", objectType: "HmiFaceplateContainer", visible: true,
          faceplateType: wrapper.containedType,
          geometry: { kind: "box", x: 264 * index, y: 0, width: 240, height: 120, points: null }, children: [],
          faceplate: { status: "resolved", path: wrapper.path, contentHash: wrapper.contentHash },
          properties: { Left: 264 * index, Top: 0, Width: 240, Height: 120, ContainedType: wrapper.containedType,
            ...(index === 0 && guard === "disabled" && { Enabled: false }),
            EventHandlers: { EventHandler_0: { ObjectType: "HmiScriptEventHandler", EventName: "Pulse", Type: "Script",
              Script: "VirtualEventModule." + name + "_OnPulse" } } },
        };
      }) },
  };
  await save("screens/Overview.json", screen);
  const items = Object.fromEntries(screen.root.children.map(item => [item.name, { ObjectType: item.objectType, ...item.properties }]));
  await save("source/" + sourcePath, { Screens: { Overview: {
    ObjectType: "HmiScreen", ...screen.root.properties,
    ScriptModules: { VirtualEventModule: { ObjectType: "HmiScriptModule", ScriptFile: source.split("/").at(-1) } },
    Layers: { Main: { ObjectType: "HmiLayerPart", Items: items } },
  } } });
  await save("source/" + source, instances.map(name =>
    `export function ${name}_OnPulse(item, Code) { HMIRuntime.Trace(item.Name + " " + Code); }`).join("\n"));
  for (const reference of faceplates) {
    const emitter = reference === original || reference === inner;
    const typeSpecifier = mismatch && reference === inner ? "Bool, 0x1" : "Int, 0x3";
    const functionName = emitter ? "Trigger_OnTapped" : "Child_OnPulse";
    const trace = !guard ? "" : emitter ? 'HMIRuntime.Trace("Source 17");' : 'HMIRuntime.Trace("Relay " + Code);';
    const code = emitter
      ? `export function Trigger_OnTapped(item, x, y, modifiers, trigger) { ${trace} Faceplate.RaiseEvent("Pulse", { Code: 17 }); }`
      : `export function Child_OnPulse(item, Code) { ${trace} Faceplate.RaiseEvent("Pulse", { Code }); }`;
    const scripts = [{ elementID: 2, functionName, code }];
    const faceplate = { type: "HmiScreen", elementId: 0, properties: { Width: 240, Height: 120 } };
    if (guard && emitter) {
      // Exercise relay delivery independently of pointer input. A disabled container
      // still displays status updates, while protected scripts cannot run at all.
      scripts.push({ elementID: 3, functionName: "Inner_OnLoaded", code:
        'export function Inner_OnLoaded(item) { Faceplate.Items("Trigger").Width = 160; Faceplate.RaiseEvent("Pulse", { Code: 23 }); }' });
      faceplate.events = [{ eventType: "Script", eventId: "Loaded",
        eventHandler: { flags: 7, systemId: 4294967295, objectId: 73, elementId: 3 } }];
    }
    await save(reference.path, {
      type: reference.type, version: reference.version, compiledName: reference.containedType,
      faceplate,
      interfaceEvents: [{ name: "Pulse", params: [{ name: "Code", typeSpecifier, isArray: false }] }],
      scriptModules: [{ objectID: 73, scripts }],
      screenItems: [{
        ...(emitter
          ? { type: "HmiRectangle", elementId: 6, properties: { Name: "Trigger", Width: 192, Height: 72, Left: 24, Top: 24 } }
          : { type: "HmiFaceplateContainer", elementId: 5,
            properties: { Name: "Child", ContainedType: inner.containedType, Width: 240, Height: 120, Left: 0, Top: 0 } }),
        ...(reference === protectedOuter && { parts: [{ parts: [{ properties: {
          Authorization: { $type: "ChromID", flags: 7, systemId: 3, objectId: 55, elementId: 1 },
        } }] }] }),
        events: [{ eventType: "Script", eventHandler: { flags: 7, systemId: 4294967295, objectId: 73, elementId: 2 },
          eventId: emitter ? "Tapped" : "Unknown", eventName: emitter ? null : "Pulse" }],
      }],
    });
  }
}

async function openApproved(page, path, { archive = false, windowed = false } = {}) {
  await page.goto("/");
  const input = archive ? bundleArchiveInput(page) : bundleFolderInput(page);
  await input.setInputFiles(path);
  const scope = windowed ? page.locator('[data-render-item="portal"]') : page;
  const rectangles = scope.locator('[data-render-kind="faceplate"] [data-render-kind="faceplate"] [data-render-kind="rectangle"]');
  await expect(rectangles).toHaveCount(2);
  await rectangles.first().click();
  const trace = page.locator("summary").filter({ hasText: /^Trace \(/ });
  await expect(trace).toHaveText("Trace (0)");
  const run = page.getByRole("button", { name: "Run", exact: true });
  await run.click();
  const prompt = page.getByRole("dialog", { name: "Allow scripts for this bundle?" });
  if (windowed) {
    await prompt.getByRole("button", { name: "Keep Inspect" }).click();
    const review = page.getByRole("button", { name: "Review script permission", exact: true });
    await expect(review).toBeVisible();
    await rectangles.first().click();
    await expect(trace).toHaveText("Trace (0)");
    await review.click();
  }
  await prompt.getByRole("button", { name: "Allow scripts" }).click();
  await expect(run).toHaveAttribute("aria-pressed", "true");
  await expect(run).toBeEnabled();
  return rectangles;
}

async function exercise(page, path, options = {}) {
  const rectangles = await openApproved(page, path, options);
  await rectangles.first().click();
  if (options.mismatch) {
    await page.locator("summary").filter({ hasText: /^Problems/ }).click();
    await expect(page.locator("[data-script-problem]").filter({ hasText: /faceplate event declaration/i })).toBeVisible();
    await expect(page.locator("summary").filter({ hasText: /^Trace \(/ })).toHaveText("Trace (0)");
    return;
  }
  await page.locator("summary").filter({ hasText: /^Trace \(1\)$/ }).click();
  const traces = page.locator("[data-trace-entry]");
  await expect(traces.filter({ hasText: "Valve 17" })).toHaveCount(1);
  await expect(traces.filter({ hasText: "Pump 17" })).toHaveCount(0);
  await rectangles.last().click();
  await expect(traces.filter({ hasText: "Pump 17" })).toHaveCount(1);
  await expect(traces).toHaveCount(2);
}

test("nested faceplate events reach only their own container after approval and reload", async ({ page }, testInfo) => {
  const folder = testInfo.outputPath("interface-events");
  await createExample(folder);
  await exercise(page, folder);
  await exercise(page, folder);
});

test("nested events keep the owning screen window's two placements distinct", async ({ page }, testInfo) => {
  const folder = testInfo.outputPath("window");
  await createExample(folder, { windowed: true });
  await exercise(page, folder, { windowed: true });
});

test("a second child version cannot borrow an older compatible signature", async ({ page }, testInfo) => {
  const folder = testInfo.outputPath("version");
  await createExample(folder, { mismatch: true });
  await exercise(page, folder, { mismatch: true });
});

for (const guard of ["authorization", "disabled"]) {
  test(`nested Pulse respects the ${guard} guard on clicks and load-driven relays`, async ({ page }, testInfo) => {
    const folder = testInfo.outputPath(guard);
    await createExample(folder, { guard });
    const rectangles = await openApproved(page, folder);
    const valve = rectangles.first();
    const pump = rectangles.last();
    await expect(valve).toBeVisible();
    await expect(valve).toHaveAttribute("data-render-script-enabled", "false");
    await expect(pump).toHaveAttribute("data-render-script-enabled", "true");
    await expect(pump).toHaveCSS("width", "160px");
    await expect(valve).toHaveCSS("width", guard === "disabled" ? "160px" : "192px");

    await page.locator("summary").filter({ hasText: /^Trace \(/ }).click();
    const traces = page.locator("[data-trace-entry]");
    await expect(traces.filter({ hasText: "Pump 23" })).toHaveCount(1);
    await expect(traces.filter({ hasText: "Relay 23" })).toHaveCount(1);
    await expect(traces).toHaveCount(2);
    await valve.click();
    await pump.click();
    await expect(traces.filter({ hasText: "Pump 17" })).toHaveCount(1);
    await expect(traces.filter({ hasText: "Source 17" })).toHaveCount(1);
    await expect(traces.filter({ hasText: "Relay 17" })).toHaveCount(1);
    await expect(traces.filter({ hasText: "Valve" })).toHaveCount(0);
    await expect(traces).toHaveCount(5);
  });
}

const handoff = process.env.DEIFINU_PULSE_HANDOFF;
if (handoff) {
  test("the compiled producer relays Pulse from the reopened folder and ZIP", async ({ page }) => {
    await exercise(page, resolve(handoff, "folder"));
    await exercise(page, resolve(handoff, "pulse.deifinu"), { archive: true });
  });
}
