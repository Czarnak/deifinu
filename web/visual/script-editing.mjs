// From the repo root, after building web/dist. See script-editing.md for the desktop launcher.
/* global document, window, requestAnimationFrame, KeyboardEvent */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { parseArgs, promisify } from "node:util";
import { chromium } from "playwright";
import { preview } from "vite";
import { scriptPolicy } from "../src/scripts/scriptPolicy.ts";
import { archiveFixture, makeFixture, projectName, readArchive, scripts, source, writeFixture } from "./script-editing-fixture.mjs";

const { values } = parseArgs({ options: {
  desktop: { type: "string" }, app: { type: "string" }, scratch: { type: "string" },
  output: { type: "string" }, theme: { type: "string" },
} });
const desktop = Boolean(values.desktop);
const themes = values.theme ? [values.theme] : ["light", "dark"];
assert(themes.every(theme => ["light", "dark"].includes(theme)));
if (desktop) {
  assert.match(values.desktop, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(values.app, /^\d+$/);
  assert.equal(dirname(values.scratch), resolve(tmpdir()));
  assert.match(basename(values.scratch), /^deifinu-lab-[A-Za-z0-9._-]+$/);
}
const output = resolve(values.output ?? "web/visual/test-results/script-editing");
const host = desktop ? "webview2" : "chromium";
const fixture = await makeFixture();
const archive = resolve(output, "Script-editing.deifinu.zip");
const eventBody = "module_MotorControl.drive1(); // event check";
const propertyBody = "return true; // visibility check";
const createdBody = "export function readSpeed() { return 1440; }";
const button = (scope, name) => scope.getByRole("button", { name, exact: typeof name === "string" });
const textbox = (scope, name) => scope.getByRole("textbox", { name, exact: true });
const select = (scope, name, value) => scope.getByRole("combobox", { name, exact: true }).selectOption(value);
const frames = page => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));

async function nativeDialog(folder, check) {
  await promisify(execFile)("powershell.exe", ["-NoProfile", "-File", resolve("web/visual/select-workspace-fixture.ps1"),
    "-AppId", values.app, "-Fixture", folder, "-Check", check], { timeout: 25000, windowsHide: true });
}

async function openProject(page, folder) {
  if (desktop) {
    await writeFixture(fixture, folder);
    await Promise.all([
      nativeDialog(folder, "open"),
      button(page, "Open project").click(),
    ]);
  } else {
    const chooser = page.waitForEvent("filechooser");
    await button(page, "Open project ZIP").click();
    await (await chooser).setFiles(archive);
  }
  await page.getByRole("heading", { name: projectName, exact: true }).waitFor();
}

async function editObject(page, name) {
  await page.getByRole("tab", { name: "Screens & Objects" }).click();
  await button(page.getByRole("list", { name: "Objects" }), name).click();
  await page.getByRole("tab", { name: "Events", exact: true }).click();
}

async function insert(page, editor, text, key = "Control+a") {
  await editor.press(key);
  await page.keyboard.insertText(text);
  await editor.filter({ hasText: text }).waitFor();
}

