import { expect } from "@playwright/test";

export async function renderScene(page, folder, { width, height, ...fixture }) {
  await page.goto("/");
  await page.context().setOffline(true);
  await page.locator("input").setInputFiles(folder);
  await page.evaluate((request) => globalThis.renderFixture(request), fixture);
  const scene = page.locator("#surface > [data-render-screen]");
  await expect(scene).toBeVisible();
  // A clipped surface can otherwise record the page background along its edge.
  expect(await scene.boundingBox()).toEqual({ x: 0, y: 0, width, height });
  await expect(scene).toBeInViewport({ ratio: 1 });
  return scene;
}
