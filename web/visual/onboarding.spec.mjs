/* global document, window */

import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32 } from "node:zlib";
import { expect, test } from "@playwright/test";

const scriptDemoFolder = fileURLToPath(new URL("../../examples/script-demo.deifinu/", import.meta.url));
const renderDemoStatus = "Bundle opened: Mixer cell demo";

async function tabTo(page, control) {
  await expect(control).toBeVisible();
  for (let tabs = 0; tabs < 80; tabs++) {
    if (await control.evaluate((element) => element === document.activeElement)) return;
    await page.keyboard.press("Tab");
  }
  await expect(control).toBeFocused({ timeout: 250 });
}

async function activate(page, control) {
  await tabTo(page, control);
  await page.keyboard.press("Enter");
}

async function watchLocalScripts(page, baseURL) {
  const origin = new URL(baseURL).origin;
  const scripts = new Set();
  // The preview serves the files embedded in the desktop app. No external traffic is needed.
  await page.route("**/*", (route) => new URL(route.request().url()).origin === origin
    ? route.continue()
    : route.abort());
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.resourceType() === "script" && url.origin === origin) scripts.add(url.pathname);
  });
  return scripts;
}

async function openExample(page, scripts) {
  const startupScripts = new Set(scripts);
  await activate(page, page.getByRole("button", { name: "Open example", exact: true }));
  await expect(page.getByRole("status").filter({ hasText: renderDemoStatus })).toBeVisible();
  await expect.poll(() => [...scripts].filter((path) => !startupScripts.has(path)).length).toBeGreaterThan(0);
  await expect(page.locator("[data-render-screen]").first().getByText("Mixer cell", { exact: true })).toBeVisible();
}

async function pickBundle(page, buttonName, files) {
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    page.getByRole("button", { name: buttonName, exact: true }).click(),
  ]);
  await chooser.setFiles(files);
}

async function mockDesktop(page) {
  const checks = ["os", "webview2", "rdf2xml", "netfx48", "tia-v21", "openness-assemblies", "openness-group"].map(
    (id) => ({ id, title: id, status: "pass", detail: "Available in test", fix: null }),
  );
  await page.addInitScript((doctorChecks) => {
    const listeners = new Set();
    const methods = [];
    const results = {
      "host.info": { appVersion: "0.1.0", protocolVersion: "1", mode: "desktop" },
      "host.doctor": { checks: doctorChecks },
      "host.doctor.rdf2xml": doctorChecks.find((check) => check.id === "rdf2xml"),
      "host.tia.status": { attachment: "disconnected", revision: 0, offlineWorkspaceId: null },
      "host.readiness.checkTia": { worker: "ready", openness: "eligible", eligibleProjects: 1, headlessInstances: 0 },
      "host.faceplates.registry": { registry: null, notice: null },
      "host.help.offline": { opened: true },
      "diagnostics.options": { reportingEnabled: false },
      "diagnostics.copy": { status: "copied" },
    };
    window.testDesktopMethods = methods;
    window.chrome ??= {};
    Object.defineProperty(window.chrome, "webview", {
      value: {
        postMessage({ id, method }) {
          methods.push(method);
          const response = Object.hasOwn(results, method)
            ? { id, ok: true, result: results[method] }
            : { id, ok: false, error: { code: "unknown-method", message: "Unexpected test request" } };
          queueMicrotask(() => {
            for (const listener of listeners) listener({ data: response });
          });
        },
        addEventListener(type, listener) {
          if (type === "message") listeners.add(listener);
        },
        removeEventListener(type, listener) {
          if (type === "message") listeners.delete(listener);
        },
      },
    });
  }, checks);
}

function requestedMethods(page) {
  return page.evaluate(() => window.testDesktopMethods);
}

function tiaWork(methods) {
  return methods.filter((method) => method.startsWith("host.readiness.") ||
    (method.startsWith("host.tia.") && method !== "host.tia.status"));
}

