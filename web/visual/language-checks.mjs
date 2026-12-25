/* global window, document, Element */
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import axe from "axe-core";
import { readArchive, scripts, source } from "./script-editing-fixture.mjs";
import { caller, canary, firstName, globalText, otherDevice, typedTag } from "./language-fixture.mjs";
import { globalEditor, keyboardCompletion, moduleEntry, paste, pointAt, problem, settled, showProblems, syntax } from "./language-ui.mjs";

const eventText = "const module_MotorControl = 1;\nscaleSpe";
const eventCall = "module_MotorControl_2.scaleSpeed(720);";
const propertyText = 'return Tags("PumpRunning").Read()';
const newModule = "/** Zażółć gęślą jaźń 💧 */\nexport function inspectDrive() { return 1440; }";

export async function interruptedAssets(browser, base, archive, output, host) {
  const page = await browser.newPage();
  const report = { interrupted: 0 };
  page.setDefaultTimeout(15000);
  try {
    await page.route(/\/assets\/service\.worker-[\w-]+\.js(?:$|\?)/u, route => {
      report.interrupted++;
      return route.abort("internetdisconnected");
    });
    await page.goto(base);
    await page.getByRole("button", { name: "Screen editor" }).click();
    await page.locator('html[data-language-assets="failed"], [data-assets="failed"]').first().waitFor({ state: "attached" });
    assert(report.interrupted > 0, "No intercepted assistance asset");
    await page.locator('input[accept*=".zip"]').setInputFiles(archive);
    await page.getByRole("button", { name: "Global scripts", exact: true }).click();
    await moduleEntry(page, firstName).click();
    const editor = globalEditor(page);
    await editor.press("Control+End");
    await page.keyboard.insertText(" // retained");
    await editor.filter({ hasText: "// retained" }).waitFor();
    await page.locator(".language-status").filter({ hasText: /syntax only|unavailable|reconnect/iu }).first().waitFor();
    await paste(editor, "export function invalid(");
    await editor.press("Control+Enter");
    await syntax(page).first().or(page.getByRole("alert").first()).first().waitFor({ state: "attached" });
    assert.equal(await page.locator(".project-unsaved").count(), 0);
    await editor.filter({ hasText: "export function invalid(" }).waitFor();
    report.draftPreserved = true;
    report.validation = true;
    await page.evaluate(() => {
      const attach = Element.prototype.attachShadow;
      Element.prototype.attachShadow = function (...args) {
        if (this.classList.contains("script-code__host")) {
          Element.prototype.attachShadow = attach;
          throw new Error("Synthetic CodeMirror mount failure");
        }
        return Reflect.apply(attach, this, args);
      };
    });
    await moduleEntry(page, caller).click();
    const plain = page.locator("textarea.script-code__plain");
    await plain.fill("export const fallback = 7;");
    await plain.press("Control+Enter");
    await page.locator(".project-global-scripts").getByText(/Applied to project\./u).waitFor();
    await moduleEntry(page, firstName).click();
    await editor.filter({ hasText: "export function invalid(" }).waitFor();
    report.basicFallback = true;
    report.isolatedInvalidDraft = true;
  } catch (error) {
    report.failure = error.message;
    await page.screenshot({ path: resolve(output, host + "-asset-failure.png") }).catch(() => {});
    throw error;
  } finally {
    await writeFile(resolve(output, host + "-interrupted.json"), JSON.stringify(report, null, 2));
    await page.close();
  }
}

async function accessibility({ page, report }, selector) {
  await page.evaluate(axe.source);
  const result = await page.evaluate(async selector => {
    const { passes, violations } = await window.axe.run(document.querySelector(selector));
    return { passes: passes.length, violations: violations.map(v => ({
      id: v.id, impact: v.impact, nodes: v.nodes.map(n => [n.target, n.failureSummary]),
    })) };
  }, selector);
  (report.accessibility ??= {})[selector] = result;
  assert(result.passes > 0, "No enabled accessibility checks");
}