async function localEdits(page, folder, shot, mark) {
  await editObject(page, "Start");
  await select(page, "Event", "Tapped");
  const editor = textbox(page, "Event JavaScript");
  const pendingImport = "Remove MotorControl import";
  const expand = button(page, "Expand event script");
  const dialog = page.getByRole("dialog");
  const canvas = page.locator(".project-canvas__pixels");
  await frames(page);
  const appliedCanvas = await canvas.innerHTML();
  await select(page, "Import global script", "MotorControl");
  await insert(page, editor, eventBody);
  // Dispatch keyboard events without reading or changing the Windows clipboard.
  await editor.evaluate(el => {
    for (const key of ["c", "v"]) {
      el.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey: true, composed: true, cancelable: true, bubbles: true }));
    }
  });
  await frames(page);
  assert.equal(await canvas.innerHTML(), appliedCanvas, "Typing or editor shortcuts changed the canvas");
  await select(page, "Action", "changeScreen");
  await select(page, "Destination screen", "Overview");
  if (!desktop) {
    const dismiss = page.waitForEvent("dialog").then(async action => {
      await action.dismiss();
      assert.match(action.message(), /unapplied JavaScript/i);
    });
    await button(page, "Apply event").click();
    await dismiss;
  }
  await select(page, "Action", "script");
  await button(page, pendingImport).waitFor();
  await editor.filter({ hasText: eventBody }).waitFor();
  assert.equal(await page.locator(".project-unsaved").count(), 0, "Typing must not apply a project change");
  await shot("compact");
  mark("action switches preserve JavaScript and imports");

  await expand.click();
  const expanded = textbox(dialog, "Event JavaScript");
  await button(dialog, pendingImport).waitFor();
  if (desktop) {
    await expanded.focus();
    await nativeDialog(folder, "draft");
    await expanded.filter({ hasText: eventBody }).waitFor();
    await button(dialog, pendingImport).waitFor();
    assert(await expanded.isEditable());
    assert(await expanded.evaluate(el => el.getRootNode().activeElement === el), "Editor focus lost after cancelling native close");
    mark("draft-only native close warns, identifies the script and returns to the editor");
  }
  await expanded.press("Control+f");
  await dialog.locator(".cm-search").waitFor();
  await page.keyboard.press("Escape");
  await dialog.locator(".cm-search").waitFor({ state: "hidden" });
  await expanded.press("Control+h");
  await dialog.locator('.cm-search input[name="replace"]').waitFor();
  await page.keyboard.press("Escape");
  await expanded.press("Control+/");
  await expanded.filter({ hasText: "// " + eventBody }).waitFor();
  await expanded.press("Control+/");
  assert.equal((await expanded.innerText()).trim(), eventBody);
  await shot("expanded-event");
  const initial = await dialog.boundingBox();
  await page.mouse.move(initial.x + initial.width - 4, initial.y + initial.height - 4);
  await page.mouse.down();
  await page.mouse.move(initial.x + initial.width - 125, initial.y + initial.height - 90, { steps: 4 });
  await page.mouse.up();
  await frames(page);
  const resized = await dialog.boundingBox();
  assert(resized.width < initial.width && resized.height < initial.height, "Dialog did not resize");
  await button(dialog, pendingImport).waitFor();
  await expanded.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await frames(page);
  assert(await expand.evaluate(el => document.activeElement === el), "Focus should return to Expand");
  mark("shortcut isolation, search, comment, resize, collapse and focus");

  await expand.press("Enter");
  await page.setViewportSize({ width: 960, height: 780 });
  await expanded.filter({ hasText: eventBody }).waitFor();
  await page.setViewportSize({ width: 959, height: 780 });
  await button(dialog, pendingImport).waitFor();
  await shot("narrow");
  await expanded.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  const drafts = button(page, /^Script drafts/);
  await drafts.waitFor();
  await frames(page);
  assert(await drafts.evaluate(el => document.activeElement === el), "Need a surviving focus target");
  await drafts.press("Enter");
  await button(dialog.getByRole("listitem").filter({ hasText: "Tapped" }), "Edit").press("Enter");
  await button(dialog, pendingImport).waitFor();
  await page.setViewportSize({ width: 1360, height: 840 });
  await expanded.filter({ hasText: eventBody }).waitFor();
  await expanded.press("Control+Enter");
  await dialog.getByText("Applied to project.", { exact: true }).waitFor();
  assert.equal(await button(dialog, pendingImport).count(), 0, "Successful Apply should clear submitted imports");
  await button(dialog, "Collapse").click();
  mark("960 to 959 to 1360, keyboard recovery, event Apply");

  await editObject(page, "Pump");
  await select(page, "Script property", "Visible");
  await button(page, "Expand property script").click();
  const property = textbox(dialog, "Property JavaScript");
  await insert(page, property, "return (");
  await dialog.getByText("Syntax error", { exact: true }).waitFor();
  assert(await button(dialog, "Apply property script").isDisabled());
  await insert(page, property, propertyBody);
  await button(dialog, "Apply property script").click();
  await dialog.getByText("Applied to project.", { exact: true }).waitFor();
  await property.filter({ hasText: propertyBody }).waitFor();
  await shot("expanded-property");
  await button(dialog, "Collapse").click();
  mark("property validation, Apply and visible source");
}

function moduleButton(page, name) {
  return button(page.getByRole("navigation", { name: "Global script modules" }), new RegExp("^" + name + ","));
}

