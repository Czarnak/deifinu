/* global document */
import { appendFile, cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { bundleFolderInput } from "./workspace.mjs";

const demoFolder = fileURLToPath(new URL("../../examples/script-demo.deifinu/", import.meta.url));
const button = (page, name) => page.getByRole("button", { name, exact: true });
const handler = (name) => ({ ObjectType: "HmiScriptEventHandler", Script: "VirtualEventModule." + name });

async function openDemo(page, testInfo, hidden = false) {
  const folder = testInfo.outputPath("boundary-input");
  await cp(demoFolder, folder, { recursive: true });
  const path = join(folder, "screens", "Main.json");
  const screen = JSON.parse(await readFile(path, "utf8"));
  const item = (id) => screen.root.children.find((node) => node.id === id);
  function place(node, x, y) {
    Object.assign(node.geometry, { x, y });
    Object.assign(node.properties, { Left: x, Top: y });
  }
  // Keep the 450 px native frame. The first 100 px of Hold are inside it.
  place(item("hold"), 350, 42);
  Object.assign(item("hold").properties.EventHandlers, {
    Tapped: handler("CountTap"), ContextTapped: handler("MarkContext"),
  });
  place(item("loop"), 460, 102);
  item("loop").properties.Text = "Outside";
  item("loop").properties.EventHandlers = item("hold").properties.EventHandlers;
  place(item("setpoint"), 460, 164);
  item("setpoint").properties.EventHandlers.KeyDown = handler("MoveOut");
  item("trace").properties.EventHandlers.Down = handler("MoveIn");
  item("focus-input").properties.EventHandlers.Down = handler("RequestFocus");
  const corner = structuredClone(item("hold"));
  Object.assign(corner, { id: "corner", name: "Corner" });
  place(corner, -21, -21);
  Object.assign(corner.geometry, { width: 20, height: 20 });
  Object.assign(corner.properties, { Width: 20, Height: 20, RotationAngle: 45 });
  screen.root.children.push(corner, {
    id: "toggle", name: "Toggle", kind: "item", objectType: "HmiToggleSwitch", visible: true,
    faceplateType: null, children: [],
    geometry: { kind: "box", x: 175, y: 380, width: 120, height: 40, points: null },
    properties: { Left: 175, Top: 380, Width: 120, Height: 40 },
  }, {
    id: "meter", name: "Meter", kind: "item", objectType: "HmiSlider", visible: true,
    faceplateType: null, children: [],
    geometry: { kind: "box", x: 350, y: 380, width: 200, height: 40, points: null },
    properties: { Left: 350, Top: 380, Width: 200, Height: 40, ProcessValue: 0,
      StraightScale: { Orientation: "Horizontal", BeginValue: 0, EndValue: 50 } },
  });
  await writeFile(path, JSON.stringify(screen));
  await appendFile(join(folder, "source", "Simulator", "Screens", "Main.screen.VirtualEventModule.hmi.js"), `
export function CountTap() { Tags("PopupWrites").Write(Tags("PopupWrites").Read() + 1); }
export function MarkContext() { Tags("PopupWrites").Write(99); }
export function MoveIn() { Screen.Items("Setpoint").Left = 24; }
export function MoveOut(item, keyCode) { if (keyCode === 113) item.Left = 460; }
export function RequestFocus() { FocusInput_OnDown(); HMIRuntime.Trace("Focus requested"); }
`);
  await page.goto("/");
  await bundleFolderInput(page).setInputFiles(folder);
  await expect(page.getByRole("status").filter({ hasText: "Script runner demo" })).toBeVisible();
  if (hidden) await page.locator(".screen-inspector__render-frame").evaluate((pane) => { pane.hidden = true; });
  await button(page, "Run").click();
  const prompt = page.getByRole("dialog", { name: "Allow scripts for this bundle?" });
  await button(prompt, "Allow scripts").click();
  const frame = page.locator(".screen-inspector__render-frame");
  const node = (id) => frame.locator(`[data-render-item="${id}"]`);
  await expect(node("readout")).toHaveText("Ready for input");
  const log = page.locator("summary").filter({ hasText: /^Write log/ });
  await log.click();
  const reveal = page.getByRole("checkbox", { name: "Show outside screen", exact: true });
  await expect(reveal).not.toBeChecked();
  return { frame, node, reveal, log };
}

async function holdPoints(hold) {
  const { x, y, width, height } = await hold.boundingBox();
  return { inside: x + width / 4, outside: x + width * 3 / 4, y: y + height / 2 };
}

test("only the interior operates a straddling button, including cross-edge releases and pans @smoke", async ({ page }, testInfo) => {
  const { frame, node, reveal, log } = await openDemo(page, testInfo);
  const hold = node("hold");
  const rows = page.getByRole("row");
  async function expectWrites(presses, taps) {
    await expect(rows.filter({ hasText: /Pressed.*false.*true.*Script.*Hold_OnDown/ })).toHaveCount(presses);
    await expect(rows.filter({ hasText: /Pressed.*true.*false.*Script.*Hold_OnUp/ })).toHaveCount(presses);
    const tapped = rows.filter({ hasText: /PopupWrites.*Script.*CountTap/ });
    await expect(tapped).toHaveCount(taps);
    await expect(tapped.first().locator("td").nth(2)).toHaveText(String(taps));
    await expect(log).toHaveText(`Write log (${2 * presses + taps})`);
  }

  await button(page, "100%").click();
  await frame.scrollIntoViewIfNeeded();
  await frame.evaluate((pane) => pane.scrollTo(pane.scrollWidth, 0));
  const normal = await holdPoints(hold);
  expect(await hold.evaluate((element, { outside, y }) =>
    element.contains(document.elementFromPoint(outside, y)), normal)).toBe(false);
  await page.mouse.click(normal.inside, normal.y);
  await expectWrites(1, 1);
  await hold.focus();
  await page.keyboard.press("Enter");
  await expectWrites(2, 2);

  await reveal.check();
  await button(page, "100%").click();
  await frame.scrollIntoViewIfNeeded();
  await frame.evaluate((pane) => {
    const view = pane.getBoundingClientRect();
    const item = pane.querySelector('[data-render-item="hold"]').getBoundingClientRect();
    pane.scrollBy(item.x - view.x - 100, item.y - view.y - 100);
  });
  await expect(hold).toBeInViewport({ ratio: 0.99 });
  expect((await hold.boundingBox()).width).toBe(183);
  await hold.focus();
  await expect(hold).toBeFocused();
  for (const mouseButton of ["middle", "left"]) {
    const before = await holdPoints(hold);
    await page.mouse.move(before.inside, before.y);
    if (mouseButton === "left") await page.keyboard.down("Space");
    await page.mouse.down({ button: mouseButton });
    await page.mouse.move(before.inside + 32, before.y, { steps: 4 });
    await page.mouse.up({ button: mouseButton });
    if (mouseButton === "left") await page.keyboard.up("Space");
    await expect.poll(async () => (await holdPoints(hold)).inside - before.inside).toBeCloseTo(32, 0);
  }
  await expectWrites(2, 2);
  await hold.focus();
  await page.keyboard.press("Space");
  await expectWrites(3, 3);
  let presses = 3;
  let taps = 3;
  for (const fit of [false, true]) {
    if (fit) {
      await button(page, "Center workspace").click();
      await expect.poll(async () => (await hold.boundingBox()).width).toBeLessThan(183);
    }
    const { inside, outside, y } = await holdPoints(hold);
    await page.mouse.click(outside, y);
    await page.mouse.click(outside, y, { button: "right" });
    await page.mouse.move(outside, y);
    await page.mouse.down();
    await page.mouse.move(inside, y, { steps: 4 });
    await page.mouse.up();
    await page.mouse.down();
    await expect(rows.filter({ hasText: /Pressed.*false.*true.*Script.*Hold_OnDown/ })).toHaveCount(++presses);
    await page.mouse.move(outside, y, { steps: 4 });
    await page.mouse.up();
    // A real tap after the crossed gestures fences their queued script events.
    await page.mouse.click(inside, y);
    await expectWrites(++presses, ++taps);
  }
});

test("Space with a focused native switch pans without toggling, and a plain Space still toggles", async ({ page }, testInfo) => {
  const { frame, node, reveal } = await openDemo(page, testInfo);
  await reveal.check();
  await button(page, "100%").click();
  const target = node("toggle").getByRole("switch");
  await target.scrollIntoViewIfNeeded();
  await target.focus();
  await expect(target).toBeFocused();
  const { x, y, height, width } = await target.boundingBox();
  await page.mouse.move(x + width / 2, y + height / 2);
  const before = await frame.evaluate((pane) => pane.scrollLeft);
  await page.keyboard.down("Space");
  await page.mouse.down();
  await page.mouse.move(x + width / 2 + 40, y + height / 2, { steps: 4 });
  await page.mouse.up();
  await page.keyboard.up("Space");
  await expect(target).toHaveAttribute("aria-checked", "false");
  expect(await frame.evaluate((pane) => pane.scrollLeft)).toBe(before - 40);
  await target.focus();
  await page.keyboard.press("Space");
  await expect(target).toHaveAttribute("aria-checked", "true");
});

test("operator focus recovers when a mounted simulation panel becomes visible", async ({ page }, testInfo) => {
  const { frame, node } = await openDemo(page, testInfo, true);
  await expect(frame).toBeHidden();
  await frame.evaluate((pane) => { pane.hidden = false; });
  await expect(frame).toBeVisible();
  await expect(node("hold")).toHaveAttribute("tabindex", "0");
  await node("hold").focus();
  await expect(node("hold")).toBeFocused();
  await expect(node("loop")).not.toHaveAttribute("tabindex", "0");
});

test("a rotated button outside a corner is unavailable even though its bounding box overlaps", async ({ page }, testInfo) => {
  const { node, reveal } = await openDemo(page, testInfo);
  await reveal.check();
  await button(page, "Center workspace").click();
  const corner = node("corner");
  expect(await corner.evaluate((element) => {
    const root = element.closest("[data-render-screen]").getBoundingClientRect();
    const box = element.getBoundingClientRect();
    return box.right > root.left && box.bottom > root.top;
  })).toBe(true);
  await expect(corner).not.toHaveAttribute("tabindex", "0");
  await corner.evaluate((element) => element.focus());
  await expect(corner).not.toBeFocused();
});

test("a locally moved slider thumb loses operator focus once entirely outside", async ({ page }, testInfo) => {
  const { node, reveal } = await openDemo(page, testInfo);
  await reveal.check();
  await button(page, "Center workspace").click();
  const thumb = node("meter").getByRole("slider", { includeHidden: true });
  await thumb.focus();
  await expect(thumb).toBeFocused();
  await page.keyboard.press("End");
  await expect(thumb).toHaveAttribute("aria-valuenow", "50");
  await expect(thumb).not.toBeFocused();
  await thumb.evaluate((element) => element.focus());
  await expect(thumb).not.toBeFocused();
});

test.describe("touch input", () => {
  test.use({ hasTouch: true });

  test("an exterior tap only inspects while an interior tap operates the same button", async ({ page }, testInfo) => {
    const { frame, node, reveal, log } = await openDemo(page, testInfo);
    await reveal.check();
    await button(page, "Center workspace").click();
    await frame.scrollIntoViewIfNeeded();
    const hold = node("hold");
    const { outside, inside, y } = await holdPoints(hold);
    await page.touchscreen.tap(outside, y);
    await expect(hold).toHaveAttribute("data-render-selected", "true");
    await expect(log).toHaveText("Write log (0)");
    await page.touchscreen.tap(inside, y);
    await expect(log).toHaveText("Write log (3)");
    await expect(page.getByRole("row").filter({ hasText: /PopupWrites.*Script.*CountTap/ })).toHaveCount(1);
  });
});

test("exterior objects remain inspectable but skip operator focus and discard a moved field's draft @smoke", async ({ page }, testInfo) => {
  const { node, reveal, log } = await openDemo(page, testInfo);
  const field = node("setpoint");
  const exterior = node("loop");
  const focusInside = (locator) => locator.evaluate((element) => element.contains(document.activeElement));
  for (const outside of [false, true]) {
    if (outside) {
      await reveal.check();
      await button(page, "Center workspace").click();
      for (const target of [exterior, field]) {
        const { x, y, width, height } = await target.boundingBox();
        await page.mouse.click(x + width / 2, y + height / 2);
        await expect(target).toHaveAttribute("data-render-selected", "true");
        expect(await focusInside(target)).toBe(false);
      }
    }
    await node("hold").focus();
    await page.keyboard.press("Tab");
    await expect(node("gap")).toBeFocused();
    await node("trace").focus();
    await page.keyboard.press("Tab");
    await expect(node("open-popup")).toBeFocused();
    for (const target of [field, exterior]) {
      await target.evaluate((element) => (element.querySelector("input") ?? element).focus());
      expect(await focusInside(target)).toBe(false);
    }
    await node("focus-input").click();
    await expect(page.locator("summary").filter({ hasText: /^Trace \(/ })).toHaveText(outside ? "Trace (2)" : "Trace (1)");
    expect(await focusInside(field)).toBe(false);
    await expect(log).toHaveText("Write log (0)");
  }

  await node("trace").click();
  await expect(field).toHaveCSS("left", "24px");
  await node("focus-input").click();
  const input = field.locator("input");
  await expect(input).toBeFocused();
  await input.fill("27");
  await input.press("Enter");
  await expect(node("readout")).toHaveText("27 accepted");
  await expect(page.getByRole("row").filter({ hasText: /LastSetpoint.*0.*27.*Script.*RecordSetpoint/ })).toHaveCount(1);
  await input.fill("83");
  await input.press("F2");
  await expect(field).toHaveCSS("left", "460px");
  expect(await focusInside(field)).toBe(false);
  await node("trace").click();
  await expect(field).toHaveCSS("left", "24px");
  await expect(input).toHaveValue("27");
  await expect(node("readout")).toHaveText("27 accepted");
  await expect(log).toHaveText("Write log (2)");
});