async function modules(tools) {
  const { page, button, shot, mark, report } = tools;
  await button(page, "Global scripts").click();
  const editor = globalEditor(page);
  await moduleEntry(page, caller).click();
  await editor.filter({ hasText: "motor.scaleSpeed(720)" }).waitFor();
  await settled(page);
  const pos = await pointAt(editor, "scaleSpeed");
  await page.mouse.move(pos.x, pos.y);
  await page.locator(".cm-script-hover").filter({ hasText: canary }).waitFor();
  assert.equal(await page.locator(".cm-script-hover :is(a, img, iframe, script)").count(), 0);
  await shot("jsdoc");
  await page.mouse.click(pos.x, pos.y);
  await page.keyboard.press("F12");
  await editor.filter({ hasText: "export function scaleSpeed" }).waitFor();
  await page.keyboard.press("Alt+ArrowLeft");
  await editor.filter({ hasText: "motor.scaleSpeed(720)" }).waitFor();
  mark("F18 inert JSDoc hover, keyboard definition jump and return");

  await moduleEntry(page, firstName).click();
  await paste(editor, globalText.replace("scaleSpeed", "scaledDrive"));
  await settled(page);
  await moduleEntry(page, caller).click();
  await problem(page, "project.export").first().waitFor({ state: "attached" });
  await showProblems(page);
  await shot("dependent");
  await moduleEntry(page, firstName, otherDevice).click();
  await editor.filter({ hasText: "standbyOnly" }).waitFor();
  await moduleEntry(page, firstName).click();
  await editor.press("Control+z");
  await editor.filter({ hasText: "export function scaleSpeed" }).waitFor();
  await moduleEntry(page, caller).click();
  await settled(page);
  assert.equal(await problem(page, "project.export").count(), 0);
  mark("draft export invalidation, device switching and undo");

  await button(page, "New module").click();
  await page.getByLabel("Script name", { exact: true }).fill("Diagnostics");
  await page.getByLabel("Project directory", { exact: true }).fill(scripts.slice(0, -1));
  await paste(editor, "// @ts-nocheck\nexport const missing = ;");
  await syntax(page).first().waitFor({ state: "attached" });
  assert.equal(await syntax(page).count(), 1, "Duplicate syntax finding");
  await editor.press("Control+Enter");
  await page.getByLabel("Script name", { exact: true }).waitFor();
  assert.equal(await page.locator(".project-unsaved").count(), 0);

  await paste(editor, newModule);
  await editor.press("Control+Enter");
  await page.getByText(/Module created\./u).waitFor();
  assert.equal(await moduleEntry(page, "Diagnostics").count(), 1);
  mark("F14 mandatory syntax, de-duplication, stale validation and Create");
  if (report.theme === "light") await accessibility(tools, ".project-global-scripts");
}

async function events(tools) {
  const { page, button, textbox, editObject, select, mark, shot } = tools;
  await button(page, "Edit screens").click();
  await editObject(page, "Start");
  await select(page, "Event", "Tapped");
  await button(page, "Expand event script").click();
  const dialog = page.locator("dialog.script-dialog--expanded");
  const editor = textbox(dialog, "Event JavaScript");
  const pending = button(dialog, "Remove MotorControl import");
  await paste(editor, eventText);
  await keyboardCompletion(page, editor, "scaleSpeed");
  await pending.waitFor();
  await editor.filter({ hasText: "module_MotorControl_2.scaleSpeed" }).waitFor();
  await editor.press("Control+z");
  await pending.waitFor({ state: "hidden" });
  assert(!(await editor.innerText()).includes("module_MotorControl_2"));
  await editor.press("Control+y");
  await pending.waitFor();
  await editor.press("Control+End");
  await page.keyboard.insertText("(720);");
  await editor.filter({ hasText: eventCall }).waitFor();
  await editor.press("ArrowLeft");
  await editor.press("ArrowLeft");
  await dialog.locator(".cm-script-signature").filter({ hasText: /rpm/iu }).waitFor();
  await shot("signature");
  await editor.press("Control+Enter");
  await dialog.getByText("Applied to project.", { exact: true }).waitFor();
  await pending.waitFor({ state: "hidden" });
  await button(dialog, "Collapse").click();
  mark("F5 fresh import alias, atomic undo and redo, signature help and event Apply");
}

