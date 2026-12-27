import { createHash } from "node:crypto";
import { cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { bundleFolderInput } from "./workspace.mjs";

const demoFolder = fileURLToPath(new URL("../../examples/render-demo.deifinu/", import.meta.url));

async function graphicsFixture(folder, primaryWidth = 48) {
  await cp(demoFolder, folder, { recursive: true });
  const manifestPath = join(folder, "bundle.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.name = `Graphics fixture ${primaryWidth}`;
  await writeFile(manifestPath, JSON.stringify(manifest));
  const indexPath = join(folder, "graphics", "index.json");
  const index = JSON.parse(await readFile(indexPath, "utf8"));
  for (const [id, name, filename, width] of [
    [300, "Flash symbol", "flash-symbol.svg", 56],
    [301, "Stable badge", "stable-badge.svg", primaryWidth],
    [302, "Unreadable badge", "unreadable-badge.svg", 40],
  ]) {
    const file = `graphics/${filename}`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="24"><rect width="100%" height="100%" fill="navy"/></svg>`;
    const contents = name === "Unreadable badge" ? "Invalid image data" : svg;
    await writeFile(join(folder, file), contents);
    index.graphics.push({ id, name, file, format: "svg", width, height: 24,
      bytes: Buffer.byteLength(contents), sha256: createHash("sha256").update(contents).digest("hex") });
  }
  await writeFile(indexPath, JSON.stringify(index));

  function item(id, type, x, properties) {
    const box = { x, y: 30, width: 134, height: 52 };
    return { id, name: id, kind: "item", objectType: type, visible: true, faceplateType: null,
      geometry: { kind: "box", ...box, points: null }, children: [],
      properties: { ObjectType: type, Left: box.x, Top: box.y, Width: box.width, Height: box.height,
        GraphicStretchMode: "Uniform", ...properties } };
  }
  const projection = join(folder, "screens", "Dynamics.json");
  const screen = JSON.parse(await readFile(projection, "utf8"));
  screen.root.children[0].children = [
    item("flashing-image", "HmiGraphicView", 20, {
      Graphic: "GraphicCollection.Flash symbol",
      Dynamics: { Visible: { ObjectType: "HmiFlashingDynamic", Value: true, AlternateValue: false,
        FlashingCondition: "Always", FlashingRate: "Fast" } },
    }),
    item("static-button", "HmiButton", 184, {
      Graphic: "GraphicCollection.Stable badge", AlternateGraphic: "GraphicCollection.Pump badge",
    }),
    item("bound-button", "HmiButton", 348, {
      Graphic: "GraphicCollection.Stable badge", AlternateGraphic: "GraphicCollection.Pump badge",
      Dynamics: { AlternateGraphic: { ObjectType: "HmiResourceListDynamic", Property: ".AlternateGraphic",
        Tag: "DemoBit", ResourceList: "@Default.Mixer symbols" } },
    }),
    item("fallback-button", "HmiButton", 512, {
      Graphic: "GraphicCollection.Stable badge", AlternateGraphic: "GraphicCollection.Unreadable badge",
    }),
  ];
  await writeFile(projection, JSON.stringify(screen));
}

async function trackGraphics(page, holdFirstDecode = false) {
  await page.addInitScript(({ holdFirstDecode }) => {
    const browser = globalThis;
    const filesByBuffer = new WeakMap();
    const filesByBlob = new WeakMap();
    const filesByUrl = new Map();
    const read = browser.File.prototype.arrayBuffer;
    const createUrl = browser.URL.createObjectURL;
    const revokeUrl = browser.URL.revokeObjectURL;
    const decode = browser.Image.prototype.decode;
    const state = { reads: {}, revoked: [], heldUrl: undefined, release: undefined, finished: false };
    browser.graphicsProbe = state;
    browser.File.prototype.arrayBuffer = async function () {
      const path = this.webkitRelativePath;
      state.reads[path] = (state.reads[path] ?? 0) + 1;
      if (path.endsWith("/flash-symbol.svg")) {
        await new Promise((resolve) => browser.setTimeout(resolve, 325));
      }
      const bytes = await read.call(this);
      filesByBuffer.set(bytes, path);
      return bytes;
    };
    browser.Blob = class extends browser.Blob {
      constructor(parts, options) {
        super(parts, options);
        const path = filesByBuffer.get(parts?.[0]?.buffer);
        if (path) filesByBlob.set(this, path);
      }
    };
    browser.URL.createObjectURL = (blob) => {
      const url = createUrl.call(browser.URL, blob);
      filesByUrl.set(url, filesByBlob.get(blob));
      return url;
    };
    browser.URL.revokeObjectURL = (url) => {
      state.revoked.push(url);
      filesByUrl.delete(url);
      revokeUrl.call(browser.URL, url);
    };
    browser.Image.prototype.decode = async function () {
      await decode.call(this);
      if (holdFirstDecode && filesByUrl.get(this.src) === "First/graphics/stable-badge.svg") {
        state.heldUrl = this.src;
        await new Promise((resolve) => { state.release = resolve; });
        state.finished = true;
      }
    };
  }, { holdFirstDecode });
}

async function openDynamics(page, folder, primaryWidth = 48) {
  await bundleFolderInput(page).setInputFiles(folder);
  await expect(page.getByRole("status").filter({ hasText: `Graphics fixture ${primaryWidth}` })).toBeVisible();
  await page.getByRole("combobox", { name: "Screen", exact: true }).selectOption({ label: "Dynamics" });
  const scene = page.locator("[data-render-screen]").first();
  await expect(scene).toBeVisible();
  return scene;
}

async function press(page, button) {
  await button.hover();
  await page.mouse.down();
}

test("keeps bitmap URLs across live visibility flashes and renders button alternates while pressed", async ({ page }, testInfo) => {
  const folder = testInfo.outputPath("First");
  await graphicsFixture(folder);
  const time = Date.UTC(2026, 0, 1);
  await page.clock.install({ time });
  await page.clock.pauseAt(time + 1_000);
  await trackGraphics(page);
  await page.goto("/");
  await page.context().setOffline(true);
  const scene = await openDynamics(page, folder);
  await page.getByRole("combobox", { name: "Preview", exact: true }).selectOption({ label: "At rest" });

  const flashing = scene.locator('[data-render-item="flashing-image"] img');
  const readCount = () => page.evaluate(() => globalThis.graphicsProbe.reads["First/graphics/flash-symbol.svg"]);
  await expect.poll(readCount).toBe(1);
  // The fixture delays the read by 325 ms. Give it a complete flash cycle before capturing the URL.
  await page.clock.runFor(1_000);
  await expect(flashing).toBeVisible();
  const flashUrl = await flashing.getAttribute("src");
  await page.clock.runFor(500);
  await expect(flashing).toBeHidden();
  await page.clock.runFor(500);
  await expect(flashing).toBeVisible();
  await expect(flashing).toHaveAttribute("src", flashUrl);
  expect(await readCount()).toBe(1);
  expect(await page.evaluate((url) => globalThis.graphicsProbe.revoked.includes(url), flashUrl)).toBe(false);
  await page.clock.resume();

  const choose = page.getByRole("combobox", { name: "Scenario", exact: true });
  await choose.selectOption({ label: "All OK" });
  const staticButton = scene.locator('[data-render-item="static-button"]');
  const boundButton = scene.locator('[data-render-item="bound-button"]');
  const fallbackButton = scene.locator('[data-render-item="fallback-button"]');
  const stable = staticButton.locator("img:visible");
  await expect(stable).toHaveAttribute("alt", "GraphicCollection.Stable badge");
  const stableUrl = await stable.getAttribute("src");
  await press(page, staticButton);
  await expect(stable).toHaveAttribute("alt", "GraphicCollection.Pump badge");
  await page.mouse.up();
  await expect(stable).toHaveAttribute("src", stableUrl);

  await press(page, boundButton);
  await expect(boundButton.locator("img:visible")).toHaveAttribute("alt", "GraphicCollection.Pump badge");
  await choose.selectOption({ label: "Faulted" });
  await expect(boundButton.locator("img:visible")).toHaveAttribute("alt", "GraphicCollection.Valve indicator");
  await page.mouse.up();
  await expect(boundButton.locator("img:visible")).toHaveAttribute("src", stableUrl);

  await press(page, fallbackButton);
  await expect(fallbackButton.locator("img:visible")).toHaveAttribute("src", stableUrl);
  await page.mouse.up();
  await page.locator("summary").filter({ hasText: /^Problems/ }).click();
  await expect(page.getByRole("button", { name: /AlternateGraphic.*Graphic could not be loaded.*Unreadable badge/ })).toBeVisible();
});

test("rejects an old decode when a new bundle replaces the same image path", async ({ page }, testInfo) => {
  const first = testInfo.outputPath("First");
  const second = testInfo.outputPath("Second");
  await Promise.all([graphicsFixture(first), graphicsFixture(second, 76)]);
  await trackGraphics(page, true);
  await page.goto("/");
  await page.context().setOffline(true);
  await openDynamics(page, first);
  await expect.poll(() => page.evaluate(() => globalThis.graphicsProbe.heldUrl)).toMatch(/^blob:/);
  const oldUrl = await page.evaluate(() => globalThis.graphicsProbe.heldUrl);

  const scene = await openDynamics(page, second, 76);
  const current = scene.locator('[data-render-item="static-button"] img:visible');
  await expect(current).toHaveAttribute("alt", "GraphicCollection.Stable badge");
  await expect.poll(() => current.evaluate((image) => image.naturalWidth)).toBe(76);
  const currentUrl = await current.getAttribute("src");
  expect(currentUrl).not.toBe(oldUrl);
  expect(await page.evaluate((url) => globalThis.graphicsProbe.revoked.includes(url), oldUrl)).toBe(true);

  await page.evaluate(() => globalThis.graphicsProbe.release());
  await expect.poll(() => page.evaluate(() => globalThis.graphicsProbe.finished)).toBe(true);
  await expect(current).toHaveAttribute("src", currentUrl);
  await page.getByRole("combobox", { name: "Screen", exact: true }).selectOption({ label: "Overview" });
  await expect.poll(() => page.evaluate((url) => globalThis.graphicsProbe.revoked.includes(url), currentUrl)).toBe(true);
});