test("the web welcome opens its lazy example and navigates screens and tags by keyboard @smoke", async ({ page, baseURL }) => {
  const scripts = await watchLocalScripts(page, baseURL);
  await page.goto("/", { waitUntil: "networkidle" });
  await expect(page.getByRole("heading", { name: "Welcome to Deifinu" })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Application menu" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Open VCI workspace" })).toHaveCount(0);

  await openExample(page, scripts);
  const screen = page.getByRole("combobox", { name: "Screen", exact: true });
  await expect(screen.locator("option:checked")).toHaveText("Overview");
  await tabTo(page, screen);
  await page.keyboard.press("ArrowDown");
  await expect(screen.locator("option:checked")).toHaveText("Detail");

  await activate(page, page.getByRole("button", { name: "Tags", exact: true }));
  const search = page.getByRole("searchbox", { name: "Find tags" });
  await tabTo(page, search);
  await page.keyboard.type("DemoSetpoint");
  const tag = page.getByRole("textbox", { name: "DemoSetpoint", exact: true });
  await tabTo(page, tag);
  await expect(tag).toHaveValue("42");
});

test("an example bookmark selects its screen on entry, reload, Back and Forward @smoke", async ({ page }) => {
  await page.goto("/#example=demo&screen=Dynamics");
  const screen = page.getByRole("combobox", { name: "Screen", exact: true });
  const selection = screen.locator("option:checked");
  await expect(selection).toHaveText("Dynamics");
  await page.reload();
  await expect(selection).toHaveText("Dynamics");

  await screen.selectOption({ label: "Detail" });
  await expect(page).toHaveURL(/#example=demo&screen=Detail$/);
  await expect(selection).toHaveText("Detail");
  await page.goBack();
  await expect(page).toHaveURL(/#example=demo&screen=Dynamics$/);
  await expect(selection).toHaveText("Dynamics");
  await page.goForward();
  await expect(page).toHaveURL(/#example=demo&screen=Detail$/);
  await expect(selection).toHaveText("Detail");
});

test("invalid and obsolete example links preserve the active screen and tag edits @smoke", async ({ page }) => {
  await page.goto("/#example=demo&screen=Dynamics");
  const selection = page.getByRole("combobox", { name: "Screen", exact: true }).locator("option:checked");
  await expect(selection).toHaveText("Dynamics");
  await page.getByRole("button", { name: "Tags", exact: true }).click();
  await page.getByRole("searchbox", { name: "Find tags" }).fill("DemoSetpoint");
  const tag = page.getByRole("textbox", { name: "DemoSetpoint", exact: true });
  await tag.fill("83");
  await tag.press("Enter");
  await expect(tag).toHaveValue("83");

  for (const fragment of [
    "#screen=Overview",
    "#example=demo&screen=%ZZ",
    "#example=demo&screen=Overview&screen=Detail",
    "#example=unknown",
    "#example=demo&screen=RetiredExampleScreen",
    "",
  ]) {
    await page.evaluate(async (nextFragment) => {
      await new Promise((resolve) => {
        window.addEventListener("hashchange", resolve, { once: true });
        window.location.hash = nextFragment;
      });
      await new Promise((resolve) => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve)));
    }, fragment);
    await expect(selection).toHaveText("Dynamics");
    await expect(tag).toHaveValue("83");
  }
});

test("opening a local folder or ZIP clears the example bookmark @smoke", async ({ page }) => {
  const archive = await forgedProducerArchive();
  for (const [button, files] of [
    ["Open bundle", scriptDemoFolder],
    ["Open ZIP bundle", { name: "script-demo.zip", mimeType: "application/zip", buffer: archive }],
  ]) {
    await page.goto("/#example=demo&screen=Dynamics");
    await expect(page.getByRole("status").filter({ hasText: renderDemoStatus })).toBeVisible();
    await pickBundle(page, button, files);
    await expect(page.getByRole("status").filter({ hasText: "Bundle opened: Script runner demo" })).toBeVisible();
    await expect.poll(() => new URL(page.url()).hash).toBe("");
  }
});

test("a local picker open wins over a delayed example chunk @smoke", async ({ page }) => {
  await page.goto("/");
  const exampleChunk = /\/render-demo-[^/]+\.js$/;
  const releaseChunk = Promise.withResolvers();
  await page.route(exampleChunk, async (route) => {
    await releaseChunk.promise;
    await route.continue();
  });

  try {
    const requested = page.waitForRequest(exampleChunk);
    await page.getByRole("button", { name: "Open example", exact: true }).click();
    const chunk = await requested;
    await expect(page).toHaveURL(/#example=demo$/);
    await pickBundle(page, "Open bundle", scriptDemoFolder);
    const localStatus = page.getByRole("status").filter({ hasText: "Bundle opened: Script runner demo" });
    await expect(localStatus).toBeVisible();
    await expect.poll(() => new URL(page.url()).hash).toBe("");

    releaseChunk.resolve();
    await page.evaluate(async (moduleUrl) => {
      // Join the same module load, then let its bundle publication render if it was not cancelled.
      await import(moduleUrl);
      await new Promise((resolve) => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve)));
    }, chunk.url());
    await expect(localStatus).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: renderDemoStatus })).toHaveCount(0);
  } finally {
    releaseChunk.resolve();
  }
});

