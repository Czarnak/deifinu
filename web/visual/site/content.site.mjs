import { readFile, readdir } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { exampleButton } from "../workspace.mjs";

const repo = new URL("../../../", import.meta.url);
const schemaBase = "https://czarnak.github.io/deifinu/schema/v0/";

async function expectBytes(response, path) {
  await expect(response).toBeOK();
  const bytes = await readFile(new URL(path, repo));
  expect((await response.body()).equals(bytes), path).toBe(true);
}

test("landing, guide and production viewer work from the site subpath", { tag: "@integration" }, async ({ page, request, baseURL }) => {
  await page.goto("./");
  await expect(page.getByRole("heading", { level: 1, name: "Inspect WinCC Unified screens" })).toBeVisible();
  await expect(page.getByRole("contentinfo")).toContainText(/Deifinu \d+\.\d+\.\d+/);
  await expect(page.getByRole("link", { name: "GitHub", exact: true }))
    .toHaveAttribute("href", "https://github.com/Czarnak/deifinu");

  for (const [label, file] of [["Licence", "LICENSE"], ["Third-party notices", "THIRD-PARTY-NOTICES.txt"]]) {
    const link = page.getByRole("link", { name: label, exact: true });
    const href = await link.evaluate((element) => element.href);
    expect(href).toBe(new URL(`app/${file}`, baseURL).href);
    const response = await request.get(href);
    expect(response.headers()["content-type"]).toMatch(/^text\/plain/);
    await expectBytes(response, `web/dist/${file}`);
  }

  await page.getByRole("link", { name: "User guide", exact: true }).click();
  await expect(page).toHaveURL(new URL("guide/", baseURL).href);
  await expect(page.getByRole("heading", { level: 1, name: "Deifinu guide" })).toBeVisible();
  const guideCss = await page.locator('link[rel="stylesheet"]').evaluate((element) => element.href);
  expect(guideCss).toBe(new URL("guide/assets/guide.css", baseURL).href);
  await expectBytes(await request.get(guideCss), "docs/guide/assets/guide.css");
  await page.getByRole("navigation", { name: "Guide chapters" })
    .getByRole("link", { name: "Installation", exact: true }).click();
  await expect(page).toHaveURL(new URL("guide/installation.html", baseURL).href);
  await expect(page.getByRole("heading", { level: 1, name: "Installation" })).toBeVisible();
  await page.getByRole("navigation", { name: "Guide chapters" })
    .getByRole("link", { name: "Known limitations", exact: true }).click();
  await expect(page).toHaveURL(new URL("guide/known-limitations.html", baseURL).href);
  await expect(page.getByRole("heading", { name: "Saved compiled resources" })).toBeVisible();

  await page.goto("./");
  await page.getByRole("link", { name: "Try Deifinu Web", exact: true }).click();
  await expect(page).toHaveURL(new URL("app/", baseURL).href);
  await expect(exampleButton(page)).toBeVisible();
  await page.reload();
  await expect(exampleButton(page)).toBeVisible();
});

test("the script guide links to local service definitions and diagnostic examples", { tag: "@integration" }, async ({ page, baseURL }) => {
  await page.goto("guide/");
  const main = page.getByRole("main");
  await main.getByRole("link", { name: "Write and check Unified JavaScript" }).click();
  await expect(page).toHaveURL(new URL("guide/scripts.html", baseURL).href);
  await main.getByRole("link", { name: "Unified API reference" }).click();
  await page.getByRole("navigation", { name: "API members" }).getByRole("link", { name: "Tag.Read", exact: true }).click();
  await expect(page).toHaveURL(new URL("guide/script-reference.html#tag-read", baseURL).href);
  await expect(main.locator("#tag-read + pre")).toContainText("Tag.Read(");
  await page.getByRole("navigation", { name: "Guide chapters" })
    .getByRole("link", { name: "Script diagnostic reference" }).click();
  await page.getByRole("navigation", { name: "Diagnostic IDs" }).getByRole("link", { name: "quality.method" }).click();
  await expect(page).toHaveURL(new URL("guide/script-diagnostics.html#quality-method", baseURL).href);
  const examples = main.locator("section").filter({ has: page.locator("#quality-method") }).locator("pre");
  await expect(examples).toHaveCount(2);
  await expect(examples.last()).toContainText(".Read()");
});

test("all eight schema identifier paths serve the exact source and missing routes return 404", { tag: "@integration" }, async ({ request }) => {
  const names = (await readdir(new URL("schema/", repo))).filter((name) => name.endsWith(".schema.json"));
  expect(names).toHaveLength(8);
  expect(names).toContain("common.schema.json");

  for (const name of names) {
    const path = `schema/${name}`;
    const schema = JSON.parse(await readFile(new URL(path, repo), "utf8"));
    expect(schema.$id).toBe(schemaBase + name);
    const response = await request.get(new URL(schema.$id).pathname);
    expect(response.headers()["content-type"]).toMatch(/^application\/json/);
    await expectBytes(response, path);
  }

  for (const path of ["/app/", "/deifinu/app/assets/missing.js", "/deifinu/schema/v0/missing.schema.json"]) {
    const response = await request.get(path);
    expect(response.status(), path).toBe(404);
  }
});
