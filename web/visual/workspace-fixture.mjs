import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect } from "@playwright/test";
import { archiveFixture, makeFixture, projectName, readArchive } from "./script-editing-fixture.mjs";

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

export async function openWorkspace(page, savedArchive) {
  const files = await withFixtureRoot(() => savedArchive ? readArchive(savedArchive) : makeFixture());
  const buffer = savedArchive ?? await withFixtureRoot(() => archiveFixture(files));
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

export async function downloadWorkspace(page) {
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Download ZIP", exact: true }).click(),
  ]);
  return readFile(await download.path());
}

export async function downloadFiles(page) {
  const bytes = await downloadWorkspace(page);
  return withFixtureRoot(() => readArchive(bytes));
}
