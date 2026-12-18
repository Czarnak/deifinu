import { fileURLToPath } from "node:url";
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
