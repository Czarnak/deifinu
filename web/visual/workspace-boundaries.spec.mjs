import { expect, test } from "@playwright/test";
import { openWorkspace } from "./workspace-fixture.mjs";

const button = (root, name) => root.getByRole("button", { name, exact: true });
const objects = (page) => page.getByRole("list", { name: "Objects" });
const inspector = (page) => page.locator('[aria-label="Screen boundary"]');
const selection = (canvas) => canvas.locator(".project-canvas__selection");

async function move(page, name, dx, dy) {
  await button(objects(page), name).click();
  const form = page.getByRole("form", { name: "Move selected object" });
  await form.getByLabel("Move X by").fill(String(dx));
  await form.getByLabel("Move Y by").fill(String(dy));
  await button(form, "Move object").click();
}

test("a one-unit clipping warning previews an unsnapped repair and returns on undo", async ({ page }) => {
  const { canvas } = await openWorkspace(page);
  const overlay = page.getByRole("checkbox", { name: "Boundary overlay" });
  await expect(overlay).not.toBeChecked();
  // Pump at (68, 289) is 160 × 72 on the fixture's 640 × 360 screen.
  await move(page, "Pump", 0, 201);
  const detail = inspector(page);
  await expect(detail).toContainText(/bottom[^0-9]*1\s*px/i);
  await expect(detail).toContainText(/\b288\b/);
  await expect(selection(canvas)).toHaveCSS("top", "289px");
  await overlay.check();
  await expect(canvas.locator("[data-boundary-overlay]").first()).toBeVisible();
  await button(detail, "Move inside screen").click();
  await expect(selection(canvas)).toHaveCSS("left", "68px");
  await expect(selection(canvas)).toHaveCSS("top", "288px");
  await expect(detail).toHaveCount(0);
  await canvas.press("Control+z");
  await expect(selection(canvas)).toHaveCSS("left", "68px");
  await expect(selection(canvas)).toHaveCSS("top", "289px");
  await expect(detail).toContainText(/bottom[^0-9]*1\s*px/i);
});

test("one clipped corner and one exterior object give two findings, one warning and a direct reveal", async ({ page }) => {
  const { canvas } = await openWorkspace(page);
  await move(page, "Pump", -69, -89);
  await expect(inspector(page)).toContainText(/left[^0-9]*1\s*px/i);
  await expect(inspector(page)).toContainText(/top[^0-9]*1\s*px/i);
  await move(page, "Start", -750, -298);
  await expect(inspector(page)).toContainText(/off-screen|outside (the )?screen/i);

  const filter = page.getByRole("combobox", { name: "Boundary filter" });
  await filter.selectOption({ label: "Off-screen" });
  await expect(objects(page).getByRole("button")).toHaveCount(1);
  await expect(objects(page)).toContainText("Start");
  await filter.selectOption({ label: "Outside workspace" });
  await expect(objects(page).getByRole("button")).toHaveCount(0);
  await filter.selectOption({ label: "All objects" });
  await expect(objects(page).getByRole("button")).toHaveCount(2);
  await filter.selectOption({ label: "Clipped" });
  await expect(objects(page).getByRole("button")).toHaveCount(1);
  await expect(objects(page)).toContainText("Pump");

  // Leave the destination hidden by the filter, with another object selected.
  await objects(page).getByRole("button").click();
  await button(page, "Problems & Info").click();
  const summary = page.locator("summary").filter({ hasText: /Screen boundaries/i });
  await expect(summary).toContainText(/\b1 warning\b/i);
  const group = summary.locator("..");
  if (!await group.evaluate((details) => details.open)) await summary.click();
  const screen = group.locator("details:not([open]) > summary").filter({ hasText: "Overview" });
  if (await screen.count()) await screen.click();
  await expect(button(group, "Show on canvas")).toHaveCount(2);
  await button(group.getByRole("listitem").filter({ hasText: "Start" }), "Show on canvas").click();
  await expect(objects(page).getByRole("button", { name: /^Start\b/ })).toHaveAttribute("aria-pressed", "true");
  await expect(selection(canvas)).toBeInViewport({ ratio: 0.99 });
  await expect(selection(canvas)).toHaveCSS("left", "-510px");
  await expect(selection(canvas)).toHaveCSS("top", "-210px");
  await button(page, "Problems & Info").click();
  await expect(summary).toBeVisible();
  await button(page, "Canvas").click();
  await expect(canvas).toBeVisible();
  await expect(selection(canvas)).toHaveCount(0);
});