async function globals(page, shot, mark) {
  await button(page, "Global scripts").click();
  const editor = textbox(page, "JavaScript module");
  const motor = moduleButton(page, "MotorControl");
  const caller = moduleButton(page, "ProcessControl");
  const third = moduleButton(page, "Diagnostics");
  await motor.click();
  await insert(page, editor, " first change", "Control+End");
  await caller.click();
  await insert(page, editor, " second change", "Control+End");
  await editor.press("Shift+ArrowLeft");
  await frames(page);
  const position = () => editor.evaluate(el => ({
    scroll: el.closest(".cm-scroller").scrollTop,
    selection: el.getRootNode().getSelection().toString(),
  }));
  const saved = await position();
  assert(saved.scroll > 0 && saved.selection === "e", JSON.stringify(saved));
  await button(page, "New module").click();
  const name = page.getByLabel("Script name", { exact: true });
  const directory = page.getByLabel("Project directory", { exact: true });
  await name.fill("Diagnostics");
  assert.equal(await directory.inputValue(), scripts.slice(0, -1));
  await insert(page, editor, "export function invalid(");
  await button(page, "Create script").click();
  await page.locator(".project-global-scripts").getByRole("alert").waitFor();
  await editor.filter({ hasText: "export function invalid(" }).waitFor();
  await insert(page, editor, createdBody);
  await shot("new-module");
  mark("failed Create retains code and metadata");

  await motor.click();
  await editor.filter({ hasText: "first change" }).waitFor();
  await button(page, "Apply script").click();
  await page.locator(".project-global-scripts").getByText("Applied to project.", { exact: false }).waitFor();
  await caller.click();
  await editor.filter({ hasText: "second change" }).waitFor();
  await editor.focus();
  await frames(page);
  const restored = await position();
  assert.equal(restored.selection, saved.selection, "Selection should survive another module's Apply");
  assert(Math.abs(restored.scroll - saved.scroll) < 40, "Lost scroll position " + JSON.stringify({ saved, restored }));
  await editor.press("Control+z");
  await editor.filter({ hasText: "second change" }).waitFor({ state: "hidden" });
  await editor.press("Control+y");
  await editor.filter({ hasText: "second change" }).waitFor();
  await shot("global");
  await third.click();
  assert.equal(await name.inputValue(), "Diagnostics");
  assert.equal(await directory.inputValue(), scripts.slice(0, -1));
  await editor.filter({ hasText: createdBody }).waitFor();
  mark("two related modules and Create retain selection, scroll, history, text and metadata");
  await editor.press("Control+Enter");
  await page.locator(".project-global-scripts").getByText(/Module created\./).waitFor();
  assert.equal(await third.count(), 1);
  assert.equal(await name.count(), 0);
  await caller.click();
  await editor.filter({ hasText: "second change" }).waitFor();
  mark("created identity promoted, only submitted revision applied");
}

async function resolveDrafts(page, folder, shot, mark) {
  const editor = textbox(page, "JavaScript module");
  const dialog = page.getByRole("dialog");
  const save = button(page, desktop ? "Save project" : "Download project ZIP");
  const applyAll = button(dialog, desktop ? /Apply all and save/i : /Apply all and download ZIP/i);
  await editor.press("Control+s");
  await applyAll.waitFor();
  await shot("resolve");
  await button(dialog, "Return to editing").click();
  await dialog.waitFor({ state: "hidden" });
  await button(page, "Close project").click();
  await button(dialog, "Return to editing").click();
  await editor.filter({ hasText: "second change" }).waitFor();
  mark("Ctrl+S and close cancellation preserve unresolved changes");
  if (desktop) {
    await nativeDialog(folder, "mixed");
    await editor.filter({ hasText: "second change" }).waitFor();
    mark("mixed native close distinguishes recovery from memory-only drafts");
    for (const [path, content] of fixture) {
      assert.equal(await readFile(resolve(folder, path), "utf8"), content, "A script edit wrote " + path + " before Save");
    }
    mark("project files untouched before Save");
  }
  await save.click();
  const download = desktop ? undefined : page.waitForEvent("download");
  await applyAll.click();
  await dialog.waitFor({ state: "hidden" });
  let read;
  if (desktop) {
    await page.getByText("Project saved.", { exact: true }).waitFor();
    read = path => readFile(resolve(folder, path), "utf8");
  } else {
    const files = await readArchive(await readFile(await (await download).path()));
    read = path => files.get(path);
  }
  const events = await read(source + ".VirtualEventModule.hmi.js");
  assert(events.includes(eventBody));
  assert.match(events, /import \* as module_MotorControl from "MotorControl";/);
  const triggers = await read(source + ".VirtualTriggerModule.hmi.js");
  assert(triggers.includes(propertyBody));
  const yaml = await read(source + ".hmi.yml");
  assert(yaml.includes("Tapped") && yaml.includes("Visible"));
  assert((await read(scripts + "Diagnostics.hmi.js")).includes(createdBody));
  for (const [name, text] of [["MotorControl", "first change"], ["ProcessControl", "second change"]]) {
    const module = await read(scripts + name + ".hmi.js");
    assert(module.startsWith("\ufeff"), "Lost original BOM");
    assert(module.includes(text), "Missing changes for " + name);
    assert(!/(?<!\r)\n/.test(module), "Unexpected LF-only separator");
  }
  mark(desktop ? "saved native project with source and bindings" : "reopened project ZIP with source and bindings");
}

