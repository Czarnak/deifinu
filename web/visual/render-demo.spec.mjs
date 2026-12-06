import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

const demoFolder = fileURLToPath(new URL("../../examples/render-demo.deifinu/", import.meta.url));
const demoImage = fileURLToPath(new URL(
  "../../examples/render-demo.deifinu/faceplates/MixerStatus/1.0/graphics/mixer.png",
  import.meta.url,
));

async function openDemo(page) {
  await page.goto("/");
  await page.context().setOffline(true);
  await page.locator("input[webkitdirectory]").setInputFiles(demoFolder);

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
  await expect(scene.getByText(/36\.5\s*rpm/)).toBeVisible();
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

test("matches both renders at their configured resolutions", async ({ page }) => {
  const scene = await openDemo(page);
  const actualSize = page.getByRole("button", { name: /^100\s*%$/ });
  await actualSize.click();
  await expect(scene).toHaveCSS("width", "720px");
  await expect(scene).toHaveCSS("height", "400px");
  await expect(scene).toHaveScreenshot("overview.png", { animations: "disabled" });

  await page.getByRole("combobox", { name: "Screen", exact: true }).selectOption({ label: "Detail" });
  await actualSize.click();
  await expect(scene).toHaveCSS("width", "260px");
  await expect(scene).toHaveCSS("height", "150px");
  await expect(scene).toHaveScreenshot("detail.png", { animations: "disabled" });
});
