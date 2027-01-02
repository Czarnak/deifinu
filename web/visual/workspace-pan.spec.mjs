/* global requestAnimationFrame */
import { expect, test } from "@playwright/test";
import { openWorkspace } from "./workspace-fixture.mjs";

const button = (root, name) => root.getByRole("button", { name, exact: true });
const selection = (canvas) => canvas.locator(".project-canvas__selection");
const ghost = (canvas) => canvas.locator(".project-canvas__ghost");
const scroll = (canvas) => canvas.evaluate((el) => ({ x: el.scrollLeft, y: el.scrollTop }));

async function setup(page) {
  const { canvas } = await openWorkspace(page);
  await button(page.getByRole("list", { name: "Objects" }), "Pump").click();
  await button(page, "100%").click();
  await canvas.scrollIntoViewIfNeeded();
  const frame = await canvas.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const x = box.left + el.clientLeft;
    const y = box.top + el.clientTop;
    return {
      left: x + 8, right: x + el.clientWidth - 8, cx: x + el.clientWidth / 2,
      top: y + 8, bottom: y + el.clientHeight - 8, cy: y + el.clientHeight / 2,
    };
  });
  return { canvas, frame };
}

async function moveToCenter(page, item) {
  const box = await item.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
}

// Sample after the mouse has already stopped. Moving the pointer alone cannot satisfy this check.
async function expectDwell(canvas, dx, dy) {
  const start = await scroll(canvas);
  await expect.poll(async () => {
    const next = await scroll(canvas);
    return (!dx || (next.x - start.x) * dx > 20) && (!dy || (next.y - start.y) * dy > 20);
  }, { intervals: [40, 60, 100] }).toBe(true);
}

async function expectStopped(canvas) {
  const start = await scroll(canvas);
  await canvas.evaluate(async () => {
    for (let i = 0; i < 6; i++) await new Promise((resolve) => requestAnimationFrame(resolve));
  });
  expect(await scroll(canvas)).toEqual(start);
}

test("a stationary corner drag pans both axes, reverses and stops on Escape", async ({ page }) => {
  const { canvas, frame } = await setup(page);
  await moveToCenter(page, selection(canvas));
  await page.mouse.down();
  await page.mouse.move(frame.right, frame.bottom);
  await expectDwell(canvas, 1, 1);
  // Scroll is synchronous but the corresponding React preview may commit one frame later.
  await expect.poll(async () => {
    const preview = await ghost(canvas).boundingBox();
    return Math.max(Math.abs(preview.x + preview.width / 2 - frame.right),
      Math.abs(preview.y + preview.height / 2 - frame.bottom));
  }, { intervals: [16, 20, 32], timeout: 750 }).toBeLessThan(7);
  await page.mouse.move(frame.left, frame.top);
  await expectDwell(canvas, -1, -1);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Escape");
  await expect(ghost(canvas)).toHaveCount(0);
  await expectStopped(canvas);
  await page.mouse.up();
  await expect(selection(canvas)).toHaveCSS("left", "68px");
  await expect(selection(canvas)).toHaveCSS("top", "88px");
});

test("leaving the edge band stops panning and the final preview commits as one undo step", async ({ page }) => {
  const { canvas, frame } = await setup(page);
  await moveToCenter(page, selection(canvas));
  await page.mouse.down();
  await page.mouse.move(frame.right, frame.cy);
  await expectDwell(canvas, 1, 0);
  await page.mouse.move(frame.cx, frame.cy);
  await expectStopped(canvas);
  const final = await ghost(canvas).evaluate((el) => ({ x: el.style.left, y: el.style.top }));
  expect(final.x).not.toBe("68px");
  await page.mouse.up();
  await expect(selection(canvas)).toHaveCSS("left", final.x);
  await expect(selection(canvas)).toHaveCSS("top", final.y);
  await canvas.press("Control+z");
  await expect(selection(canvas)).toHaveCSS("left", "68px");
  await expect(selection(canvas)).toHaveCSS("top", "88px");
});