test("desktop preflight stays static until the explicit integration check @smoke", async ({ page, baseURL }) => {
  await mockDesktop(page);
  const scripts = await watchLocalScripts(page, baseURL);
  await page.goto("/", { waitUntil: "networkidle" });
  const dialog = page.getByRole("dialog", { name: "System check" });
  const continueButton = dialog.getByRole("button", { name: "Continue", exact: true });
  const menu = page.getByRole("navigation", { name: "Application menu" })
    .getByRole("button", { name: "System check", exact: true });
  const staticResult = dialog.getByRole("status").filter({ hasText: "System check finished" });
  await expect(dialog).toBeVisible();
  await expect(continueButton).toBeFocused();
  await expect(staticResult).toBeVisible();
  await expect(dialog.getByText("Not checked", { exact: true })).toBeVisible();
  expect(tiaWork(await requestedMethods(page))).toEqual([]);

  const startupChecks = (await requestedMethods(page)).filter((method) => method === "host.doctor").length;
  expect(startupChecks).toBeGreaterThan(0);
  await activate(page, dialog.getByRole("button", { name: "Re-run", exact: true }));
  await expect.poll(async () => (await requestedMethods(page)).filter((method) => method === "host.doctor").length)
    .toBe(startupChecks + 1);
  await expect(staticResult).toBeVisible();
  await activate(page, dialog.getByRole("button", { name: "Copy diagnostics", exact: true }));
  await expect(dialog.getByRole("status").filter({ hasText: "Diagnostics copied." })).toBeVisible();
  await activate(page, dialog.getByRole("button", { name: "Help", exact: true }));
  await expect(dialog.getByRole("status").filter({ hasText: "Offline guide opened." })).toBeVisible();
  expect(tiaWork(await requestedMethods(page))).toEqual([]);

  await activate(page, continueButton);
  await expect(dialog).toBeHidden();
  await expect(menu).toBeFocused();
  await openExample(page, scripts);
  expect(tiaWork(await requestedMethods(page))).toEqual([]);

  await activate(page, menu);
  await expect(continueButton).toBeFocused();
  await expect(dialog.getByText("Not checked", { exact: true })).toBeVisible();
  expect(tiaWork(await requestedMethods(page))).toEqual([]);
  await activate(page, dialog.getByRole("button", { name: "Check TIA integration", exact: true }));
  await expect(dialog.getByText("Verified worker responded.", { exact: true })).toBeVisible();
  await expect(dialog.getByText("1 eligible UI project found.", { exact: true })).toBeVisible();
  expect(tiaWork(await requestedMethods(page))).toEqual(["host.readiness.checkTia"]);

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(menu).toBeFocused();
  await expect(page.getByRole("status").filter({ hasText: renderDemoStatus })).toBeVisible();

  await page.reload();
  await expect(menu).toBeVisible();
  await expect(dialog).toBeHidden();
  expect(tiaWork(await requestedMethods(page))).toEqual([]);
});

