/* global window, requestAnimationFrame, devicePixelRatio */
import assert from "node:assert/strict";
import { readdir, stat } from "node:fs/promises";
import { cpus, totalmem, release } from "node:os";
import { caller, firstName, globalText, moduleName, otherDevice, scenarios, typedTag } from "./language-fixture.mjs";
import { completeOptions, globalEditor, moduleEntry, paste, problem, settled, showProblems } from "./language-ui.mjs";
import { scripts } from "./script-editing-fixture.mjs";

function stats(samples) {
  const values = samples.filter(Number.isFinite).sort((a, b) => a - b);
  const p = q => values[Math.ceil(q * values.length) - 1];
  return { count: values.length, p50: p(0.5), p95: p(0.95), max: values.at(-1), missing: samples.length - values.length };
}

async function bundleSizes(site) {
  const dir = (site ? "artifacts/site/app" : "web/dist") + "/assets";
  const assets = {};
  for (const file of (await readdir(dir)).filter(name => name.endsWith(".js"))) {
    assets[file] = (await stat(dir + "/" + file)).size;
  }
  return assets;
}

export async function benchmark({ page, scenario, fixture, button, report, smoke, mark, shot, frames, editObject, select, textbox }) {
  const { tags, modules, drafts } = scenarios[scenario];
  const count = smoke ? 2 : 20;
  const samples = {};
  const memory = {};
  const scriptsInBytes = [...fixture].filter(([path]) => path.endsWith(".hmi.js")).map(([, text]) => Buffer.byteLength(text));
  assert.equal(scriptsInBytes.length, modules);
  report.machine = { cpu: cpus()[0].model, logical: cpus().length, ram: totalmem(), os: release(),
    ...(await page.evaluate(async () => {
      const times = [];
      for (let i = 0; i < 10; i++) times.push(await new Promise(requestAnimationFrame));
      return { refreshHz: Math.round(9000 / (times.at(-1) - times[0])), scale: devicePixelRatio };
    })) };
  report.benchmark = { scenario, tags, modules, drafts, scriptsInBytes: stats(scriptsInBytes), assets: await bundleSizes(report.site),
    count, smoke: Boolean(smoke),
    samples, memory, targets: { frame: 16, warmCompletion: 150, diagnostics: 500, cold: 2000 } };
  const session = ["chromium", "webview2"].includes(report.host) ? await page.context().newCDPSession(page) : null;
  const heap = async name => {
    if (session) memory[name] = (await session.send("Runtime.getHeapUsage")).usedSize;
  };
  const measure = async (group, type, expected, event, action) => {
    await page.evaluate(args => window.languageProbe.arm(...args), [type, expected, event]);
    await action();
    await page.waitForFunction(() => window.languageProbe.sample, null, { timeout: 25000 });
    const sample = await page.evaluate(() => window.languageProbe.sample);
    (samples[group] ??= []).push(sample);
    assert(!sample.timeout, group + " timed out before rendering " + expected);
    return sample;
  };
  const editor = globalEditor(page);
  const openModule = name => moduleEntry(page, name).click();
  const original = name => fixture.get(scripts + name + ".hmi.js").replace(/^\uFEFF/u, "").replaceAll("\r\n", "\n");
  try {
    await heap("projectOpen");
    await measure("cold", "analysis", "export function", "click", () => button(page, "Global scripts").click());
    await heap("firstAnswer");
    mark("first editor and rendered analysis");
    for (let i = 1; i < drafts; i++) {
      const name = moduleName(i);
      await openModule(name);
      await paste(editor, original(name) + "\n// pending " + i);
    }
    await openModule(firstName);
    const query = globalText + '\nTags("PumpRun")';
    await paste(editor, query);
    await editor.press("Control+End");
    await editor.press("ArrowLeft");
    await editor.press("ArrowLeft");
    await settled(page);
    await button(page, "Script drafts (" + drafts + ")").waitFor();
    await heap("draftsOpen");
    let started = performance.now();
    for (let i = 0; i <= count; i++) {
      await measure(i ? "warmCompletion" : "firstCompletion", "complete", typedTag, "complete",
        () => page.keyboard.press("Control+Space"));
      const options = completeOptions(page);
      const results = await options.count();
      assert(results > 0 && results <= 50);
      assert((await options.first().textContent()).includes(typedTag), "Incorrect tag ranking");
      await page.keyboard.press("Escape");
      await options.first().waitFor({ state: "hidden" });
    }
    mark("ranked first and repeated offline completion");
    await paste(editor, globalText + "\nexport const speed = missingSpeed");
    await problem(page, "js.name").first().waitFor({ state: "attached" });
    await showProblems(page);
    await editor.press("Control+End");
    for (let i = 1; i <= count; i++) {
      await measure("diagnostics", "diagnostic", "missingSpeed" + "x".repeat(i), "keydown", () => page.keyboard.press("x"));
    }
    await shot("diagnostics");
    await heap("warm");
    mark("warm typing and last edit to inline diagnostic");
    await paste(editor, globalText + "\n// sustained");
    await editor.press("Control+End");
    for (let i = 1; i <= (smoke ? 4 : 100); i++) {
      await measure("input", "input", "sustained" + "i".repeat(i), "keydown", () => page.keyboard.press("i"));
    }
    report.benchmark.sustainedMs = performance.now() - started;
    await heap("sustained");
    await measure("exportEdit", "analysis", "renamedSpeed", "paste",
      () => paste(editor, globalText.replace("scaleSpeed", "renamedSpeed")));
    started = performance.now();
    await openModule(caller);
    await problem(page, "project.export").first().waitFor({ state: "attached" });
    report.benchmark.callerSwitchAndFindingMs = performance.now() - started;
    if (modules > 2) {
      started = performance.now();
      await moduleEntry(page, firstName, otherDevice).click();
      await editor.filter({ hasText: "standbyOnly" }).waitFor();
      await settled(page);
      report.benchmark.deviceSwitchMs = performance.now() - started;
    }
    await openModule(firstName);
    await page.evaluate(() => { window.languageProbe.inject = "crash"; });
    await measure("workerRecovery", "analysis", "crash-check", "paste", () => paste(editor, globalText + "\n// crash-check"));
    assert(await page.evaluate(() => window.languageProbe.injections > 0));
    for (let i = 0; i < drafts; i++) {
      const name = moduleName(i);
      await openModule(name);
      await editor.filter({ hasText: i === 0 ? "// crash-check" : "// pending " + i }).waitFor();
      await paste(editor, original(name));
    }
    await button(page, "Script drafts (0)").waitFor();
    await button(page, "Edit screens").click();
    await editObject(page, "Start");
    await select(page, "Event", "Tapped");
    await button(page, "Expand event script").click();
    const dialog = page.locator("dialog.script-dialog--expanded");
    const event = textbox(dialog, "Event JavaScript");
    await paste(event, 'Tags("PumpRun")');
    await event.press("Control+End");
    await event.press("ArrowLeft");
    await event.press("ArrowLeft");
    await measure("eventCompletion", "complete", typedTag, "complete", () => page.keyboard.press("Control+Space"));
    await page.keyboard.press("Escape");
    await paste(event, 'Tags("PumpRunning").Read();');
    await measure("eventApply", "apply", "Applied to project.", "click", () => button(dialog, "Apply event").click());
    await button(dialog, "Collapse").click();
    await button(page.locator(".project-studio-bar__right"), "Undo").click();
    await page.locator(".project-unsaved").waitFor({ state: "hidden" });
    mark("event completion with no selected tag, Apply and project undo");
    await button(page, "Close project").click();
    await button(page, /^Open project(?: ZIP)?$/u).first().waitFor();
    await frames(page);
    await heap("closed");
    mark("module and device switches where available, worker recovery, draft integrity and close");
    const summary = Object.fromEntries(Object.entries(samples).map(([name, values]) => [name, stats(values.map(v => v.ms))]));
    summary.frame = stats(samples.input.map(v => v.frame));
    summary.mutation = stats(samples.input.map(v => v.mutationMs));
    report.benchmark.summary = summary;
    report.benchmark.deviations = Object.entries(report.benchmark.targets).flatMap(([name, target]) => {
      const value = summary[name];
      return !value || value.missing || value.p95 >= target ? [{ name, target, measured: value }] : [];
    });
    if (!smoke && report.benchmark.deviations.length) {
      console.warn("Review target misses", JSON.stringify(report.benchmark.deviations));
      process.exitCode = 1;
    }
  } finally {
    await session?.detach();
  }
}