async function externalChange(page, folder, shot, mark) {
  // Edit only the temporary project created above. Keep focus in CodeMirror while the file changes.
  await moduleButton(page, "MotorControl").click();
  const editor = textbox(page, "JavaScript module");
  await insert(page, editor, " pending local change", "Control+End");
  const file = resolve(folder, scripts + "MotorControl.hmi.js");
  await appendFile(file, " external revision");
  await page.keyboard.press("Control+Enter");
  await page.locator(".project-global-scripts__conflict").waitFor();
  await editor.filter({ hasText: "pending local change" }).waitFor();
  assert(await button(page, "Apply script").isDisabled());
  assert((await readFile(file, "utf8")).endsWith(" external revision"));
  await shot("conflict");
  mark("focused native Apply refused a changed source and retained local text");
}

async function trial(page, theme, last) {
  const label = host + "-" + theme;
  const folder = desktop ? resolve(values.scratch, "s1-" + theme + ".deifinu") : null;
  const report = { host, version: browser.version(), theme, checks: [], errors: [], workers: [], downloads: 0 };
  const mark = check => { report.checks.push(check); console.log(label, check); };
  const shot = name => page.screenshot({ path: resolve(output, label + "-" + name + ".png"), animations: "disabled" });
  const pageError = error => report.errors.push(error.message.slice(0, 500));
  const worker = w => report.workers.push(w.url().split(":")[0]);
  const download = () => report.downloads++;
  page.on("pageerror", pageError);
  page.on("worker", worker);
  page.on("download", download);
  page.setDefaultTimeout(10000);
  try {
    if (!desktop) await page.goto("http://127.0.0.1:4861/index.html");
    await page.setViewportSize({ width: 1360, height: 840 });
    if (desktop) {
      await page.waitForFunction(() => document.documentElement.dataset.viewerReady === "true");
      if (theme === themes[0]) await page.locator("#system-check-continue").click();
    } else await button(page, "Screen editor").waitFor();
    assert.equal(await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content"), scriptPolicy);
    assert.equal(await page.locator('meta[name="deifinu-editor-lab"]').count(), 0);
    await page.evaluate(() => { window.editorViolations = []; });
    if (!desktop || theme === themes[0]) {
      await page.evaluate(() => {
        document.addEventListener("securitypolicyviolation", e => {
          window.editorViolations.push(e.effectiveDirective + " " + e.blockedURI.slice(0, 20));
        });
      });
      await button(page, "Screen editor").click();
    }
    if (await page.locator("html").getAttribute("data-theme") !== theme) {
      await button(page, "Switch to " + theme + " theme").click();
      await page.locator('html[data-theme="' + theme + '"]').waitFor();
    }
    await openProject(page, folder);
    mark(desktop ? "native project opened via Windows folder picker" : "portable ZIP project opened");
    await localEdits(page, folder, shot, mark);
    await globals(page, shot, mark);
    await resolveDrafts(page, folder, shot, mark);
    if (desktop && last) await externalChange(page, folder, shot, mark);
    if (desktop && !last) {
      await button(page, "Close project").click();
      await button(page, "Open project").waitFor();
    }
    report.violations = await page.evaluate(() => window.editorViolations);
    assert.deepEqual(report.violations, [], "Content security policy violations");
    assert.deepEqual(report.workers, [], "Editing should not start script workers");
    assert.equal(report.downloads, desktop ? 0 : 1, "Unexpected download");
    assert.deepEqual(report.errors, []);
    mark("production CSP respected, no script workers or unexpected downloads");
  } catch (error) {
    report.errors.push(error.stack?.slice(0, 1800) ?? String(error));
    report.alerts = await page.getByRole("alert").allTextContents().catch(() => []);
    await shot("failure").catch(() => {});
    console.error(label, report.errors, report.alerts);
    process.exitCode = 1;
  } finally {
    page.off("pageerror", pageError);
    page.off("worker", worker);
    page.off("download", download);
    await writeFile(resolve(output, label + ".json"), JSON.stringify(report, null, 2));
  }
  return !report.errors.length;
}

await mkdir(output, { recursive: true });
if (!desktop) await writeFile(archive, await archiveFixture(fixture));
const browser = desktop ? await chromium.connectOverCDP(values.desktop, { noDefaults: true }) : await chromium.launch();
let server;
try {
  let native;
  if (desktop) {
    const pages = browser.contexts().flatMap(c => c.pages());
    assert.equal(pages.length, 1, "Expected a single isolated WebView2");
    native = pages[0];
    await native.waitForURL("https://app.deifinu.local/index.html");
    assert(await native.evaluate(() => Boolean(window.chrome?.webview?.postMessage)));
  } else server = await preview({ root: resolve("web"), preview: { host: "127.0.0.1", port: 4861, strictPort: true } });
  for (const theme of themes) {
    const page = native ?? await browser.newPage();
    const ok = await trial(page, theme, theme === themes.at(-1));
    if (!desktop) await page.close();
    if (!ok) break;
  }
} finally {
  await server?.close();
  await browser.close();
}
