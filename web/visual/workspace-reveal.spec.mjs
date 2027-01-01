/* global document, Image */
import { appendFile, cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { bundleFolderInput } from "./workspace.mjs";

const demoFolder = fileURLToPath(new URL("../../examples/script-demo.deifinu/", import.meta.url));

async function openDemo(page, testInfo, { outliers = false } = {}) {
  const folder = testInfo.outputPath("workspace-demo");
  await cp(demoFolder, folder, { recursive: true });
  const mainPath = join(folder, "screens", "Main.json");
  const screen = JSON.parse(await readFile(mainPath, "utf8"));
  screen.width = 1280;
  screen.height = 645;

  // Move the existing subscription so only the off-screen circle can write LastSetpoint.
  const readout = screen.root.children.find((item) => item.id === "readout");
  const trigger = readout.properties.Dynamics.Text;
  delete readout.properties.Dynamics;
  screen.root.children.push({
    id: "monitor", name: "Monitor", kind: "item", objectType: "HmiCircle", visible: true,
    faceplateType: null, children: [],
    geometry: { kind: "ellipse", x: 1385, y: 106, width: 48, height: 48, points: null },
    properties: {
      CenterX: 1409, CenterY: 130, Radius: 24, BackColor: "#00b658",
      Dynamics: { BackColor: { ...trigger, Property: "BackColor" } },
    },
  }, {
    id: "edge", name: "Edge", kind: "item", objectType: "HmiRectangle", visible: true,
    faceplateType: null, children: [],
    geometry: { kind: "box", x: 1241, y: 118, width: 40, height: 24, points: null },
    properties: { Left: 1241, Top: 118, Width: 40, Height: 24, BorderWidth: 0, BackColor: "#ff00ff" },
  });

  if (outliers) {
    Object.assign(screen.root.properties, { Width: screen.width, Height: screen.height });
    // The native wireframe samples miss the actual right edge (2561) by more than one pixel.
    const points = Array.from({ length: 46 }, (_, index) => {
      const angle = (4 + 8 * index) * Math.PI / 180;
      return { x: 2061 + 500 * Math.cos(angle), y: 300 + 500 * Math.sin(angle) };
    });
    const xs = points.map(({ x }) => x), ys = points.map(({ y }) => y);
    const x = Math.min(...xs), y = Math.min(...ys);
    screen.root.children.push({
      id: "circle", name: "Rotated circle", kind: "item", objectType: "HmiCircle", visible: true,
      faceplateType: null, children: [],
      properties: { CenterX: 2061, CenterY: 300, Radius: 500, RotationAngle: 4 },
      geometry: { kind: "polygon", x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y, points },
    });
    const box = (id, name, x) => ({
      id, name, kind: "item", objectType: "HmiRectangle", visible: true,
      faceplateType: null, children: [],
      geometry: { kind: "box", x, y: 216, width: 40, height: 24, points: null },
      properties: { Left: x, Top: 216, Width: 40, Height: 24 },
    });
    screen.root.children.push(box("distant", "Distant object", 3000), {
      id: "aux", name: "Auxiliary", kind: "layer", objectType: "HmiLayerPart", visible: true,
      faceplateType: null, geometry: null, properties: {},
      children: [box("partial", "One pixel beyond", -1281), box("exact", "Exact fit", -1280)],
    });
  }
  const events = screen.root.properties.EventHandlers;
  events.Loaded.Script = "VirtualEventModule.LoadMain";
  events.Unloaded = { ObjectType: "HmiScriptEventHandler", Script: "VirtualEventModule.UnloadMain" };
  await appendFile(join(folder, "source", "Simulator", "Screens", "Main.screen.VirtualEventModule.hmi.js"),
    '\nexport function LoadMain(item) { Main_OnLoaded(item); HMIRuntime.Trace("Main loaded"); }\n' +
    'export function UnloadMain() { HMIRuntime.Trace("Main unloaded"); }\n');
  await writeFile(mainPath, JSON.stringify(screen));

  await page.goto("/");
  await bundleFolderInput(page).setInputFiles(folder);
  await expect(page.getByRole("status").filter({ hasText: "Script runner demo" })).toBeVisible();
  const frame = page.locator(".screen-inspector__render-frame");
  const reveal = page.getByRole("checkbox", { name: "Show outside screen", exact: true });
  await expect(reveal).not.toBeChecked();
  return { frame, reveal, monitor: frame.locator('[data-render-item="monitor"]') };
}

async function relativeOrigin(locator) {
  return locator.evaluate((element) => {
    const root = element.closest(".screen-inspector__render-pixels");
    const native = root.getBoundingClientRect();
    const target = element.getBoundingClientRect();
    const scale = native.width / root.offsetWidth;
    return [Math.round((target.x - native.x) / scale), Math.round((target.y - native.y) / scale)];
  });
}

// Measure paint directly. CSS clipping leaves the item's DOM width unchanged.
async function paintedWidth(page, screenshot) {
  return page.evaluate(async (png) => {
    const image = new Image();
    image.src = "data:image/png;base64," + png;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0);
    const { data } = context.getImageData(0, 0, image.width, image.height);
    let widest = 0;
    let run = 0;
    for (let i = 0; i < data.length; i += 4) {
      run = data[i] > 240 && data[i + 1] < 30 && data[i + 2] > 240 ? run + 1 : 0;
      widest = Math.max(run, widest);
    }
    return widest;
  }, screenshot.toString("base64"));
}

