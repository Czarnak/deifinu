import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { renderScene } from "./scene.mjs";

const demo = fileURLToPath(new URL("../../../examples/render-demo.deifinu/", import.meta.url));

for (const fixture of [
  { screen: "Overview", mode: "at-rest", width: 720, height: 400, snapshot: "overview.png" },
  { screen: "Detail", mode: "at-rest", width: 260, height: 150, snapshot: "detail.png" },
  { screen: "Dynamics", scenario: "All OK", width: 720, height: 400, snapshot: "dynamics-all-ok.png" },
  { screen: "Dynamics", scenario: "Faulted", width: 720, height: 400, snapshot: "dynamics-faulted.png" },
]) {
  const { snapshot, ...request } = fixture;
  test(`matches ${snapshot} at native resolution`, async ({ page }) => {
    const scene = await renderScene(page, demo, request);
    await expect(scene).toHaveScreenshot(snapshot, { animations: "disabled" });
  });
}
