/* global window */

import axe from "axe-core";
import { expect, test } from "@playwright/test";
import { exampleButton } from "../workspace.mjs";
import { activateWithKeyboard, chooseBundle, openedBundle, scriptDemoFolder } from "./bundles.mjs";

async function scanWithAxe(page, state, selector) {
  // Inject the local test runner through the browser automation session.
  await page.evaluate(axe.source);
  const { passes, violations } = await page.evaluate(async (context) => {
    const results = await window.axe.run(context ?? window.document);
    return {
      passes: results.passes.length,
      violations: results.violations.flatMap(({ id, impact, nodes }) => nodes.map(({ target, failureSummary }) => ({
        id,
        impact,
        target,
        failureSummary,
      }))),
    };
  }, selector);
  expect(passes, `Axe evaluated rules for ${state}`).toBeGreaterThan(0);
  expect(violations, `Axe found violations in ${state}`).toEqual([]);
}

test("landing page scans and its keyboard skip link shows focus and reaches the content", async ({ page }) => {
  await page.goto("./");
  await expect(page.getByRole("heading", { level: 1, name: "Inspect WinCC Unified screens" })).toBeVisible();
  await scanWithAxe(page, "the landing page");

  const skip = page.getByRole("link", { name: "Skip to content", exact: true });
  await page.keyboard.press("Tab");
  await expect(skip).toBeFocused();
  await expect(skip).toHaveCSS("clip-path", "none");
  await expect(skip).toHaveCSS("outline-style", "solid");
  await expect(skip).toHaveCSS("outline-width", "3px");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("main")).toBeFocused();
});

test("the empty web viewer scans", { tag: "@integration" }, async ({ page }) => {
  await page.goto("app/");
  await expect(exampleButton(page)).toBeVisible();
  await scanWithAxe(page, "the empty viewer");
});

test("the rendered built-in screen and inspector scan", { tag: "@integration" }, async ({ page }) => {
  await page.goto("app/");
  await exampleButton(page).click();
  await expect(openedBundle(page, "Mixer cell demo")).toBeVisible();
  await expect(page.locator("[data-render-screen]").first().getByText("Mixer cell", { exact: true })).toBeVisible();
  await scanWithAxe(page, "the built-in screen and inspector");
});

test("the script permission dialog scans and Escape restores keyboard focus", async ({ page }) => {
  await page.goto("app/");
  await chooseBundle(page, "Open bundle", scriptDemoFolder);
  await expect(openedBundle(page, "Script runner demo")).toBeVisible();

  const run = page.getByRole("button", { name: "Run", exact: true });
  const dialog = page.getByRole("dialog", { name: "Allow scripts for this bundle?", exact: true });
  await activateWithKeyboard(page, run);
  await expect(dialog.getByRole("button", { name: "Keep Inspect", exact: true })).toBeFocused();
  await scanWithAxe(page, "the script permission dialog", "dialog[open]");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(run).toBeFocused();
});
