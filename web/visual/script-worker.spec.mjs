import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const entry = fileURLToPath(new URL("./script-worker-probe.mjs", import.meta.url));
const demoFolder = fileURLToPath(new URL("../../examples/script-demo.deifinu/", import.meta.url));
const probeUrl = "/__deifinu_script_worker_probe__.js";
let probe;

test.beforeAll(async () => {
  const result = await build({
    root,
    configFile: false,
    logLevel: "error",
    worker: { format: "es" },
    build: { write: false, lib: { entry, formats: ["es"] } },
  });
  const [built] = Array.isArray(result) ? result : [result];
  probe = built.output.find((file) => file.type === "chunk" && file.isEntry).code;
});

test.beforeEach(async ({ page }) => {
  await page.route(probeUrl, (route) => route.fulfill({ contentType: "text/javascript", body: probe }));
  await page.goto("/");
  await expect(page.locator('meta[http-equiv="Content-Security-Policy"]')).toHaveAttribute("content", /worker-src blob:/);
  await page.addScriptTag({ type: "module", url: probeUrl });
});

test("the production policy blocks nested-worker connections and foreign fonts", async ({ page }) => {
  const requests = [];
  await page.context().route("https://deifinu-csp-probe.invalid/**", async (route) => {
    requests.push(route.request().url());
    await route.abort();
  });
  const violations = await page.evaluate(() => globalThis.deifinuScriptProbe.checkPolicy());
  expect(violations).toEqual(["connect-src", "font-src"]);
  expect(requests).toEqual([]);
});

test("a blob worker isolates contexts and recovers when the watchdog stops a loop", async ({ page }) => {
  const probe = page.evaluate(() => globalThis.deifinuScriptProbe.runWorkerProbe());
  await expect(page.locator("html")).toHaveAttribute("data-script-probe", "loop");
  await page.evaluate(() => {
    const { document } = globalThis;
    const button = document.createElement("button");
    button.textContent = "Respond during script";
    button.addEventListener("click", () => { button.textContent = "UI responded"; });
    document.body.append(button);
  });
  await page.getByRole("button", { name: "Respond during script" }).click();
  await expect(page.getByRole("button", { name: "UI responded" })).toBeVisible();
  const result = await probe;
  expect(result.calls).toEqual([1, 2, 1]);
  expect(result.environment).toEqual({ exposed: [], storage: "undefined", origin: "blob:", hour: "07" });
  expect(result.fakeWrite).toBe("TypeError");
  expect(result.changedPrototypes).toBe(true);
  expect(result.callsAfterChange).toBe(2);
  expect(result.watchdog.name).toBe("ScriptWorkerTimeoutError");
  expect(result.watchdog.elapsed).toBeLessThan(2_500);
  expect(result.recovered).toBe(1);
});

test("worker contexts share mirrored tags and a pending Promise does not stop another handler", async ({ page }) => {
  await page.locator("input[webkitdirectory]").setInputFiles(demoFolder);
  await expect(page.getByRole("status").filter({ hasText: "Script runner demo" })).toBeVisible();
  await expect(page.locator('[data-render-item="hold"]')).toContainText("Press and hold");
  await expect(page.locator('[data-render-item="loop"]')).toContainText("Endless loop");
  const result = await page.evaluate(() => globalThis.deifinuScriptProbe.runSimulationProbe());
  const ref = { scope: "", path: "Counter" };
  expect(result.first).toMatchObject({
    ok: true, value: { calls: 1, before: 4, code: 0 },
    effects: { reads: expect.arrayContaining([ref]), writes: [{ path: "Counter", ref, value: 5 }] },
  });
  expect(result.pending).toMatchObject({ ok: true });
  expect(result.pending.value).toBeUndefined();
  expect(result.second).toMatchObject({ ok: true, value: { calls: 1, before: 5, code: 0 } });
  expect(result.gap).toMatchObject({ ok: false, message: expect.stringContaining("Tags.SysFct.Unavailable") });
  expect(result.recovered).toMatchObject({ ok: true, value: { calls: 2, before: 15, code: 0 } });
});
