import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { expectSceneScreenshot } from "./scene-screenshot.mjs";

const demoFolder = fileURLToPath(new URL("../../examples/render-demo.deifinu/", import.meta.url));
const green = "rgb(41, 132, 94)";
const red = "rgb(182, 53, 74)";
const amber = "rgb(234, 180, 67)";

async function openDemoScreen(page, screen, folder = demoFolder) {
  await page.goto("/");
  await page.context().setOffline(true);
  await page.locator("input[webkitdirectory]").setInputFiles(folder);
  await page.getByRole("combobox", { name: "Screen", exact: true }).selectOption({ label: screen });
  const scene = page.locator("[data-render-screen]").first();
  await expect(scene).toBeVisible();
  return scene;
}

for (const scenario of [
  { name: "All OK", color: green, flashRow: green, text: "Ready", translated: "Gotowy",
    image: /Pump badge/, snapshot: "dynamics-all-ok.png" },
  { name: "Faulted", color: red, flashRow: amber, text: "Needs attention", translated: "Wymaga uwagi",
    image: /Valve indicator/, snapshot: "dynamics-faulted.png" },
]) {
  test(`renders the ${scenario.name} scenario with flashing held at its first phase`, async ({ page }) => {
    const time = Date.UTC(2026, 0, 1, 0, 0, 0);
    await page.clock.install({ time });
    await page.clock.pauseAt(time + 1_000);
    const scene = await openDemoScreen(page, "Dynamics");
    await page.getByRole("combobox", { name: "Scenario", exact: true }).selectOption({ label: scenario.name });
    await page.getByRole("button", { name: /^100\s*%$/ }).click();

    await expect(scene).toHaveCSS("width", "720px");
    await expect(scene).toHaveCSS("height", "400px");
    await expect(scene.locator('[data-render-item="4"] rect')).toHaveCSS("fill", scenario.color);
    await expect(scene.locator('[data-render-item="10"] rect')).toHaveCSS("fill", amber);
    await expect(scene.locator('[data-render-item="12"] rect')).toHaveCSS("fill", scenario.flashRow);
    await expect(scene.getByText(scenario.text, { exact: true })).toHaveCount(2);
    const graphic = scene.getByRole("img", { name: scenario.image });
    await expect(graphic).toBeVisible();
    await expect.poll(() => graphic.evaluate((image) => image.naturalWidth)).toBeGreaterThan(0);
    await expectSceneScreenshot(scene, scenario.snapshot);

    await page.getByLabel("Language", { exact: true }).selectOption("pl-PL");
    await expect(scene.getByText(scenario.translated, { exact: true })).toHaveCount(2);
  });
}

async function stressFixture(folder) {
  await cp(demoFolder, folder, { recursive: true });
  const manifestPath = join(folder, "bundle.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const extraTags = Array.from({ length: 498 }, (_, index) => `BatchTag${index + 1}`);
  const tagPath = manifest.contents.resources.find((path) => path.endsWith("/Demo.tagtable.hmi.yml"));
  if (!tagPath) throw new Error("Synthetic demo tag table is missing.");

  const extraTagYaml = extraTags.map((tag) => [
    `      ${tag}:`,
    "        ObjectType: HmiSimpleTag",
    "        DataType: Int",
  ].join("\n")).join("\n");
  const tagTablePath = join(folder, tagPath);
  const tagTable = await readFile(tagTablePath, "utf8");
  await writeFile(tagTablePath, `${tagTable.trimEnd()}\n${extraTagYaml}\n`);

  const scenarioPath = "scenarios/stress-batch.json";
  await mkdir(join(folder, "scenarios"), { recursive: true });
  await writeFile(join(folder, scenarioPath), JSON.stringify({
    schemaVersion: manifest.schemaVersion,
    name: "Stress batch",
    values: { DemoRange: 3, DemoSetpoint: 3, ...Object.fromEntries(extraTags.map((tag) => [tag, 1])) },
  }));
}

async function timingMark(target, shape, event, expectedFill) {
  await target.evaluate((element, args) => {
    element.addEventListener(args.event, () => {
      const { ownerDocument } = element;
      const shape = ownerDocument.querySelector(args.shape);
      if (!shape) throw new Error("Stress signal is missing.");
      const browser = ownerDocument.defaultView;
      const started = browser.performance.now();
      const observer = new browser.MutationObserver(() => {
        if (browser.getComputedStyle(shape).fill !== args.expectedFill) return;
        observer.disconnect();
        browser.requestAnimationFrame(() => browser.requestAnimationFrame(() => {
          shape.setAttribute("data-test-update-ms", String(browser.performance.now() - started));
        }));
      });
      observer.observe(shape, { attributeFilter: ["fill"] });
    }, { once: true, capture: true });
  }, { shape, event, expectedFill });
}

async function measuredUpdate(shape, budget) {
  await expect(shape).toHaveAttribute("data-test-update-ms", /^\d/);
  expect(Number(await shape.getAttribute("data-test-update-ms"))).toBeLessThan(budget);
  await shape.evaluate((element) => element.removeAttribute("data-test-update-ms"));
}

test("updates one signal and applies a 500-tag scenario within the CI budgets", async ({ page }, testInfo) => {
  const folder = testInfo.outputPath("stress-demo");
  await stressFixture(folder);
  const scene = await openDemoScreen(page, "Stress", folder);
  await expect(scene.locator("[data-render-embed]")).toHaveCount(216);
  const firstShape = '[data-render-item="3"] [data-render-embed] rect';
  const lastShape = '[data-render-item="218"] [data-render-embed] rect';
  const first = scene.locator(firstShape).first();
  const last = scene.locator(lastShape).first();
  await expect(first).toHaveCSS("fill", green);
  await expect(last).toHaveCSS("fill", red);

  await page.getByRole("button", { name: "Tags", exact: true }).click();
  const search = page.getByRole("searchbox", { name: "Find tags" });
  await search.fill("DemoRange");
  const value = page.getByRole("textbox", { name: "DemoRange", exact: true });
  await value.fill("12");
  await timingMark(value, firstShape, "keydown", red);
  await value.press("Enter");
  await expect(first).toHaveCSS("fill", red);
  await measuredUpdate(first, 250);
  await expect(last).toHaveCSS("fill", red);

  const picker = page.getByRole("combobox", { name: "Scenario", exact: true });
  await timingMark(picker, lastShape, "change", green);
  await picker.selectOption({ label: "Stress batch" });
  await expect(first).toHaveCSS("fill", green);
  await expect(last).toHaveCSS("fill", green);
  await measuredUpdate(last, 500);
  await search.fill("BatchTag498");
  await expect(page.getByRole("textbox", { name: "BatchTag498", exact: true })).toHaveValue("1");
});
