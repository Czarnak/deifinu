import { expect, test } from "@playwright/test";
import { openedBundle, scriptDemoFolder } from "./bundles.mjs";

function runButton(page) {
  return page.getByRole("button", { name: "Run", exact: true });
}

function inspectButton(page) {
  return page.getByRole("button", { name: "Inspect", exact: true });
}

function permissionPrompt(page) {
  return page.getByRole("dialog", { name: "Allow scripts for this bundle?", exact: true });
}

async function openScriptDemo(page) {
  await page.locator("input[webkitdirectory]").setInputFiles(scriptDemoFolder);
  await expect(openedBundle(page, "Script runner demo")).toBeVisible();
  await expect(inspectButton(page)).toHaveAttribute("aria-pressed", "true");
}

test("Inspect stays inert and Run approval lasts for the current page", async ({ page, context }) => {
  await page.goto("app/");
  await openScriptDemo(page);
  const hold = page.locator('[data-render-item="hold"]');
  const log = page.locator("details.simulator-log");
  const summary = log.locator("summary");
  await hold.click();
  await expect(page.locator(".screen-inspector__selected-name")).toHaveText("Hold");
  await expect(summary).toHaveText("Write log (0)");

  const run = runButton(page);
  const prompt = permissionPrompt(page);
  await run.focus();
  await page.keyboard.press("Enter");
  await expect(prompt.getByRole("button", { name: "Keep Inspect", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(prompt).toBeHidden();
  await expect(run).toBeFocused();
  await expect(inspectButton(page)).toHaveAttribute("aria-pressed", "true");

  await page.keyboard.press("Enter");
  await prompt.getByRole("button", { name: "Allow scripts", exact: true }).click();
  await expect(prompt).toBeHidden();
  await expect(run).toHaveAttribute("aria-pressed", "true");
  await expect(run).toBeEnabled();
  await summary.click();
  await hold.hover();
  await page.mouse.down();
  try {
    await expect(log.getByRole("row").filter({ hasText: /Pressed.*false.*true.*Script.*Hold_OnDown/ })).toBeVisible();
  } finally {
    await page.mouse.up();
  }
  await expect(log.getByRole("row").filter({ hasText: /Pressed.*true.*false.*Script.*Hold_OnUp/ })).toBeVisible();

  await openScriptDemo(page);
  await run.click();
  await expect(run).toHaveAttribute("aria-pressed", "true");
  await expect(prompt).toBeHidden();

  const newTab = await context.newPage();
  try {
    await newTab.goto("app/");
    await openScriptDemo(newTab);
    await runButton(newTab).click();
    await expect(permissionPrompt(newTab)).toBeVisible();
  } finally {
    await newTab.close();
  }

  await page.reload();
  await openScriptDemo(page);
  await run.click();
  await expect(prompt).toBeVisible();
});

test("a denial survives reopening the bundle on the page and clears on reload", async ({ page }) => {
  await page.goto("app/");
  await openScriptDemo(page);
  const run = runButton(page);
  const prompt = permissionPrompt(page);
  await run.click();
  await prompt.getByRole("button", { name: "Keep Inspect", exact: true }).click();
  const denied = page.getByRole("status").filter({ hasText: "Script permission is denied for this bundle." });
  await expect(denied).toBeVisible();

  await openScriptDemo(page);
  await run.click();
  await expect(denied).toBeVisible();
  await expect(prompt).toBeHidden();
  await expect(inspectButton(page)).toHaveAttribute("aria-pressed", "true");

  await page.reload();
  await openScriptDemo(page);
  await run.click();
  await expect(prompt).toBeVisible();
});
