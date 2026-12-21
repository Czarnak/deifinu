import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { expectSceneScreenshot } from "./scene-screenshot.mjs";

const width = 384;
const height = 238;
const straightLength = 126;
const strokeWidths = [1, 2, 3, 5];
const straightColor = "0xFF264D73";

function shape(id, objectType, box, properties) {
  const [x, y, width, height] = box;
  return {
    id, name: id, kind: "item", objectType, visible: true, faceplateType: null,
    geometry: { kind: "box", x, y, width, height, points: null },
    properties: {
      ObjectType: objectType, Left: x, Top: y, Width: width, Height: height,
      EndType: "Arrow", ...properties,
    },
    children: [],
  };
}

function line(id, x, y, length, lineWidth, properties = {}) {
  return shape(id, "HmiLine", [x, y, length, 0], {
    X1: 0, Y1: 0, X2: length, Y2: 0, LineColor: straightColor, LineWidth: lineWidth, ...properties,
  });
}

async function openLineEnds(page, testInfo, alphaProbe = false) {
  const items = alphaProbe ? [line("alpha", 30, 90, straightLength, 10, { LineColor: "0x800000FF" })] : [
    ...strokeWidths.map((lineWidth, index) => line(`width-${lineWidth}`, 30, 32 + index * 36, straightLength, lineWidth)),
    line("negative-rotation", 222, 64, 86, 3, { RotationAngle: -45, LineColor: "0xFF6A4D9C" }),
    line("half-turn", 222, 123, 86, 5, { RotationAngle: 180, LineColor: "0xFF6A4D9C" }),
    line("dashed", 30, 194, straightLength, 3, { StartType: "Arrow", DashType: "Dash", LineColor: "0xFFA84A37" }),
    shape("polyline", "HmiPolyline", [197, 172, 66, 32], {
      Points: [[0, 32], [27, 0], [66, 19]], StartType: "Arrow", LineWidth: 3, LineColor: "0xFF276F60",
    }),
    shape("arc", "HmiCircularArc", [298, 161, 52, 52], {
      StartAngle: 0, AngleRange: -145, LineWidth: 3, LineColor: "0xFF276F60",
    }),
  ];
  const name = "Line ends";
  const sourcePath = "Demo/Screens/Line ends.screen.hmi.yml";
  const sourceFile = `source/${sourcePath}`;
  const manifest = {
    schemaVersion: "0.4", name, createdAt: "2026-01-01T00:00:00Z",
    source: { tiaVersion: "V21.1", project: null, hmiDevice: null, deviceType: null },
    languages: ["en-US"], registry: null,
    contents: { screens: ["line-ends.json"], faceplates: [], scenarios: [], sources: [sourceFile], lists: "lists/index.json" },
  };
  const screen = {
    name, sourcePath, width, height, diagnostics: [],
    root: {
      id: "screen", name, kind: "screen", visible: true, faceplateType: null, objectType: "HmiScreen", geometry: null,
      properties: {
        ObjectType: "HmiScreen", Width: width, Height: height, BackColor: alphaProbe ? "0xFFFFFFFF" : "0xFFF4F7FA",
      },
      children: [{
        id: "layer", name: "Layer_0", kind: "layer", visible: true, faceplateType: null,
        objectType: "HmiLayerPart", properties: { ObjectType: "HmiLayerPart", Layer: 0 }, geometry: null, children: items,
      }],
    },
  };
  const folder = testInfo.outputPath("line-ends.deifinu");
  await mkdir(join(folder, "lists"), { recursive: true });
  await mkdir(join(folder, "source", "Demo", "Screens"), { recursive: true });
  await writeFile(join(folder, "bundle.json"), JSON.stringify(manifest));
  await writeFile(join(folder, "line-ends.json"), JSON.stringify(screen));
  await writeFile(join(folder, manifest.contents.lists), JSON.stringify({
    schemaVersion: manifest.schemaVersion, textLists: {}, graphicLists: {},
  }));
  await writeFile(join(folder, sourceFile), JSON.stringify({ Screens: { [name]: screen.root.properties } }));
  await page.goto("/");
  await page.context().setOffline(true);
  await page.locator("input[webkitdirectory]").setInputFiles(folder);
  const scene = page.locator("[data-render-screen]").first();
  await expect(scene).toBeVisible();
  await page.getByRole("button", { name: /^100\s*%$/ }).click();
  await expect(scene).toHaveCSS("width", `${width}px`);
  await expect(scene).toHaveCSS("height", `${height}px`);
  return scene;
}

