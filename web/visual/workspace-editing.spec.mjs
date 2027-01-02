import { expect, test } from "@playwright/test";
import { downloadWorkspace, openWorkspace } from "./workspace-fixture.mjs";

const button = (page, name) => page.getByRole("button", { name, exact: true });
const rectangle = (page) => page.getByRole("list", { name: "Objects" }).getByRole("button", { name: /^Rectangle\b/ });
const selection = (canvas) => canvas.locator(".project-canvas__selection");

async function placeOutside(page, canvas) {
  await button(page, "Center workspace").click();
  await button(page.getByRole("toolbar", { name: "Quick insert components" }), "Rectangle").click();
  await canvas.scrollIntoViewIfNeeded();
  const screen = await canvas.locator("[data-render-screen]").boundingBox();
  await page.mouse.click(screen.x - 530 * screen.width / 640, screen.y - 260 * screen.height / 360);
  await expect(rectangle(page)).toHaveAttribute("aria-pressed", "true");
  await expectPosition(canvas, -530, -260);
}

async function expectPosition(canvas, x, y) {
  await expect(selection(canvas)).toHaveCSS("left", x + "px");
  await expect(selection(canvas)).toHaveCSS("top", y + "px");
}

test("reveal a signed placement by command and by object list after reopening the ZIP", async ({ page, browser }) => {
  const { canvas } = await openWorkspace(page);
  await placeOutside(page, canvas);
  await button(page, "Center screen").click();
  await expect(selection(canvas)).not.toBeInViewport();
  await button(page, "Show selected").click();
  await expect(selection(canvas)).toBeInViewport({ ratio: 0.99 });
  await expectPosition(canvas, -530, -260);

  const bytes = await downloadWorkspace(page);
  // Isolate saved coordinates from in-memory selection, draft recovery and remembered view state.
  const reopened = await browser.newPage({ baseURL: page.url(), viewport: page.viewportSize() });
  try {
    const restored = await openWorkspace(reopened, bytes);
    await rectangle(reopened).dblclick();
    await expect(selection(restored.canvas)).toBeInViewport({ ratio: 0.99 });
    await expectPosition(restored.canvas, -530, -260);
  } finally {
    await reopened.close();
  }
});

test("native toolbox drops span all quadrants and a drag across zero is undoable", async ({ page }) => {
  const { canvas } = await openWorkspace(page);
  const tool = button(page.getByRole("toolbar", { name: "Quick insert components" }), "Rectangle");
  await button(page, "Center workspace").click();
  for (const [x, y] of [[750, -150], [750, 450], [-230, 450], [-230, -150]]) {
    const screen = await canvas.locator("[data-render-screen]").boundingBox();
    const frame = await canvas.boundingBox();
    await tool.dragTo(canvas, { targetPosition: {
      x: screen.x - frame.x + x * screen.width / 640,
      y: screen.y - frame.y + y * screen.height / 360,
    } });
    await expectPosition(canvas, x, y);
  }
  const selected = await selection(canvas).boundingBox();
  const screen = await canvas.locator("[data-render-screen]").boundingBox();
  const cx = selected.x + selected.width / 2;
  const cy = selected.y + selected.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx + 250 * screen.width / 640, cy + 180 * screen.height / 360, { steps: 4 });
  await page.mouse.up();
  await expectPosition(canvas, 20, 30);
  await canvas.press("Control+z");
  await expectPosition(canvas, -230, -150);
});

test("exact placement rejects an out-of-range value and accepts a signed anchor", async ({ page }) => {
  const { canvas } = await openWorkspace(page);
  await page.getByRole("tab", { name: "Components", exact: true }).click();
  await page.getByText("Place at exact X, Y").click();
  const form = page.getByRole("form", { name: "Place object" });
  await form.getByRole("combobox").selectOption({ label: "Rectangle" });
  const x = form.locator("input[name=x]");
  await x.fill("1280");
  await button(form, "Place at X and Y").click();
  await expect(page.getByText(/exceeds the editing workspace/).first()).toBeVisible();
  await x.fill("-315");
  await button(form, "Place at X and Y").click();
  await expectPosition(canvas, -315, 16);
});

test("dragging and nudging an off-screen item create separate undoable edits", async ({ page }) => {
  const { canvas } = await openWorkspace(page);
  await placeOutside(page, canvas);
  const box = await selection(canvas).boundingBox();
  const screen = await canvas.locator("[data-render-screen]").boundingBox();
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 70 * screen.width / 640, y + 60 * screen.height / 360, { steps: 4 });
  await page.mouse.up();
  await expectPosition(canvas, -460, -200);
  await canvas.press("ArrowRight");
  await expectPosition(canvas, -459, -200);
  await canvas.press("Control+z");
  await expectPosition(canvas, -460, -200);
  await canvas.press("Control+z");
  await expectPosition(canvas, -530, -260);
});
