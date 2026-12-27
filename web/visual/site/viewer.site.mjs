import { cp, mkdir, mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { exampleButton } from "../workspace.mjs";
import { chooseBundle, deflatedBundle, dropArchive, openedBundle, renderDemoFolder } from "./bundles.mjs";

const demoName = "Mixer cell demo";

function screenPicker(page) {
  return page.getByRole("combobox", { name: "Screen", exact: true });
}

function mainScene(page) {
  return page.locator("[data-render-screen]").first();
}

test("the lazy example renders PNG and SVG and responds to a simulated tag write", async ({ page }) => {
  await page.goto("app/");
  const lazyChunk = page.waitForResponse((response) =>
    /^\/deifinu\/app\/assets\/render-demo-[^/]+\.js$/.test(new URL(response.url()).pathname),
  );
  await exampleButton(page).click();
  expect((await lazyChunk).ok()).toBe(true);
  await expect(openedBundle(page, demoName)).toBeVisible();
  const scene = mainScene(page);
  await expect(scene.getByText("Mixer cell", { exact: true })).toBeVisible();

  const screen = screenPicker(page);
  await screen.selectOption({ label: "Graphics" });
  await expect(page).toHaveURL(/#example=demo&screen=Graphics$/);
  for (const [name, width] of [["GraphicCollection.Pump badge", 96], ["GraphicCollection.Valve indicator", 80]]) {
    const image = scene.getByRole("img", { name, exact: true });
    await expect(image).toBeVisible();
    await expect(image).toHaveAttribute("src", /^blob:/);
    await expect.poll(() => image.evaluate((element) => element.naturalWidth)).toBe(width);
  }

  await screen.selectOption({ label: "Dynamics" });
  await expect(page).toHaveURL(/#example=demo&screen=Dynamics$/);
  const range = scene.locator('[data-render-item="4"] rect');
  await expect(range).toHaveCSS("fill", "rgb(41, 132, 94)");
  await page.getByRole("button", { name: "Tags", exact: true }).click();
  await page.getByRole("searchbox", { name: "Find tags", exact: true }).fill("DemoRange");
  const tag = page.getByRole("textbox", { name: "DemoRange", exact: true });
  await expect(tag).toHaveValue("3");
  await tag.fill("12");
  await tag.press("Enter");
  await expect(range).toHaveCSS("fill", "rgb(182, 53, 74)");

  await page.goBack();
  await expect(screen.locator("option:checked")).toHaveText("Graphics");
  await page.goForward();
  await expect(screen.locator("option:checked")).toHaveText("Dynamics");
  await expect(range).toHaveCSS("fill", "rgb(182, 53, 74)");
  await page.reload();
  await expect(screen.locator("option:checked")).toHaveText("Dynamics");
  await expect(range).toHaveCSS("fill", "rgb(41, 132, 94)");
});

test("the Dynamics link opens the example and both scenarios work offline", async ({ page, context }) => {
  await page.goto("app/#example=demo&screen=Dynamics");
  await expect(screenPicker(page).locator("option:checked")).toHaveText("Dynamics");
  const scene = mainScene(page);
  const indicator = scene.locator('[data-render-item="4"] rect');
  await expect(indicator).toBeVisible();
  await context.setOffline(true);
  const scenario = page.getByRole("combobox", { name: "Scenario", exact: true });
  for (const [label, status, color] of [
    ["All OK", "Ready", "rgb(41, 132, 94)"],
    ["Faulted", "Needs attention", "rgb(182, 53, 74)"],
    ["All OK", "Ready", "rgb(41, 132, 94)"],
  ]) {
    await scenario.selectOption({ label });
    await expect(scene.getByText(status, { exact: true }).first()).toBeVisible();
    await expect(indicator).toHaveCSS("fill", color);
  }
  await indicator.click();
  await expect(page.getByText("Bindings", { exact: true })).toBeVisible();
});

test("a keyboard-opened parent folder resolves its nested bundle and faceplate image", async ({ page }, testInfo) => {
  // Keep the fixture in a short directory so the test stays within Windows picker path limits.
  await mkdir(testInfo.project.outputDir, { recursive: true });
  const parent = await mkdtemp(join(testInfo.project.outputDir, "bundle-"));
  const nested = join(parent, "exports", "station");
  await mkdir(nested, { recursive: true });
  await cp(renderDemoFolder, join(nested, "render-demo.deifinu"), { recursive: true });

  await page.goto("app/");
  await chooseBundle(page, "Open bundle", parent);
  await expect(openedBundle(page, demoName)).toBeVisible();
  const scene = mainScene(page);
  await expect(scene.getByText("Mixer status", { exact: true })).toBeVisible();
  await expect(scene.locator("img")).toHaveCount(1);
  await expect.poll(() => scene.locator("img").evaluate((image) => image.naturalWidth)).toBe(96);
});

test("opens deflated .deifinu and ZIP archives through the drop zone or keyboard picker", async ({ page }, testInfo) => {
  const buffer = await deflatedBundle(renderDemoFolder);
  for (const extension of ["deifinu", "zip"]) {
    await test.step(`Open the .${extension} archive`, async () => {
      await page.goto("app/");
      const file = { name: `render-demo.${extension}`, mimeType: "application/zip", buffer };
      const dropped = extension === "deifinu" && await dropArchive(page, file);
      if (!dropped) await chooseBundle(page, "Open ZIP bundle", file);
      testInfo.annotations.push({
        type: "Archive intake",
        description: `.${extension} via ${dropped ? "drag and drop" : "keyboard picker"}`,
      });
      await expect(openedBundle(page, demoName)).toBeVisible();
      await expect(mainScene(page).getByText("Mixer cell", { exact: true })).toBeVisible();
    });
  }
});