async function property(tools) {
  const { page, button, textbox, editObject, select, mark, shot, report } = tools;
  await editObject(page, "Pump");
  await select(page, "Script property", "Visible");
  await button(page, "Expand property script").click();
  const dialog = page.locator("dialog.script-dialog--expanded");
  const editor = textbox(dialog, "Property JavaScript");
  await paste(editor, 'return Tags("PumpRun")');
  await editor.press("Control+End");
  await editor.press("ArrowLeft");
  await editor.press("ArrowLeft");
  await keyboardCompletion(page, editor, typedTag);
  await editor.filter({ hasText: 'Tags("PumpRunning")' }).waitFor();
  await editor.press("Control+End");
  await page.keyboard.insertText(".Read");
  const issue = problem(dialog, "quality.method").first();
  await issue.waitFor({ state: "attached" });
  await showProblems(dialog);
  await dialog.locator(".cm-lintRange").first().waitFor();
  await dialog.locator(".cm-lint-marker").first().waitFor();
  await issue.click();
  await editor.press("Control+.");
  const fix = dialog.locator(".language-choice").filter({ hasText: "Call Read()" }).first();
  await fix.waitFor();
  assert(!(await editor.innerText()).includes("Read()"), "A fix executed before an explicit action");
  await shot("fixes");
  await fix.press("Enter");
  await editor.filter({ hasText: propertyText }).waitFor();
  await editor.press("Control+z");
  await issue.waitFor({ state: "attached" });
  await editor.press("Control+y");
  await editor.filter({ hasText: propertyText }).waitFor();
  await settled(dialog);
  if (report.theme === "light") await accessibility(tools, "dialog.script-dialog--expanded");
  await editor.press("Control+Enter");
  await dialog.getByText("Applied to project.", { exact: true }).waitFor();
  await button(dialog, "Collapse").click();
  mark("typed tag completion, inline and gutter diagnostics, quick-fix choice, undo and property Apply");
}

async function recovery(tools) {
  const { page, button, mark, report, shot, last } = tools;
  await button(page, "Global scripts").click();
  await moduleEntry(page, firstName).click();
  const editor = globalEditor(page);
  await settled(page);
  await page.evaluate(() => { window.languageProbe.inject = "crash"; });
  await paste(editor, globalText + "\n// crash-check");
  await page.waitForFunction(() => window.languageProbe.injections > 0);
  await settled(page);
  await editor.filter({ hasText: "crash-check" }).waitFor();
  await editor.press("Control+z");
  await editor.filter({ hasText: "crash-check" }).waitFor({ state: "hidden" });
  mark("offline automatic worker recovery with unsaved edits");
  if (last) {
    await page.evaluate(() => {
      window.languageProbe.injections = 0;
      window.languageProbe.inject = "stall";
    });
    await paste(editor, globalText + "\n// stall-check");
    await page.waitForFunction(() => window.languageProbe.injections >= 2, null, { timeout: 35000 });
    await page.locator(".language-status").filter({ hasText: /Syntax only|unavailable/iu }).first()
      .waitFor({ timeout: 35000 });
    await shot("stalled");
    await editor.filter({ hasText: "stall-check" }).waitFor();
    assert.equal(await page.evaluate(() => window.languageProbe.injections), 2, "Unbounded retry loop");
    await page.evaluate(() => { window.languageProbe.inject = ""; });
    const details = page.locator("details.language-health").first();
    if (!await details.evaluate(el => el.open)) await details.locator("summary").click();
    await button(page, "Restart assistance").first().click();
    await settled(page);
    await editor.press("Control+z");
    await editor.filter({ hasText: "stall-check" }).waitFor({ state: "hidden" });
    mark("two stalled attempts, bounded degradation and manual offline restart");
  }
  await editor.press("Control+End");
  await page.keyboard.insertText(" // retained");
  await editor.filter({ hasText: "// retained" }).waitFor();
  await editor.press("Control+Enter");
  await page.locator(".project-global-scripts").getByText(/Applied to project\./u).waitFor();
  await settled(page);
  const original = globalText.replaceAll("\n", "\r\n");
  report.editedSourceBytes = Buffer.byteLength("\ufeff" + original + " // retained");
}