test("renders full shafts and solid arrowheads at the configured widths", async ({ page }, testInfo) => {
  const scene = await openLineEnds(page, testInfo);
  const item = (id) => scene.locator(`[data-render-item="${id}"]`);
  const shafts = (id) => item(id).locator('svg [fill="none"]');
  const shaft = (id) => shafts(id).last();
  const head = (id) => item(id).locator('svg path[fill]:not([fill="none"])');

  for (const lineWidth of strokeWidths) {
    const id = `width-${lineWidth}`;
    const halfHead = 1.5 * lineWidth;
    await expect(shaft(id)).toHaveAttribute("stroke-width", String(lineWidth));
    await expect(head(id)).toHaveAttribute("fill", "#264d73");
    const lineEnd = await shaft(id).evaluate((element) => element.getPointAtLength(element.getTotalLength()).x);
    expect(lineEnd).toBe(straightLength);
    const bounds = await head(id).evaluate((element) => {
      const { x, y, width, height } = element.getBBox();
      return { x, y, width, height };
    });
    expect(bounds).toEqual({ x: lineEnd - halfHead, y: -halfHead, width: 2 * halfHead, height: 2 * halfHead });
  }

  await expect(item("negative-rotation")).toHaveAttribute("style", /transform: rotate\(-45deg\)/);
  await expect(item("half-turn")).toHaveAttribute("style", /transform: rotate\(180deg\)/);
  await expect(head("negative-rotation")).toHaveAttribute("fill", "#6a4d9c");
  await expect(head("half-turn")).toHaveAttribute("fill", "#6a4d9c");
  await expect(shafts("dashed")).toHaveCount(2);
  await expect(shafts("dashed").first()).toHaveAttribute("stroke-dasharray", "0 3 9 0");
  await expect(shafts("dashed").first()).toHaveAttribute("stroke", "#ffffff");
  await expect(shaft("dashed")).toHaveAttribute("stroke-dasharray", "9 3");
  await expect(head("dashed")).toHaveCount(2);
  await expect(item("dashed").locator('svg path[stroke-dasharray]')).toHaveCount(0);
  await expect(head("polyline")).toHaveCount(2);
  await expect(shaft("arc")).toHaveAttribute("d", /\bA\b/);
  await expect(head("arc")).toHaveAttribute("fill", "#276f60");
});

test("matches the line-end snapshot", async ({ page }, testInfo) => {
  const scene = await openLineEnds(page, testInfo);
  await expectSceneScreenshot(scene, "line-ends.png");
});

test("composites 128/255 alpha independently on the shaft and marker", async ({ page }, testInfo) => {
  const scene = await openLineEnds(page, testInfo, true);
  const screenshot = await scene.screenshot({ animations: "disabled" });
  const samples = await page.evaluate(async (png) => {
    const image = await globalThis.createImageBitmap(new Blob([new Uint8Array(png)], { type: "image/png" }));
    const canvas = new globalThis.OffscreenCanvas(image.width, image.height);
    const context = canvas.getContext("2d");
    context.drawImage(image, 0, 0);
    image.close();
    // Sample the shaft, the overlap before the endpoint at x = 156, then the marker alone.
    return [[100, 90], [150, 90], [164, 90]].map(([x, y]) => Array.from(context.getImageData(x, y, 1, 1).data));
  }, Array.from(screenshot));

  expect(samples).toEqual([[127, 127, 255, 255], [63, 63, 255, 255], [127, 127, 255, 255]]);
});