test("a native toolbox drag pans and drops at the scrolled screen position", async ({ page }) => {
  const { canvas, frame } = await setup(page);
  const insert = page.getByRole("toolbar", { name: "Quick insert components" });
  await moveToCenter(page, button(insert, "Rectangle"));
  await page.mouse.down();
  await page.mouse.move(frame.cx, frame.cy, { steps: 6 });
  await page.mouse.move(frame.cx, frame.bottom, { steps: 3 });
  await expect(canvas).toHaveAttribute("data-drop-active", "true");
  await expectDwell(canvas, 0, 1);
  await page.mouse.move(frame.cx, frame.cy, { steps: 3 });
  await expectStopped(canvas);
  const screen = await canvas.locator("[data-render-screen]").boundingBox();
  await page.mouse.up();
  await expect(canvas).toHaveAttribute("data-drop-active", "false");
  await expect(page.getByRole("list", { name: "Objects" }).getByRole("button", { name: /^Rectangle\b/ }))
    .toHaveAttribute("aria-pressed", "true");
  const placed = await selection(canvas).boundingBox();
  expect(Math.abs(placed.y - frame.cy)).toBeLessThan(7);
  expect(Math.abs(placed.x - frame.cx)).toBeLessThan(7);
  expect(Math.abs(parseFloat(await selection(canvas).evaluate((el) => el.style.top)) - (frame.cy - screen.y)))
    .toBeLessThan(7);
  await expectStopped(canvas);
});

test("the stationary preview tracks Alt so the released edit matches the preview", async ({ page }) => {
  const { canvas } = await setup(page);
  const box = await selection(canvas).boundingBox();
  await moveToCenter(page, selection(canvas));
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 25, box.y + box.height / 2);
  await expect(ghost(canvas)).toHaveCSS("left", "90px");
  await page.keyboard.down("Alt");
  await expect(ghost(canvas)).toHaveCSS("left", "93px");
  await page.mouse.up();
  await page.keyboard.up("Alt");
  await expect(selection(canvas)).toHaveCSS("left", "93px");
});

test("resize dwell stops without an edit on loss of pointer capture", async ({ page }) => {
  const { canvas, frame } = await setup(page);
  await moveToCenter(page, canvas.locator("[data-canvas-resize]"));
  await canvas.evaluate(el => el.addEventListener("gotpointercapture", event => {
    el.dataset.captured = String(event.pointerId);
  }, { once: true }));
  await page.mouse.down();
  await page.mouse.move(frame.right, frame.cy);
  await expectDwell(canvas, 1, 0);
  await expect(ghost(canvas)).toHaveCount(1);
  await canvas.evaluate(el => el.releasePointerCapture(Number(el.dataset.captured)));
  await page.mouse.move(frame.right, frame.cy + 1);
  await expect(ghost(canvas)).toHaveCount(0);
  await expectStopped(canvas);
  await page.mouse.up();
  await expect(selection(canvas)).toHaveCSS("width", "160px");
});

test("a point handle follows the pointer while the viewport scrolls", async ({ page }) => {
  const { canvas, frame } = await setup(page);
  await button(page.getByRole("toolbar", { name: "Quick insert components" }), "Line").click();
  await page.mouse.click(frame.cx - 50, frame.cy - 30);
  await page.getByText("Points relative to the object origin").click();
  await page.getByLabel("Edit points on canvas").check();
  await canvas.scrollIntoViewIfNeeded();
  const point = canvas.locator('[data-canvas-point="1"]');
  await moveToCenter(page, point);
  await page.mouse.down();
  await page.mouse.move(frame.right, frame.cy);
  await expectDwell(canvas, 1, 0);
  await expect.poll(async () => {
    const preview = await point.boundingBox();
    return Math.abs(preview.x + preview.width / 2 - frame.right);
  }, { intervals: [16, 20, 32], timeout: 750 }).toBeLessThan(8);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await expectStopped(canvas);
});

test("panning works at maximum zoom and stays still when the entire workspace already fits", async ({ page }) => {
  const { canvas, frame } = await setup(page);
  await moveToCenter(page, selection(canvas));
  await page.mouse.wheel(0, -2400);
  await expect(button(page, "Zoom in")).toBeDisabled();
  await page.mouse.down();
  await page.mouse.move(frame.left, frame.cy);
  await expectDwell(canvas, -1, 0);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await page.mouse.move(frame.cx, frame.cy);
  await page.mouse.wheel(0, 2400);
  await expect(button(page, "Zoom out")).toBeDisabled();
  await moveToCenter(page, selection(canvas));
  await page.mouse.down();
  await page.mouse.move(frame.right, frame.top);
  await expect(ghost(canvas)).toHaveCount(1);
  await expectStopped(canvas);
  await page.keyboard.press("Escape");
  await page.mouse.up();
});
