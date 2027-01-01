import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { archiveFixture, makeFixture, projectName, readArchive, source } from "./script-editing-fixture.mjs";

// The shared synthetic fixture resolves Vite modules from the repository root.
async function withFixtureRoot(action) {
  const cwd = process.cwd();
  try {
    process.chdir(fileURLToPath(new URL("../../", import.meta.url)));
    return await action();
  } finally {
    process.chdir(cwd);
  }
}

async function openWorkspace(page) {
  const files = await withFixtureRoot(makeFixture);
  const buffer = await withFixtureRoot(() => archiveFixture(files));
  await page.goto("/");
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("button", { name: "Open project ZIP", exact: true }).click(),
  ]);
  await chooser.setFiles({ name: "Workspace.deifinu.zip", mimeType: "application/zip", buffer });
  await expect(page.getByRole("region", { name: projectName, exact: true })).toBeVisible();
  await page.getByRole("tab", { name: "Screens & Objects" }).click();
  const canvas = page.getByRole("region", { name: "Editable screen canvas" });
  await canvas.scrollIntoViewIfNeeded();
  await expect(canvas.locator("[data-render-screen]")).toBeVisible();
  return { canvas, files };
}

async function downloadFiles(page) {
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Download ZIP", exact: true }).click(),
  ]);
  const bytes = await readFile(await download.path());
  return withFixtureRoot(() => readArchive(bytes));
}

// Measure the rendered rectangles rather than duplicating the viewport transform.
function geometry(canvas) {
  return canvas.evaluate((frame) => {
    const rect = frame.getBoundingClientRect();
    const screen = frame.querySelector("[data-render-screen]").getBoundingClientRect();
    const stage = frame.querySelector(".project-canvas__stage").getBoundingClientRect();
    const cx = rect.x + frame.clientLeft + frame.clientWidth / 2;
    const cy = rect.y + frame.clientTop + frame.clientHeight / 2;
    const centered = (box) => Math.max(Math.abs(box.x + box.width / 2 - cx), Math.abs(box.y + box.height / 2 - cy));
    return {
      x: screen.x, y: screen.y, width: screen.width, height: screen.height, scale: screen.width / 640,
      cx, cy, screenOffset: centered(screen), stageOffset: centered(stage),
      stageWidth: stage.width, stageHeight: stage.height, widthLimit: frame.clientWidth, heightLimit: frame.clientHeight,
    };
  });
}

test("the two fit commands center different extents and wheel zoom holds an empty workspace point", async ({ page }) => {
  const { canvas } = await openWorkspace(page);
  const button = (name) => page.getByRole("button", { name, exact: true });
  await expect.poll(async () => (await geometry(canvas)).screenOffset).toBeLessThanOrEqual(1);
  const initial = await geometry(canvas);
  expect(initial.width).toBeLessThanOrEqual(initial.widthLimit);
  expect(initial.height).toBeLessThanOrEqual(initial.heightLimit);
  expect(initial.stageWidth).toBeCloseTo(3 * initial.width, 0);
  expect(initial.stageHeight).toBeCloseTo(3 * initial.height, 0);

  await button("Center workspace").click();
  await expect.poll(async () => (await geometry(canvas)).scale).toBeLessThan(initial.scale);
  const all = await geometry(canvas);
  expect(all.stageOffset).toBeLessThanOrEqual(1);
  expect(all.stageWidth).toBeLessThanOrEqual(all.widthLimit + 1);
  expect(all.stageHeight).toBeLessThanOrEqual(all.heightLimit + 1);

  await button("Center screen").click();
  await expect.poll(async () => (await geometry(canvas)).width).toBeCloseTo(initial.width, 0);
  const before = await geometry(canvas);
  expect(before.screenOffset).toBeLessThanOrEqual(1);
  const x = Math.round(before.x - 12);
  const y = Math.round(before.y - 12);
  expect(x).toBeGreaterThan(before.cx - before.widthLimit / 2);
  expect(y).toBeGreaterThan(before.cy - before.heightLimit / 2);
  await page.mouse.move(x, y);
  await page.mouse.wheel(0, -180);
  await expect.poll(async () => (await geometry(canvas)).scale).toBeGreaterThan(before.scale);
  const after = await geometry(canvas);
  const ratio = after.scale / before.scale;
  expect(Math.abs(after.x + (x - before.x) * ratio - x)).toBeLessThanOrEqual(1);
  expect(Math.abs(after.y + (y - before.y) * ratio - y)).toBeLessThanOrEqual(1);
});

test("Space and middle-button panning move the view without changing the saved screen", async ({ page }) => {
  const { canvas, files } = await openWorkspace(page);
  const button = (name) => page.getByRole("button", { name, exact: true });
  await button("100%").click();
  await expect.poll(async () => (await geometry(canvas)).width).toBe(640);
  // Pointer activation of a zoom button must leave Space available for panning.
  await expect(canvas).toBeFocused();
  for (const [mouseButton, dx, dy] of [["left", -42, 34], ["middle", 63, -49]]) {
    const before = await geometry(canvas);
    const x = Math.round(before.cx);
    const y = Math.round(before.cy);
    await page.mouse.move(x, y);
    if (mouseButton === "left") await page.keyboard.down("Space");
    await page.mouse.down({ button: mouseButton });
    await page.mouse.move(x + dx, y + dy, { steps: 4 });
    await page.mouse.up({ button: mouseButton });
    if (mouseButton === "left") await page.keyboard.up("Space");
    const after = await geometry(canvas);
    expect(after.x - before.x).toBeCloseTo(dx, 0);
    expect(after.y - before.y).toBeCloseTo(dy, 0);
  }
  await button("Center screen").click();
  await expect.poll(async () => (await geometry(canvas)).screenOffset).toBeLessThanOrEqual(1);
  const saved = await downloadFiles(page);
  expect(saved.get(source + ".hmi.yml")).toBe(files.get(source + ".hmi.yml"));
});

test("zoom across a scroll threshold keeps the other axis anchored after layout", async ({ page }) => {
  const { canvas } = await openWorkspace(page);
  await canvas.evaluate((frame) => {
    Object.assign(frame.style, { flex: "none", width: "360px", height: "420px", minHeight: "0" });
  });
  await page.getByRole("button", { name: "Center workspace", exact: true }).click();
  const fitted = await geometry(canvas);
  await page.mouse.move(fitted.cx, fitted.cy);
  await page.mouse.wheel(0, -Math.round(500 * Math.log(0.29 / fitted.scale)));
  await expect.poll(async () => (await geometry(canvas)).scale).toBeCloseTo(0.29, 2);
  const one = await geometry(canvas);
  expect(one.stageWidth).toBeGreaterThan(one.widthLimit);
  expect(one.stageHeight).toBeLessThan(one.heightLimit);
  const x = Math.round(one.cx - 50);
  await page.mouse.move(x, Math.round(one.cy));
  await page.mouse.wheel(0, -280);
  await expect.poll(async () => (await geometry(canvas)).stageHeight).toBeGreaterThan(one.heightLimit);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  const both = await geometry(canvas);
  expect(Math.abs(both.x + (x - one.x) * both.scale / one.scale - x)).toBeLessThanOrEqual(1.5);
});
