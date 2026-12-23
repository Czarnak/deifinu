import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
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

const handoff = process.env.DEIFINU_PULSE_HANDOFF;
if (handoff) {
  // Prepare Editable.deifinu with CLI project create --from folder in the handoff directory.
  test("an edited Pulse handler from the compiled bundle survives export without changing its sibling", async ({ page }) => {
    const button = (name) => page.getByRole("button", { name, exact: true });
    await page.goto("/");
    await button("Screen editor").click();
    const chooser = page.waitForEvent("filechooser");
    await button("Open project folder").click();
    await (await chooser).setFiles(resolve(handoff, "Editable.deifinu"));
    await page.getByRole("tab", { name: "Screens & Objects" }).click();
    await page.getByRole("list", { name: "Objects" }).getByRole("button", { name: "Valve", exact: true }).click();
    await page.getByRole("tab", { name: "Events", exact: true }).click();
    await page.getByRole("combobox", { name: "Event", exact: true }).selectOption("Pulse");
    const editor = page.getByRole("textbox", { name: "Event JavaScript", exact: true });
    await expect(editor).toContainText('HMIRuntime.Trace("Valve " + Code);');
    const body = 'HMIRuntime.Trace("Edited " + item.Name + " " + Code);';
    await editor.press("Control+a");
    await page.keyboard.insertText(body);
    await expect(editor).toContainText(body);
    await button("Apply event").click();
    await expect(page.getByText("Applied to project.", { exact: true })).toBeVisible();

    const download = page.waitForEvent("download");
    await button("Download project ZIP").click();
    const bytes = await readFile(await (await download).path());
    const files = await withFixtureRoot(() => readArchive(bytes));
    const script = files.get("source/Demo/Panel/Screens/Overview.screen.VirtualEventModule.hmi.js");
    expect(script).toContain(body);
    expect(script).toContain('HMIRuntime.Trace("Pump " + Code);');

    // Reopen the downloaded bytes in the viewer, with no editor session or script trust.
    const viewer = await page.context().newPage();
    await viewer.goto("/");
    await viewer.locator('input[accept*=".zip"]').setInputFiles({
      name: "Edited.deifinu.zip", mimeType: "application/zip", buffer: bytes,
    });
    const triggers = viewer.locator('[data-render-kind="faceplate"] [data-render-kind="faceplate"] [data-render-kind="rectangle"]');
    await expect(triggers).toHaveCount(2);
    const trace = viewer.locator("summary").filter({ hasText: /^Trace \(/ });
    await expect(trace).toHaveText("Trace (0)");
    const run = viewer.getByRole("button", { name: "Run", exact: true });
    await run.click();
    await viewer.getByRole("dialog", { name: "Allow scripts for this bundle?" })
      .getByRole("button", { name: "Allow scripts" }).click();
    await expect(run).toHaveAttribute("aria-pressed", "true");
    await expect(run).toBeEnabled();
    await triggers.first().click();
    await expect(trace).toHaveText("Trace (1)");
    await trace.click();
    const entries = viewer.locator("[data-trace-entry]");
    await expect(entries).toContainText("Edited Valve 17");
    await triggers.last().click();
    await expect(trace).toHaveText("Trace (2)");
    await expect(entries.filter({ hasText: "Edited Valve 17" })).toHaveCount(1);
    await expect(entries.filter({ hasText: "Pump 17" })).toHaveCount(1);
  });
}
