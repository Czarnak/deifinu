import { cp, readFile, readdir, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { bundleArchiveInput, exampleButton, openMenuItem } from "../workspace.mjs";
import { deflatedBundle, openedBundle, scriptDemoFolder } from "./bundles.mjs";

const site = fileURLToPath(new URL("../../../artifacts/site/", import.meta.url));
const cleanViewer = new URL("../../dist/index.html", import.meta.url);
const localName = "LocalPrivacyBundle";
const localProject = "LocalPrivacyProject";
const localFile = "LocalPrivacyArchive.deifinu";

test("the viewer keeps local identifiers out of navigation and can run local scripts offline", async ({
  page, context, request, baseURL,
}, testInfo) => {
  const fixture = testInfo.outputPath("privacy-fixture");
  await cp(scriptDemoFolder, fixture, { recursive: true });
  const manifestPath = join(fixture, "bundle.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.name = localName;
  manifest.source.project = localProject;
  await writeFile(manifestPath, JSON.stringify(manifest), "utf8");
  const archive = { name: localFile, mimeType: "application/zip", buffer: await deflatedBundle(fixture) };

  const app = new URL("app/", baseURL).href;
  const files = await readdir(site, { recursive: true, withFileTypes: true });
  const allowed = new Set([app, ...files.filter((file) => file.isFile()).map((file) =>
    new URL(relative(site, join(file.parentPath, file.name)).replaceAll("\\", "/"), baseURL).href)]);
  const attempted = [];
  const visited = [];
  const origin = new URL(app).origin;
  await context.route("**/*", (route) => {
    const url = route.request().url();
    const method = route.request().method();
    const parsedUrl = new URL(url);
    // WebKit also sends in-memory image and worker URLs through this interception hook.
    const localBlob = parsedUrl.protocol === "blob:" && parsedUrl.origin === origin;
    const permitted = (allowed.has(url) || localBlob) && (method === "GET" || method === "HEAD");
    attempted.push({ url, method, permitted, localBlob });
    return permitted ? route.continue() : route.abort();
  });
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) visited.push(frame.url());
  });

  const response = await request.get("app/index.html");
  expect((await response.body()).equals(await readFile(cleanViewer))).toBe(true);

  const run = page.getByRole("button", { name: "Run", exact: true });
  const prompt = page.getByRole("dialog", { name: "Allow scripts for this bundle?" });
  const hold = page.locator('[data-render-item="hold"]');
  const log = page.locator("details.simulator-log");

  try {
    await page.goto(app);
    for (const offline of [false, true]) {
      await test.step(offline ? "Repeat in the disconnected page" : "Load with only local site requests", async () => {
        await context.setOffline(offline);
        if (offline) {
          await openMenuItem(page, /^Open example\b/);
        } else {
          await exampleButton(page).click();
        }
        await expect(openedBundle(page, "Mixer cell demo")).toBeVisible();
        if (!offline) {
          expect(attempted.some(({ url }) => /\/app\/assets\/render-demo-.+\.js$/.test(url))).toBe(true);
        }

        await bundleArchiveInput(page).setInputFiles(archive);
        await expect(openedBundle(page, localName)).toBeVisible();
        await expect(page).toHaveURL(app);
        await run.click();
        if (!offline) await prompt.getByRole("button", { name: "Allow scripts", exact: true }).click();
        await expect(run).toHaveAttribute("aria-pressed", "true");
        await expect(run).toBeEnabled();
        await expect(prompt).toBeHidden();
        await log.locator("summary").click();
        await hold.hover();
        await page.mouse.down();
        try {
          await expect(log.getByRole("row").filter({ hasText: /Pressed.*false.*true.*Script.*Hold_OnDown/ })).toBeVisible();
        } finally {
          await page.mouse.up();
        }
        await expect(log.getByRole("row").filter({ hasText: /Pressed.*true.*false.*Script.*Hold_OnUp/ })).toBeVisible();
      });
    }

    expect(attempted.filter(({ permitted }) => !permitted)).toEqual([]);
    const historyState = await page.evaluate(() => globalThis.history.state);
    const navigation = [...visited, page.url(), JSON.stringify(historyState)].join("\n");
    for (const identifier of [localName, localProject, localFile, "Hold_OnDown"]) {
      expect(navigation).not.toContain(identifier);
      expect(attempted.some(({ url }) => url.includes(identifier))).toBe(false);
    }
  } finally {
    await testInfo.attach("site requests and navigation", {
      body: JSON.stringify({ attempted, visited }, null, 2),
      contentType: "application/json",
    });
  }
});