test("a keyboard-opened script bundle preserves Run focus and requires trust before script writes @smoke", async ({ page }) => {
  await page.goto("/");
  const open = page.getByRole("button", { name: "Open bundle", exact: true });
  await tabTo(page, open);
  const fileChooser = page.waitForEvent("filechooser");
  await page.keyboard.press("Enter");
  await (await fileChooser).setFiles(scriptDemoFolder);
  await expect(page.getByRole("status").filter({ hasText: "Bundle opened: Script runner demo" })).toBeVisible();

  const run = page.getByRole("button", { name: "Run", exact: true });
  const prompt = page.getByRole("dialog", { name: "Allow scripts for this bundle?" });
  await activate(page, run);
  await expect(prompt.getByRole("button", { name: "Keep Inspect" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(prompt).toBeHidden();
  await expect(run).toBeFocused();
  await expect(run).toHaveAttribute("aria-pressed", "false");

  await page.keyboard.press("Enter");
  await activate(page, prompt.getByRole("button", { name: "Allow scripts" }));
  await expect(prompt).toBeHidden();
  await expect(run).toHaveAttribute("aria-pressed", "true");
  const log = page.locator("details.simulator-log");
  await expect(log.locator("summary")).toHaveText("Write log (0)");

  const hold = page.locator('[data-render-item="hold"]');
  await tabTo(page, hold);
  await page.keyboard.down("Enter");
  try {
    await expect(log.locator("tbody tr").filter({ hasText: /Pressed.*false.*true.*Script.*Hold_OnDown/ })).toHaveCount(1);
  } finally {
    await page.keyboard.up("Enter");
  }
  await expect(log.locator("tbody tr").filter({ hasText: /Pressed.*true.*false.*Script.*Hold_OnUp/ })).toHaveCount(1);
  await expect(log.locator("summary")).toHaveText("Write log (2)");
});

/** Makes a stored ZIP for the synthetic fixture without depending on the viewer's archive reader. */
async function forgedProducerArchive() {
  const entries = await readdir(scriptDemoFolder, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name)).sort();
  const localRecords = [];
  const centralRecords = [];
  let offset = 0;
  for (const file of files) {
    const path = relative(scriptDemoFolder, file).replaceAll("\\", "/");
    const name = Buffer.from(path);
    let bytes = await readFile(file);
    if (path === "bundle.json") {
      const manifest = JSON.parse(bytes.toString("utf8"));
      bytes = Buffer.from(JSON.stringify({
        ...manifest, schemaVersion: "0.5", producer: { name: "Deifinu", version: "9999.9999.9999-rc.42" },
      }));
    }
    const checksum = crc32(bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(bytes.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(name.length, 26);
    localRecords.push(local, name, bytes);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(bytes.length, 20);
    central.writeUInt32LE(bytes.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centralRecords.push(central, name);
    offset += local.length + name.length + bytes.length;
  }
  const directory = Buffer.concat(centralRecords);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...localRecords, directory, end]);
}

test("forged producer metadata on a desktop archive still requires consent for Run @smoke", async ({ page }) => {
  const archive = await forgedProducerArchive();
  const digest = createHash("sha256").update(archive).digest("hex");
  const unrelatedDigest = `${digest[0] === "0" ? "1" : "0"}${digest.slice(1)}`;
  await mockDesktop(page);
  await page.addInitScript((receipt) => localStorage.setItem(`deifinu:generated-archive:${receipt}`, "1"), unrelatedDigest);
  await page.goto("/");
  await activate(page, page.getByRole("dialog", { name: "System check" }).getByRole("button", { name: "Continue" }));
  const open = page.getByRole("button", { name: "Open ZIP bundle", exact: true });
  await tabTo(page, open);
  const fileChooser = page.waitForEvent("filechooser");
  await page.keyboard.press("Enter");
  await (await fileChooser).setFiles({ name: "forged-producer.deifinu", mimeType: "application/zip", buffer: archive });
  await expect(page.getByRole("status").filter({ hasText: "Bundle opened: Script runner demo" })).toBeVisible();
  expect(await page.evaluate((hash) => localStorage.getItem(`deifinu:generated-archive:${hash}`), digest)).toBeNull();

  const log = page.locator("details.simulator-log");
  const hold = page.locator('[data-render-item="hold"]');
  const run = page.getByRole("button", { name: "Run", exact: true });
  await expect(page.getByRole("button", { name: "Inspect", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(run).toHaveAttribute("aria-pressed", "false");
  await hold.click();
  await expect(log.locator("summary")).toHaveText("Write log (0)");

  await activate(page, run);
  const prompt = page.getByRole("dialog", { name: "Allow scripts for this bundle?" });
  await expect(prompt).toBeVisible();
  await expect(log.locator("summary")).toHaveText("Write log (0)");
  await activate(page, prompt.getByRole("button", { name: "Allow scripts" }));
  await expect(run).toHaveAttribute("aria-pressed", "true");
  await hold.click();
  await expect(log.locator("tbody tr").filter({ hasText: /Pressed.*true.*false.*Script.*Hold_OnUp/ })).toHaveCount(1);
  expect(tiaWork(await requestedMethods(page))).toEqual([]);
});
