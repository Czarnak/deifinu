import { appendFile, cp, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { build } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url));
const entry = fileURLToPath(new URL("./script-worker-probe.mjs", import.meta.url));
const demoFolder = fileURLToPath(new URL("../../examples/script-demo.deifinu/", import.meta.url));
const probeUrl = "/__deifinu_script_worker_probe__.js";
const webPermissionLifetime = "This decision lasts until you close or reload this page.";
const permissionKeyPrefix = "deifinu:script-trust:v1:";
let probe;

function injectCommitFailure() {
  return {
    name: "script-worker-commit-failure-test",
    enforce: "pre",
    transform(source, id) {
      if (!id.replaceAll("\\", "/").endsWith("/render/bindings/tagStore.ts")) return;
      const method = "applyPlannedScalarWrites(writes: readonly PlannedScalarWrite[]): void {";
      if (!source.includes(method)) throw new Error("Cannot inject the script worker commit failure.");
      return source.replace(method, `${method}
        if (writes.some(({ ref, value }) => ref.path === "CommitFailureCounter" && value === 42)) {
          throw new Error("Synthetic continuation commit failure.");
        }
      `);
    },
  };
}

test.beforeAll(async () => {
  const result = await build({
    root,
    configFile: false,
    logLevel: "error",
    worker: { format: "es", plugins: () => [injectCommitFailure()] },
    build: { write: false, lib: { entry, formats: ["es"] } },
  });
  const [built] = Array.isArray(result) ? result : [result];
  probe = built.output.find((file) => file.type === "chunk" && file.isEntry).code;
});