test("diagnostic reveal lists original positions beyond the workspace without relocating them @smoke", async ({ page }, testInfo) => {
  const { frame, reveal } = await openDemo(page, testInfo, { outliers: true });
  const summary = page.locator("summary").filter({ hasText: "Beyond diagnostic workspace" });
  await expect(summary).toHaveCount(0);
  await reveal.check();
  await expect(summary).toHaveText("Beyond diagnostic workspace (3)");
  await summary.click();
  const report = summary.locator("..");
  await expect(report).toContainText(/cannot be fully revealed/i);
  const rows = report.getByRole("listitem");
  await expect(rows).toHaveCount(3);
  await expect(rows.filter({ hasText: "Rotated circle" })).toHaveCount(1);
  await expect(rows.filter({ hasText: "Distant object" })).toContainText("3000");
  await expect(rows.filter({ hasText: "Auxiliary" })).toContainText(/One pixel beyond.*-1281/);
  await page.getByRole("button", { name: "Center workspace", exact: true }).click();
  const distant = frame.locator('[data-render-item="distant"]');
  await expect(distant).not.toBeInViewport();
  expect(await relativeOrigin(distant)).toEqual([3000, 216]);
  await reveal.uncheck();
  await expect(summary).toHaveCount(0);
  expect(await relativeOrigin(distant)).toEqual([3000, 216]);
});

test("reveal paints the one-unit overhang and restores the normal view @smoke", async ({ page }, testInfo) => {
  const { frame, reveal, monitor } = await openDemo(page, testInfo);
  const actual = page.getByRole("button", { name: "100%", exact: true });
  await actual.click();
  const scroll = await frame.evaluate((pane) => {
    pane.scrollTo(pane.scrollWidth, 27);
    return [pane.scrollLeft, pane.scrollTop];
  });
  expect(scroll[1]).toBeGreaterThan(0);
  async function capture(name) {
    // Match page scroll and hover position before comparing native pixels.
    await page.mouse.move(0, 0);
    await frame.evaluate((pane) => pane.scrollIntoView({ block: "center" }));
    return frame.screenshot({ animations: "disabled", path: testInfo.outputPath(name + ".png") });
  }
  const normal = await capture("normal");
  expect(await paintedWidth(page, normal)).toBe(39);
  await expect(monitor).not.toBeInViewport();
  const original = await monitor.elementHandle();

  await reveal.check();
  await expect(frame).toHaveAttribute("data-show-outside", "true");
  await page.getByRole("button", { name: "Center workspace", exact: true }).click();
  await expect(monitor).toBeInViewport();
  expect(await monitor.evaluate((node, previous) => node === previous, original)).toBe(true);
  const wireframe = page.getByRole("checkbox", { name: "Show wireframe", exact: true });
  await wireframe.check();
  await expect(frame.locator(".screen-inspector__render-overlay > svg")).toHaveCSS("overflow", "visible");
  await expect(frame.locator('[data-wireframe-node="monitor"]')).toBeInViewport();
  await wireframe.uncheck();
  await page.getByRole("button", { name: "Center screen", exact: true }).click();
  await actual.click();
  await frame.evaluate((pane) => {
    const edge = pane.querySelector('[data-render-item="edge"]').getBoundingClientRect();
    const view = pane.getBoundingClientRect();
    pane.scrollBy(edge.left - view.left - 60, edge.top - view.top - 100);
  });
  await expect(monitor).toBeInViewport();
  expect(await paintedWidth(page, await frame.screenshot())).toBe(40);

  await reveal.uncheck();
  await expect(actual).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => frame.evaluate((pane) => [pane.scrollLeft, pane.scrollTop])).toEqual(scroll);
  await expect(monitor).not.toBeInViewport();
  expect(await monitor.evaluate((node, previous) => node === previous, original)).toBe(true);
  expect((await capture("restored")).equals(normal)).toBe(true);

  await page.locator(".screen-inspector__screenshot-input").setInputFiles(testInfo.outputPath("normal.png"));
  const image = frame.locator(".screen-inspector__screenshot");
  await expect(image).toBeVisible();
  await reveal.check();
  await page.getByRole("button", { name: "Center workspace", exact: true }).click();
  expect(await relativeOrigin(image)).toEqual([0, 0]);
  await expect(frame.locator(".screen-inspector__render-content")).toHaveCSS("opacity", "0.5");
  await expect(image.locator("..")).toHaveCSS("overflow", "clip");
});

