import { cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { expectSceneScreenshot } from "./scene-screenshot.mjs";

const demoFolder = fileURLToPath(new URL("../../examples/render-demo.deifinu/", import.meta.url));
const demoImage = fileURLToPath(new URL(
  "../../examples/render-demo.deifinu/faceplates/MixerStatus/1.0/graphics/mixer.png",
  import.meta.url,
));

async function openDemo(page, folder = demoFolder) {
  await page.goto("/");
  await page.context().setOffline(true);
  await page.locator("input[webkitdirectory]").setInputFiles(folder);

  const scene = page.locator("[data-render-screen]").first();
  await expect(scene.getByText("Mixer cell", { exact: true })).toBeVisible();
  await expect(scene.getByText("Mixer status", { exact: true })).toBeVisible();
  await expect(scene.locator("[data-render-embed]")).toHaveCount(2);
  await expect(scene.locator("img")).toHaveCount(1);
  await expect.poll(() => scene.locator("img").evaluate((image) => image.naturalWidth)).toBe(96);
  return scene;
}

test("inspects and compares a locally opened screen offline @smoke", async ({ page }) => {
  const scene = await openDemo(page);
  const speed = scene.getByRole("textbox", { name: "Speed", exact: true });
  await expect(speed).toHaveValue("36.5");
  await expect(speed).toHaveCSS("border-top-width", "0px");
  await expect(speed).toHaveCSS("padding-inline-start", "0px");
  await expect(speed).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
  const speedUnit = scene.getByText("rpm", { exact: true });
  await expect(speedUnit).toBeVisible();
  expect(await speedUnit.evaluate((unit) => {
    const text = unit.ownerDocument.createRange();
    text.selectNodeContents(unit);
    return text.getClientRects().length;
  })).toBe(1);
  const titleItem = scene.locator('[data-render-kind="text"]').filter({ hasText: "Mixer cell" });
  const treeTitle = page.getByRole("button", { name: "Heading", exact: true });
  await titleItem.click();
  await expect(treeTitle).toHaveAttribute("aria-pressed", "true");

  const properties = page.getByRole("region", { name: "Object properties", exact: true });
  await expect(properties.getByRole("button", { name: "Render model" })).toHaveAttribute("aria-pressed", "true");
  await expect(properties.getByText("Mixer cell", { exact: true })).toBeVisible();
  await properties.getByRole("button", { name: "Exported properties" }).click();
  await expect(properties.locator("pre")).toContainText('"Text": "TextLibrary.Title"');
  await properties.getByRole("button", { name: "Render model" }).click();

  await page.getByRole("button", { name: "Rotation label", exact: true }).click();
  const rotationLabel = scene.locator('[data-render-kind="text"]').filter({ hasText: "Layer overlap" });
  await expect(rotationLabel).toHaveAttribute("data-render-selected", "true");

  await page.getByLabel("Language", { exact: true }).selectOption("pl-PL");
  await expect(scene.getByText("Stanowisko mieszania", { exact: true })).toBeVisible();

  await page.getByLabel("Compare screenshot", { exact: true }).setInputFiles(demoImage);
  const screenshot = page.locator(".screen-inspector__screenshot");
  await expect.poll(() => screenshot.evaluate((image) => image.naturalWidth)).toBe(96);
  await page.getByRole("spinbutton").first().fill("11");
  await expect(screenshot).toHaveCSS("left", "11px");
  await page.getByRole("slider").press("End");
  await expect(page.locator(".screen-inspector__render-content")).toHaveCSS("opacity", "0");
  await page.getByRole("button", { name: "Remove screenshot", exact: true }).click();
  await expect(screenshot).toHaveCount(0);

  await page.getByRole("combobox", { name: "Screen", exact: true }).selectOption({ label: "Detail" });
  const pendingDownload = page.waitForEvent("download");
  await page.getByRole("button", { name: "Save render model", exact: true }).click();
  const download = await pendingDownload;
  expect(download.suggestedFilename()).toBe("Detail-render-model.json");
  const model = JSON.parse(await readFile(await download.path(), "utf8"));
  expect(model).toMatchObject({ name: "Detail", width: 260, height: 150 });
  expect(model.items.length).toBeGreaterThan(0);
  expect(model).not.toHaveProperty("screens");
  expect(model).not.toHaveProperty("faceplates");
});

test("renders named PNG and SVG graphics offline and reports a missing reference @smoke", async ({ page }) => {
  const scene = await openDemo(page);
  await expect(page.getByRole("combobox", { name: "Preview", exact: true })).toHaveValue("editor");
  await page.getByRole("combobox", { name: "Screen", exact: true }).selectOption({ label: "Graphics" });

  for (const [name, width] of [["GraphicCollection.Pump badge", 96], ["GraphicCollection.Valve indicator", 80]]) {
    const image = scene.getByRole("img", { name, exact: true });
    await expect(image).toBeVisible();
    await expect(image).toHaveAttribute("src", /^blob:/);
    await expect.poll(() => image.evaluate((element) => element.naturalWidth)).toBe(width);
  }
  await expect(scene.locator("img")).toHaveCount(2);
  await expect(scene.locator("#valve-drawing")).toHaveCount(0);

  const pump = scene.getByRole("img", { name: "GraphicCollection.Pump badge", exact: true });
  await page.getByRole("button", { name: "Hide Pump display", exact: true }).click();
  await expect(pump).toHaveCount(0);
  await page.getByRole("button", { name: "Show Pump display", exact: true }).click();
  await expect(pump).toBeVisible();

  const missing = scene.locator(".render-placeholder");
  await expect(missing).toContainText("GraphicCollection.Unavailable badge");
  await page.getByText(/^Problems \(/).click();
  await expect(page.getByRole("button", { name: /Missing image.*Unavailable badge.*was not captured/ })).toBeVisible();
  await expect(page.getByText("Project graphics", { exact: true }).locator("+ dd")).toHaveText("2");
  await expect(page.getByText("Unnamed graphics", { exact: true }).locator("+ dd")).toHaveText("0");
});

test("reports an unreadable project graphic in Problems @smoke", async ({ page }, testInfo) => {
  const folder = testInfo.outputPath("corrupt-demo");
  await cp(demoFolder, folder, { recursive: true });
  const imagePath = join(folder, "graphics", "pump-badge.png");
  const original = await readFile(imagePath);
  await writeFile(imagePath, new Uint8Array(original.length));

  const scene = await openDemo(page, folder);
  const selector = page.getByRole("combobox", { name: "Screen", exact: true });
  await selector.selectOption({ label: "Graphics" });
  await expect(scene.locator(".render-placeholder").filter({ hasText: "Pump badge" }))
    .toContainText("Graphic could not be loaded");
  await page.getByText(/^Problems \(/).click();
  await expect(page.getByRole("button", { name: /Pump display.*Graphic could not be loaded.*Pump badge/ })).toBeVisible();
  await expect(scene.getByRole("img", { name: "GraphicCollection.Valve indicator" })).toBeVisible();

  await selector.selectOption({ label: "Overview" });
  await page.getByText(/^Problems \(/).click();
  await expect(page.getByText("Graphic could not be loaded", { exact: false })).toHaveCount(0);
});

test("matches both renders at their configured resolutions", async ({ page }) => {
  const scene = await openDemo(page);
  await page.getByRole("combobox", { name: "Preview", exact: true }).selectOption({ label: "At rest" });
  await expect(scene.locator("img")).toBeVisible();
  const actualSize = page.getByRole("button", { name: /^100\s*%$/ });
  await actualSize.click();
  await expect(scene).toHaveCSS("width", "720px");
  await expect(scene).toHaveCSS("height", "400px");
  await expectSceneScreenshot(scene, "overview.png");

  await page.getByRole("combobox", { name: "Screen", exact: true }).selectOption({ label: "Detail" });
  await actualSize.click();
  await expect(scene).toHaveCSS("width", "260px");
  await expect(scene).toHaveCSS("height", "150px");
  await expectSceneScreenshot(scene, "detail.png");
});