async function checkpoint({ page, button, folder, desktop, fixture, mark }) {
  const download = desktop ? undefined : page.waitForEvent("download");
  await button(page, desktop ? "Save project" : "Download project ZIP").click();
  let read;
  if (desktop) {
    await page.getByText("Project saved.", { exact: true }).waitFor();
    read = path => readFile(resolve(folder, path), "utf8");
  } else {
    const files = await readArchive(await readFile(await (await download).path()));
    read = path => files.get(path);
  }
  for (const [path, original] of fixture) {
    if (path === "bundle.json" || path.startsWith("screens/") || path.startsWith(".editor/") ||
        path === source + ".hmi.yml") continue;
    const expected = path === scripts + firstName + ".hmi.js" ? original + " // retained" : original;
    assert.equal(await read(path), expected, "Unexpected source changes in " + path);
  }
  const events = await read(source + ".VirtualEventModule.hmi.js");
  assert(events.includes(eventCall));
  assert.equal(events.match(/import \* as module_MotorControl_2 from "MotorControl";/gu)?.length, 1);
  assert((await read(source + ".VirtualTriggerModule.hmi.js")).includes(propertyText));
  const created = await read(scripts + "Diagnostics.hmi.js");
  assert.equal(created.match(/End of Global definition area/gu)?.length, 1);
  assert(newModule.split("\n").every(line => created.includes(line)));
  const yaml = await read(source + ".hmi.yml");
  assert(yaml.includes("Tapped") && yaml.includes("Visible"));
  mark("offline project save or ZIP, source fidelity, JSDoc, aliases, bindings and Unicode");
}

async function layouts({ page, shot, report, frames }) {
  // Emulate the effective CSS workspace at common scale factors. Native display
  // magnification and Windows theme settings are intentionally left alone.
  const layouts = [[1366, 768, 1], [1920, 1080, 1.25], [2560, 1440, 1.5], [1920, 1080, 2]];
  report.layouts = [];
  for (const [width, height, scale] of layouts) {
    await page.setViewportSize({ width: Math.round(width / scale), height: Math.round(height / scale) });
    await frames(page);
    const scroll = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    const box = await page.locator(".project-global-scripts .cm-scroller").boundingBox();
    report.layouts.push({ width, height, scale, scroll, box });
    assert(box && box.width > 150 && box.height > 60 && scroll < 3, "Workspace clipped at " + scale);
  }
  if (report.host === "webview2" || report.host === "chromium") {
    await page.emulateMedia({ forcedColors: "active" });
    await shot("forced-colors");
    await page.emulateMedia({ forcedColors: "none" });
  }
  await page.setViewportSize({ width: 1360, height: 840 });
}

export async function languageChecks(tools) {
  await modules(tools);
  await events(tools);
  await property(tools);
  await recovery(tools);
  await layouts(tools);
  await checkpoint(tools);
  const violations = Object.values(tools.report.accessibility ?? {}).flatMap(r => r.violations);
  assert.deepEqual(violations, [], "Inspect the accessibility findings in the report");
}