test.beforeEach(async ({ page }) => {
  await page.route(probeUrl, (route) => route.fulfill({ contentType: "text/javascript", body: probe }));
  await page.goto("/");
  await expect(page.locator('meta[http-equiv="Content-Security-Policy"]')).toHaveAttribute(
    "content",
    "default-src 'none'; script-src 'self' blob:; worker-src blob:; connect-src 'none'; " +
    "img-src 'self' blob: data:; style-src 'self'; font-src 'self'; object-src 'none'; " +
    "base-uri 'none'; form-action 'none'",
  );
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
  expect(result.environment).toEqual({
    exposed: [], exposedMembers: [], hasNavigatorGetter: false, origin: "blob:", hour: "07",
  });
  expect(result.globalEvents).toEqual({ delivered: [], canceled: [] });
  expect(result.dynamicCompilation).toEqual(["EvalError", "EvalError", "CompileError"]);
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

test("trigger Promises settle separately from their foreground and continuation effects", async ({ page }) => {
  const result = await page.evaluate(() => globalThis.deifinuScriptProbe.runTriggerResultProbe());
  expect(result.pending).toEqual(Array(3).fill(expect.objectContaining({ ok: true, resultState: "pending" })));
  expect(result.event).toMatchObject({ ok: true, value: 1 });
  expect(result.event).not.toHaveProperty("resultState");
  expect(result.newer).toMatchObject({
    origin: { kind: "continuation", runId: result.starts[1] },
    report: { ok: true, value: undefined, resultState: "settled" },
  });
  expect(result.older).toMatchObject({
    origin: { kind: "continuation", runId: result.starts[0] },
    report: { ok: true, value: "older result", resultState: "settled" },
  });
  expect(result.continuations).toHaveLength(1);
  expect(result.continuations[0].origin.runId).toBe(result.starts[0]);
  expect(result.continuations[0].report).not.toHaveProperty("resultState");
  expect(result.rejected).toMatchObject({
    origin: { kind: "continuation", runId: result.starts[2] },
    report: { ok: false, message: "Late failure" },
  });
});

async function openScriptDemo(page, folder = demoFolder) {
  await page.locator("input[webkitdirectory]").setInputFiles(folder);
  await expect(page.getByRole("status").filter({ hasText: "Script runner demo" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Inspect", exact: true })).toHaveAttribute("aria-pressed", "true");
  return page.locator('[data-render-item="hold"]');
}

async function allowScriptDemo(page) {
  await page.getByRole("button", { name: "Run", exact: true }).click();
  const prompt = page.getByRole("dialog", { name: "Allow scripts for this bundle?" });
  await expect(prompt).toBeVisible();
  await prompt.getByRole("button", { name: "Allow scripts" }).click();
  const run = page.getByRole("button", { name: "Run", exact: true });
  await expect(run).toHaveAttribute("aria-pressed", "true");
  await expect(run).toBeEnabled();
}

test("Inspect selects items, Run pairs momentary writes, and reload requests permission again", async ({ page }) => {
  const hold = await openScriptDemo(page);
  await hold.click();
  await expect(page.locator(".screen-inspector__selected-name")).toHaveText("Hold");
  const log = page.locator("summary").filter({ hasText: /^Write log/ });
  await expect(log).toHaveText("Write log (0)");

  const run = page.getByRole("button", { name: "Run", exact: true });
  const prompt = page.getByRole("dialog", { name: "Allow scripts for this bundle?" });
  await run.click();
  await expect(prompt).toContainText(webPermissionLifetime);
  await expect(prompt.getByRole("button", { name: "Keep Inspect" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(prompt).toHaveCount(0);
  await expect(run).toBeFocused();

  await allowScriptDemo(page);
  await log.click();
  await hold.hover();
  await page.mouse.down();
  await expect(page.getByRole("row").filter({ hasText: /Pressed.*false.*true.*Script.*Hold_OnDown/ })).toBeVisible();
  await page.mouse.up();
  await expect(page.getByRole("row").filter({ hasText: /Pressed.*true.*false.*Script.*Hold_OnUp/ })).toBeVisible();

  await page.getByRole("button", { name: "Inspect", exact: true }).click();
  await hold.click();
  await expect(log).toHaveText("Write log (2)");

  await page.reload();
  await openScriptDemo(page);
  await run.click();
  await expect(prompt).toBeVisible();
  await expect(run).toHaveAttribute("aria-pressed", "false");
});

function readWebPermissionKeys(page) {
  return page.evaluate((prefix) => [globalThis.localStorage, globalThis.sessionStorage].map((storage) =>
    Object.entries(storage).filter(([key]) => key.startsWith(prefix))), permissionKeyPrefix);
}

for (const decision of ["allow", "deny"]) {
  test(`web script ${decision} stays with the current page when reopening a bundle`, async ({ page, context }) => {
    await openScriptDemo(page);
    const run = page.getByRole("button", { name: "Run", exact: true });
    const review = page.getByRole("button", { name: "Review script permission", exact: true });
    const prompt = page.getByRole("dialog", { name: "Allow scripts for this bundle?" });
    await run.click();
    await expect(prompt).toContainText(webPermissionLifetime);
    await prompt.getByRole("button", { name: decision === "allow" ? "Allow scripts" : "Keep Inspect" }).click();
    await expect(prompt).toHaveCount(0);

    await openScriptDemo(page);
    await run.click();
    if (decision === "allow") await expect(run).toHaveAttribute("aria-pressed", "true");
    else await expect(review).toBeVisible();
    await expect(prompt).toHaveCount(0);
    expect(await readWebPermissionKeys(page)).toEqual([[], []]);

    const newTab = await context.newPage();
    try {
      await newTab.goto("/");
      await openScriptDemo(newTab);
      await newTab.getByRole("button", { name: "Run", exact: true }).click();
      await expect(newTab.getByRole("dialog", { name: "Allow scripts for this bundle?" }))
        .toContainText(webPermissionLifetime);
    } finally {
      await newTab.close();
    }

    await page.reload();
    await openScriptDemo(page);
    await run.click();
    await expect(prompt).toBeVisible();
  });
}

test("web script permission ignores stale allow and deny entries for the exact module hash", async ({ page }) => {
  await openScriptDemo(page);
  await page.evaluate((prefix) => {
    const subtle = globalThis.crypto.subtle;
    const digest = subtle.digest.bind(subtle);
    // Seed both stores with the real production hash, before the permission store can read it.
    subtle.digest = async (algorithm, bytes) => {
      const result = await digest(algorithm, bytes);
      const hex = Array.from(new Uint8Array(result), (byte) => byte.toString(16).padStart(2, "0")).join("");
      globalThis.localStorage.setItem(prefix + hex, "allow");
      globalThis.sessionStorage.setItem(prefix + hex, "deny");
      return result;
    };
  }, permissionKeyPrefix);

  const run = page.getByRole("button", { name: "Run", exact: true });
  await run.click();
  await expect(page.getByRole("dialog", { name: "Allow scripts for this bundle?" })).toBeVisible();
  const [local, session] = await readWebPermissionKeys(page);
  expect(local).toEqual([[expect.stringMatching(/^deifinu:script-trust:v1:[0-9a-f]{64}$/), "allow"]]);
  expect(session).toEqual([[local[0][0], "deny"]]);
  await expect(run).toHaveAttribute("aria-pressed", "false");
});

test("changing a script module requests permission again on the same page", async ({ page }, testInfo) => {
  const changedFolder = testInfo.outputPath("changed-script-demo");
  await cp(demoFolder, changedFolder, { recursive: true });
  await appendFile(join(changedFolder, "source", "Simulator", "Screens", "Main.screen.VirtualEventModule.hmi.js"),
    "\n// Changed script module for the permission test.\n");

  await openScriptDemo(page);
  await allowScriptDemo(page);
  await openScriptDemo(page, changedFolder);
  const run = page.getByRole("button", { name: "Run", exact: true });
  await run.click();
  await expect(page.getByRole("dialog", { name: "Allow scripts for this bundle?" })).toContainText(webPermissionLifetime);
  await expect(run).toHaveAttribute("aria-pressed", "false");
});

test("a rectangle receives a physical click, focus changes and keyboard input once through the approved worker", async ({ page }, testInfo) => {
  const folder = testInfo.outputPath("rectangle-events");
  await cp(demoFolder, folder, { recursive: true });
  const mainPath = join(folder, "screens", "Main.json");
  const screen = JSON.parse(await readFile(mainPath, "utf8"));
  const rectangle = screen.root.children.find((item) => item.id === "trace");
  rectangle.objectType = "HmiRectangle";
  rectangle.properties.EventHandlers = Object.fromEntries(
    ["Activated", "Tapped", "KeyDown", "Deactivated"].map((event) => [event, {
      ObjectType: "HmiScriptEventHandler", EventName: event, Type: "Script", Script: `VirtualEventModule.Rect_On${event}`,
    }]),
  );
  await writeFile(mainPath, JSON.stringify(screen));
  await appendFile(join(folder, "source", "Simulator", "Screens", "Main.screen.VirtualEventModule.hmi.js"), `
export function Rect_OnActivated(item) { HMIRuntime.Trace("activate " + item.Name); }
export function Rect_OnTapped(item, x, y, modifiers, trigger) { HMIRuntime.Trace("tap " + trigger); }
export function Rect_OnKeyDown(item, keyCode, modifiers) { HMIRuntime.Trace("key " + keyCode); }
export function Rect_OnDeactivated(item) { HMIRuntime.Trace("leave " + item.Name); }
`);
  await openScriptDemo(page, folder);
  const box = page.locator('[data-render-item="trace"][data-render-kind="rectangle"]');
  await box.click();
  await expect(page.locator("[data-trace-entry]")).toHaveCount(0);
  await allowScriptDemo(page);
  await box.click();
  await expect(box).toBeFocused();
  await page.keyboard.press("a");
  await page.locator('[data-render-item="setpoint"] input').focus();
  await page.locator("summary").filter({ hasText: /^Trace \(4\)$/ }).click();
  const entries = page.locator("[data-trace-entry]");
  await expect(entries).toHaveCount(4);
  for (const message of ["activate Trace", "tap 16", "key 65", "leave Trace"]) {
    await expect(entries.filter({ hasText: message })).toHaveCount(1);
  }
});

test("Tab keeps a clicked grouped rectangle active until a circle is tapped", async ({ page }, testInfo) => {
  const folder = testInfo.outputPath("grouped-keyboard");
  await cp(demoFolder, folder, { recursive: true });
  const mainPath = join(folder, "screens", "Main.json");
  const screen = JSON.parse(await readFile(mainPath, "utf8"));
  const handlers = (name, events) => Object.fromEntries(events.map((event) => [event, {
    ObjectType: "HmiScriptEventHandler", EventName: event, Type: "Script", Script: `VirtualEventModule.${name}_On${event}`,
  }]));
  // Replace one demo row. Like the PC capture, neither shape declares a tab index.
  const children = screen.root.children;
  const row = children.findIndex((item) => item.id === "gap");
  const pad = {
    ...children[row], id: "pad", name: "Pad", objectType: "HmiRectangle",
    properties: {
      Left: 0, Top: 0, Width: 183, Height: 48,
      EventHandlers: handlers("Pad", ["Activated", "Tapped", "KeyDown", "KeyUp", "Deactivated"]),
    },
  };
  const lamp = {
    ...children[row + 1], id: "lamp", name: "Lamp", objectType: "HmiCircle",
    geometry: { kind: "ellipse", x: 379, y: 102, width: 48, height: 48, points: null },
    properties: { CenterX: 379, CenterY: 24, Radius: 24, EventHandlers: handlers("Lamp", ["Tapped"]) },
  };
  children.splice(row, 2, {
    ...pad, id: "pair", name: "Pair", kind: "group", objectType: "HmiGroup",
    geometry: { ...pad.geometry, width: 403 }, properties: { Left: 24, Top: 102, Width: 403, Height: 48 },
    children: [pad, lamp],
  });
  await writeFile(mainPath, JSON.stringify(screen));
  await appendFile(join(folder, "source", "Simulator", "Screens", "Main.screen.VirtualEventModule.hmi.js"), `
export function Pad_OnActivated(item) { HMIRuntime.Trace(item.Name + " activated"); }
export function Pad_OnTapped(item, x, y, modifiers, trigger) { HMIRuntime.Trace(item.Name + " tapped"); }
export function Pad_OnKeyDown(item, keyCode, modifiers) { HMIRuntime.Trace(item.Name + " down " + keyCode); }
export function Pad_OnKeyUp(item, keyCode, modifiers) { HMIRuntime.Trace(item.Name + " up " + keyCode); }
export function Pad_OnDeactivated(item) { HMIRuntime.Trace(item.Name + " deactivated"); }
export function Lamp_OnTapped(item, x, y, modifiers, trigger) { HMIRuntime.Trace(item.Name + " tapped"); }
`);
  await openScriptDemo(page, folder);
  await allowScriptDemo(page);
  const group = page.locator('[data-render-item="pair"]');
  const rectangle = group.locator('[data-render-kind="rectangle"]');
  const trace = page.locator("summary").filter({ hasText: /^Trace \(/ });
  await trace.click();
  const messages = page.locator("[data-trace-entry] td:last-child");
  const bounds = await group.boundingBox();
  await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await expect(trace).toHaveText("Trace (0)");
  await rectangle.click();
  await expect(rectangle).toBeFocused();
  await page.keyboard.press("a");
  const initial = ["Pad activated", "Pad tapped", "Pad down 65", "Pad up 65"];
  await expect(messages).toHaveText(initial);
  await page.keyboard.press("Tab");
  await page.keyboard.press("c");
  const afterTab = [...initial, "Pad down 67", "Pad up 67"];
  await expect(messages).toHaveText(afterTab);
  await expect(rectangle).toBeFocused();
  const circle = group.locator('[data-render-kind="circle"]');
  await circle.click();
  await expect(messages).toHaveText([...afterTab, "Pad deactivated", "Lamp tapped"]);
  // Tapped alone doesn't make a keyboard interaction. Keep ordinary Tab traversal.
  await expect(circle).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(circle).not.toBeFocused();
  await rectangle.click();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Tab");
  await expect(circle).toBeFocused();
});

test("the selected control accepts typed command stimuli only in approved Run mode", async ({ page }, testInfo) => {
  const folder = testInfo.outputPath("alarm-events");
  await cp(demoFolder, folder, { recursive: true });
  const mainPath = join(folder, "screens", "Main.json");
  const screen = JSON.parse(await readFile(mainPath, "utf8"));
  const control = screen.root.children.find((item) => item.id === "trace");
  control.objectType = "HmiAlarmControl";
  control.properties.EventHandlers = {
    CommandFired: {
      ObjectType: "HmiScriptEventHandler", EventName: "CommandFired", Type: "Script", Script: "VirtualEventModule.Alarm_OnCommandFired",
    },
  };
  await writeFile(mainPath, JSON.stringify(screen));
  await appendFile(join(folder, "source", "Simulator", "Screens", "Main.screen.VirtualEventModule.hmi.js"), `
export function Alarm_OnCommandFired(item, commandId, custom) {
  if (commandId === -34 && custom === true) HMIRuntime.Trace("Command delivered to " + item.Name);
}
`);
  await openScriptDemo(page, folder);
  await page.locator('[data-render-item="trace"]').click();
  const input = page.getByRole("group", { name: "Simulate control event for Trace" });
  await expect(input).toHaveCount(0);
  await allowScriptDemo(page);
  const send = input.getByRole("button", { name: "Simulate event" });
  await expect(send).toBeDisabled();
  await input.getByLabel("Command ID (DInt)").fill("-34");
  await input.getByLabel("Custom command").check();
  await send.click();
  await page.locator("summary").filter({ hasText: /^Trace \(1\)$/ }).click();
  await expect(page.locator("[data-trace-entry]")).toHaveText(/Command delivered to Trace/);
  await page.getByRole("button", { name: "Inspect", exact: true }).click();
  await expect(input).toHaveCount(0);
});

test("the user-visible watchdog disables the looping handler and restarts the script worker", async ({ page }) => {
  const hold = await openScriptDemo(page);
  await allowScriptDemo(page);
  await page.locator('[data-render-item="loop"]').click();
  const badge = page.locator('[data-render-item="loop"] [data-script-badge="stopped"]');
  await expect(badge).toBeVisible();
  await badge.click();
  await expect(page.locator("[data-script-problem]").filter({ hasText: /time limit|timed out|watchdog/i })).toBeVisible();
  await expect(page.getByRole("button", { name: "Run", exact: true })).toBeEnabled();
  await page.locator("summary").filter({ hasText: /^Write log/ }).click();
  await hold.click();
  await expect(page.getByRole("row").filter({ hasText: /Pressed.*true.*false.*Script.*Hold_OnUp/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Run", exact: true })).toHaveAttribute("aria-pressed", "true");
});

test("problem badges open the matching diagnostic and Trace preserves the script name and severity", async ({ page }) => {
  await openScriptDemo(page);
  const gap = page.locator('[data-render-item="gap"]');
  const warning = gap.locator('[data-script-badge="warning"]');
  await expect(warning).toBeVisible();
  await warning.click();
  await expect(page.locator('[data-script-problem][data-severity="warning"]')
    .filter({ hasText: "ChangeScreenNext" })).toBeVisible();

  await allowScriptDemo(page);
  await gap.click();
  const stopped = gap.locator('[data-script-badge="stopped"]');
  await expect(stopped).toBeVisible();
  await stopped.click();
  await expect(page.locator('[data-script-problem][data-severity="error"]')
    .filter({ hasText: "ChangeScreenNext" })).toBeVisible();

  await page.locator('[data-render-item="trace"]').click();
  const trace = page.locator("summary").filter({ hasText: /^Trace \(1\)$/ });
  await expect(trace).toBeVisible();
  await trace.click();
  await expect(page.locator("[data-trace-entry]").filter({ hasText: /Trace_OnDown.*Warning.*Synthetic trace message/ })).toBeVisible();
});

test("worker continuations and resumed timers retain their originating script and write source", async ({ page }) => {
  const result = await page.evaluate(() => globalThis.deifinuScriptProbe.runContinuationProbe());
  expect(result.resumed).toMatchObject({
    origin: { kind: "continuation", source: "script", exportName: "resume" },
    report: { ok: true, effects: { writes: [{ path: "Counter", previousValue: 0, value: 2 }] } },
  });
  expect(result.ranWhilePaused).toBe(false);
  expect(result.timer).toMatchObject({
    origin: { kind: "timer", source: "timer", exportName: "schedule" },
    report: { ok: true, effects: { writes: [{ path: "Counter", previousValue: 2, value: 5 }] } },
  });
});

test("tag writes settle after the first handler, await continuations, and timer callbacks", async ({ page }) => {
  const result = await page.evaluate(() => globalThis.deifinuScriptProbe.runWriteTimingProbe());
  expect(result.firstCall).toMatchObject({
    ok: true, value: { duringModule: 0, before: 0, immediate: 0 },
    effects: { writes: [
      { path: "Counter", previousValue: 0, value: 1 },
      { path: "Counter", previousValue: 1, value: 2 },
    ] },
  });
  expect(result.beforeAwait).toMatchObject({
    ok: true,
    effects: {
      writes: [{ path: "Counter", previousValue: 2, value: 3 }],
      traces: [{ message: "Before await: 2" }],
    },
  });
  expect(result.afterAwait).toMatchObject({
    ok: true,
    effects: {
      writes: [{ path: "Counter", previousValue: 3, value: 4 }],
      traces: [{ message: "After await: 3" }, { message: "After continuation write: 3" }],
    },
  });
  expect(result.scheduled).toMatchObject({
    ok: true, value: 4,
    effects: { writes: [{ path: "Counter", previousValue: 4, value: 5 }] },
  });
  expect(result.fired).toMatchObject({
    ok: true, value: { before: 5, immediate: 5 },
    effects: { writes: [{ path: "Counter", previousValue: 5, value: 6 }] },
  });
  expect(result.settled).toMatchObject({ ok: true, value: 6 });
});

test("a failed continuation commit restarts the worker from the host tag values", async ({ page }) => {
  const result = await page.evaluate(() => globalThis.deifinuScriptProbe.runCommitFailureProbe());
  expect(result.stopped).toMatchObject({ origin: { kind: "continuation", exportName: "failCommit" } });
  expect(result.workerCount).toBe(2);
  expect(result.valueAfterFailure).toBe(3);
  expect(result.trace).toEqual(["Recovered value: 3"]);
});

test("dropping a faceplate placement cancels its timer and preserves the shared type context", async ({ page }) => {
  const result = await page.evaluate(() => globalThis.deifinuScriptProbe.runFaceplatePlacementProbe());
  expect(result.alpha).toMatchObject({ ok: true, value: { count: 1, caption: "First" } });
  expect(result.beta).toMatchObject({ ok: true, value: { count: 2, caption: "Second" } });
  expect(result.wrongScope).toContain("Faceplate placement scope changed");
  expect(result.survivingTimer).toMatchObject({
    origin: { kind: "timer", placementId: "placement-b", scope: "scope-b", exportName: "arm" },
    report: { ok: true, value: "Second", effects: { writes: [
      { path: "PanelValue", ref: { scope: "", path: "Beta" }, previousValue: 5, value: 7 },
    ] } },
  });
  expect(result.survivingContext).toMatchObject({ ok: true, value: { count: 2, caption: "Second" } });
});

test("Loaded and InputFinished update unbound items with the typed value", async ({ page }) => {
  await openScriptDemo(page);
  const hint = page.locator('[data-render-item="hint"]');
  const readout = page.locator('[data-render-item="readout"]');
  await expect(hint).toBeVisible();
  await expect(readout).toHaveText("Waiting for Run");
  await allowScriptDemo(page);
  await expect(readout).toHaveText("Ready for input");

  const field = page.getByRole("textbox", { name: "Setpoint", exact: true });
  await expect(field).toHaveValue("4");
  await field.fill("19");
  await field.press("Enter");
  await expect(readout).toHaveText("19 accepted");
  await expect(hint).toBeHidden();

  await page.getByRole("button", { name: "Inspect", exact: true }).click();
  await expect(page.getByRole("button", { name: "Inspect", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(hint).toBeHidden();
  await page.getByRole("button", { name: "Hint Hidden", exact: true }).click();
  await expect(page.getByRole("term").filter({ hasText: "Visible · Set by script" })).toBeVisible();

  await page.getByRole("button", { name: "Reset to start values" }).click();
  await expect(hint).toBeVisible();
  await expect(readout).toHaveText("Waiting for Run");
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(readout).toHaveText("Ready for input");
});

test("cyclic scripts update their property and tag triggers receive the changed value", async ({ page }) => {
  await openScriptDemo(page);
  const clock = page.locator('[data-render-item="clock"]');
  const readout = page.locator('[data-render-item="readout"]');
  await expect(clock).toHaveText("Clock stopped");
  await allowScriptDemo(page);
  await expect(clock).toHaveText(/^\d{2}:\d{2}:\d{2}$/);
  const firstTick = await clock.textContent();
  await expect(clock).not.toHaveText(firstTick);

  const field = page.getByRole("textbox", { name: "Setpoint", exact: true });
  await field.fill("27");
  await field.press("Enter");
  await expect(readout).toHaveText("27 accepted");
  await page.locator("summary").filter({ hasText: /^Write log/ }).click();
  await expect(page.getByRole("row").filter({ hasText: /LastSetpoint.*0.*27.*Script.*RecordSetpoint/ })).toBeVisible();
  await expect(readout).toHaveText("27 accepted");
});

test("pop-ups keep their contexts through root navigation and can be inspected and closed", async ({ page }) => {
  await openScriptDemo(page);
  await allowScriptDemo(page);
  const open = page.locator('[data-render-item="open-popup"]');
  const popup = page.getByRole("region", { name: "Details panel" });
  await open.click();
  await expect(popup.locator('[data-render-item="details-status"]')).toHaveText("Details ready");
  await open.click();
  await expect(popup).toHaveCount(0);
  await open.click();
  await expect(popup).toBeVisible();

  await page.locator('[data-render-item="next-screen"]').click();
  const back = page.locator('[data-render-item="back-screen"]');
  await expect(back).toBeVisible();
  await expect(back).toBeFocused();
  await expect(popup.locator('[data-render-item="details-status"]')).toHaveText("Details ready");
  await page.getByRole("button", { name: "Inspect", exact: true }).click();
  await expect(page.getByRole("button", { name: "Inspect", exact: true })).toHaveAttribute("aria-pressed", "true");
  const finish = popup.locator('[data-render-item="close-details"]');
  await finish.click();
  await expect(page.getByRole("button", { name: "Close details", exact: true })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "Run", exact: true }).click();
  await expect(page.getByRole("button", { name: "Run", exact: true })).toHaveAttribute("aria-pressed", "true");
  await finish.click();
  await expect(popup).toHaveCount(0);
  await page.locator("summary").filter({ hasText: /^Write log/ }).click();
  await expect(page.getByRole("row").filter({ hasText: /PopupWrites.*0.*1.*Script/ })).toBeVisible();
  await back.click();
  await expect(open).toBeVisible();
});

test("a window script navigates its sibling and a focus call selects the native input", async ({ page }) => {
  await openScriptDemo(page);
  await allowScriptDemo(page);
  await page.locator('[data-render-item="focus-input"]').click();
  await expect(page.getByRole("textbox", { name: "Setpoint", exact: true })).toBeFocused();

  const controls = page.locator('[data-render-item="controls-window"]');
  const display = page.locator('[data-render-item="display-window"]');
  await expect(display.locator('[data-render-item*="close-details"]')).toHaveCount(0);
  await controls.locator('[data-render-item*="switch-display"]').click();
  await expect(display.locator('[data-render-item*="details-status"]')).toHaveText("Details ready");
  await expect(controls.locator('[data-render-item*="switch-display"]')).toBeVisible();
});

test("two faceplates share module state and write only their own upstream tags", async ({ page }) => {
  await openScriptDemo(page);
  await allowScriptDemo(page);
  const left = page.locator('[data-render-item="toggle-left"] [data-render-kind="button"]');
  const right = page.locator('[data-render-item="toggle-right"] [data-render-kind="button"]');
  await page.locator("summary").filter({ hasText: /^Write log/ }).click();
  await left.click();
  await expect(page.getByRole("row").filter({ hasText: /LeftBits.*0.*1.*Script.*Toggle_OnDown/ })).toBeVisible();
  await expect(page.getByRole("row").filter({ hasText: /RightBits/ })).toHaveCount(0);
  await right.click();
  await expect(page.getByRole("row").filter({ hasText: /RightBits.*0.*1.*Script.*Toggle_OnDown/ })).toBeVisible();
  await left.click();
  await expect(page.getByRole("row").filter({ hasText: /LeftBits.*1.*0.*Script.*Toggle_OnDown/ })).toBeVisible();

  await page.locator("summary").filter({ hasText: /^Trace \(3\)$/ }).click();
  const rows = page.locator("[data-trace-entry]");
  await expect(rows).toHaveCount(3);
  for (const count of [1, 2, 3]) await expect(rows.filter({ hasText: `Faceplate toggles: ${count}` })).toBeVisible();
});

test("simulated roles gate writes and unavailable file access lets the caller continue", async ({ page }) => {
  await openScriptDemo(page);
  const editor = page.getByRole("dialog", { name: "Simulated user" });
  await page.getByRole("button", { name: "Edit simulated user" }).click();
  await editor.getByRole("textbox", { name: "User name" }).fill("Operator");
  await expect(editor.getByRole("checkbox", { name: "Can operate" })).not.toBeChecked();
  await editor.getByRole("button", { name: "Apply user" }).click();
  await allowScriptDemo(page);

  const guarded = page.locator('[data-render-item="guarded"]');
  await guarded.click();
  await page.locator('[data-render-item="not-simulated"]').click();
  await page.locator("summary").filter({ hasText: /^Trace \(1\)$/ }).click();
  const trace = page.locator("[data-trace-entry]");
  await expect(trace.filter({ hasText: "Simulator continued" })).toBeVisible();
  await page.locator("summary").filter({ hasText: /^Write log/ }).click();
  const guardedWrites = page.getByRole("row").filter({ hasText: /GuardedAllowed/ });
  await expect(guardedWrites).toHaveCount(0);

  await page.locator('[data-render-item="login"]').click();
  await expect(editor).toBeVisible();
  await editor.getByRole("checkbox", { name: "Can operate" }).check();
  await editor.getByRole("button", { name: "Apply user" }).click();
  await guarded.click();
  await expect(guardedWrites.filter({ hasText: /false.*true.*Script/ })).toBeVisible();
  await page.locator('[data-render-item="logoff"]').click();
  await expect(page.getByText("Logged out", { exact: true })).toBeVisible();
  await expect(trace.filter({ hasText: /Unexpected file success|Unexpected file failure/ })).toHaveCount(0);

  await page.locator("summary").filter({ hasText: /^Problems/ }).click();
  await expect(page.locator('[data-script-problem][data-severity="info"]').filter({ hasText: /FileSystem\.ReadFile.*not simulated/i }))
    .toBeVisible();
});
