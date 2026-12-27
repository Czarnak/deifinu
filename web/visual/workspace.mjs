// The workspace also mounts editable project inputs. Select the viewer's inputs by purpose.
export function bundleFolderInput(page) {
  return page.getByLabel("Bundle folder", { exact: true });
}

export function bundleArchiveInput(page) {
  return page.getByLabel("Bundle archive", { exact: true });
}

export function exampleButton(page) {
  return page.getByRole("button", { name: "Open example", exact: true });
}

export async function openMenuItem(page, name) {
  await page.getByRole("button", { name: "Open menu", exact: true }).click();
  const menu = page.getByRole("dialog", { name: "Deifinu menu", exact: true });
  await menu.getByRole("button", { name }).click();
}
