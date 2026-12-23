import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { archiveFixture, makeFixture, projectName, readArchive, source } from "./script-editing-fixture.mjs";

// The standalone editing fixture resolves Vite modules from the repository root.
async function withFixtureRoot(action) {
  const cwd = process.cwd();
  try {
    process.chdir(fileURLToPath(new URL("../../", import.meta.url)));
    return await action();
  } finally {
    process.chdir(cwd);
  }
}

test("an authored rectangle event survives ZIP export and runs on a physical tap", async ({ page }) => {
  const archive = await withFixtureRoot(async () => archiveFixture(await makeFixture()));
  const button = (name) => page.getByRole("button", { name, exact: true });
  await page.goto("/");
  await button("Screen editor").click();
  const chooser = page.waitForEvent("filechooser");
  await button("Open project ZIP").click();
  await (await chooser).setFiles({ name: "Events.deifinu.zip", mimeType: "application/zip", buffer: archive });
  await expect(page.getByRole("heading", { name: projectName, exact: true })).toBeVisible();

  await page.getByRole("tab", { name: "Screens & Objects" }).click();
  await page.getByRole("list", { name: "Objects" }).getByRole("button", { name: "Pump", exact: true }).click();
  await page.getByRole("tab", { name: "Events", exact: true }).click();
  await page.getByRole("combobox", { name: "Event", exact: true }).selectOption("Tapped");
  const editor = page.getByRole("textbox", { name: "Event JavaScript", exact: true });
  const body = 'HMIRuntime.Trace("Tap on " + item.Name + " via " + trigger);';
  await editor.press("Control+a");
  await page.keyboard.insertText(body);
  await expect(editor).toContainText(body);
  await button("Apply event").click();
  await expect(page.getByText("Applied to project.", { exact: true })).toBeVisible();

  const download = page.waitForEvent("download");
  await button("Download project ZIP").click();
  const bytes = await readFile(await (await download).path());
  const files = await withFixtureRoot(() => readArchive(bytes));
  expect(files.get(source + ".hmi.yml")).toContain("EventName: Tapped");
  expect(files.get(source + ".VirtualEventModule.hmi.js")).toContain(body);

  await button("Inspect and run").click();
  const rectangle = page.locator('[data-render-kind="rectangle"]');
  const trace = page.locator("summary").filter({ hasText: /^Trace \(/ });
  await rectangle.click();
  await expect(trace).toHaveText("Trace (0)");
  await button("Run").click();
  await expect(button("Run")).toHaveAttribute("aria-pressed", "true");
  await expect(button("Run")).toBeEnabled();
  await expect(page.getByText("Running your isolated handlers.", { exact: true })).toBeVisible();
  await rectangle.click();
  await expect(trace).toHaveText("Trace (1)");
  await trace.click();
  await expect(page.locator("[data-trace-entry]")).toContainText("Tap on Pump via 16");
});