test("reveal keeps the approved scene, popup and off-screen tag subscription live @smoke", async ({ page }, testInfo) => {
  const { frame, reveal } = await openDemo(page, testInfo);
  const run = page.getByRole("button", { name: "Run", exact: true });
  await run.click();
  const prompt = page.getByRole("dialog", { name: "Allow scripts for this bundle?" });
  await prompt.getByRole("button", { name: "Allow scripts" }).click();
  const readout = frame.locator('[data-render-item="readout"]');
  await expect(readout).toHaveText("Ready for input");
  const clock = frame.locator('[data-render-item="clock"]');
  await expect(clock).toHaveText(/^\d{2}:\d{2}:\d{2}$/);
  const original = await readout.elementHandle();
  const field = page.getByRole("textbox", { name: "Setpoint", exact: true });
  await page.locator("summary").filter({ hasText: /^Write log/ }).click();
  const records = page.getByRole("row").filter({ hasText: /LastSetpoint.*Script.*RecordSetpoint/ });
  async function write(value, count) {
    await field.fill(value);
    await field.press("Enter");
    await expect(readout).toHaveText(value + " accepted");
    await expect(records).toHaveCount(count);
    await expect(records.first().locator("td").nth(2)).toHaveText(value);
  }
  await write("27", 1);
  await frame.locator('[data-render-item="open-popup"]').click();
  const popup = page.getByRole("region", { name: "Details panel" });
  await expect(popup.locator('[data-render-item="details-status"]')).toHaveText("Details ready");
  const originalPopup = await popup.elementHandle();
  const origin = await relativeOrigin(popup);
  for (const [outside, previous, next, count] of [[true, "27", "31", 2], [false, "31", "43", 3]]) {
    await reveal.setChecked(outside);
    await expect(prompt).toHaveCount(0);
    await expect(run).toHaveAttribute("aria-pressed", "true");
    expect(await readout.evaluate((node, old) => node === old, original)).toBe(true);
    expect(await popup.evaluate((node, old) => node === old, originalPopup)).toBe(true);
    expect(await relativeOrigin(popup)).toEqual(origin);
    await expect(readout).toHaveText(previous + " accepted");
    await expect(field).toHaveValue(previous);
    const tick = await clock.textContent();
    await expect(clock).not.toHaveText(tick);
    await write(next, count);
  }

  await reveal.check();
  await frame.locator('[data-render-item="next-screen"]').click();
  await expect(frame.locator('[data-render-item="back-screen"]')).toBeVisible();
  await expect(reveal).not.toBeChecked();
  await page.locator("summary").filter({ hasText: /^Trace \(2\)$/ }).click();
  const traces = page.locator("[data-trace-entry]");
  await expect(traces.filter({ hasText: "Main loaded" })).toHaveCount(1);
  await expect(traces.filter({ hasText: "Main unloaded" })).toHaveCount(1);
});
