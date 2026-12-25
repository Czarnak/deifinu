// Run from the repository root after npm --prefix web run build:editor-lab.
// Measure the actual built editor with keyboard input. No telemetry or product hooks.
/* global document, window, requestAnimationFrame, devicePixelRatio, innerWidth, innerHeight */
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { cpus, totalmem, release } from "node:os";
import { parseArgs } from "node:util";
import { chromium } from "playwright";
import { preview } from "vite";
import { scriptPolicy } from "../src/scripts/scriptPolicy.ts";

const { values } = parseArgs({ options: {
  desktop: { type: "string" }, output: { type: "string" }, smoke: { type: "boolean" },
} });
const desktop = Boolean(values.desktop);
if (desktop) assert.match(values.desktop, /^http:\/\/127\.0\.0\.1:\d+$/);
const host = desktop ? "webview2" : "chromium";
const output = resolve(values.output ?? "web/visual/test-results/editor-lab");
const count = values.smoke ? 2 : 20;
await mkdir(output, { recursive: true });

function installProbes() {
  const violations = {};
  const examples = {};
  document.addEventListener("securitypolicyviolation", e => {
    violations[e.effectiveDirective] = (violations[e.effectiveDirective] ?? 0) + 1;
    examples[e.effectiveDirective] ??= [e.composedPath()[0]?.outerHTML?.slice(0, 200), e.sourceFile, e.lineNumber, e.columnNumber,
      document.querySelector("nav [aria-pressed=true]")?.textContent, performance.now()];
  });
  // Measurements originate in the page clock, excluding the automation round trip.
  const input = { time: 0 };
  for (const type of ["click", "keydown"]) document.addEventListener(type, e => {
    if (e.key !== "Control") input.time = performance.now();
  }, true);
  function arm(kind, expected) {
    const status = () => document.querySelector("[role=status]").textContent;
    const root = () => document.querySelector(".mount")?.firstElementChild?.shadowRoot ?? document;
    const text = () => root().querySelector(".cm-content,.view-lines")?.textContent ?? "";
    const before = text();
    const previous = input.time;
    const times = {};
    let changed = false;
    const start = performance.now();
    const predicates = {
      open: () => status() === "Ready" && text().length > 0,
      restart: () => changed && status() === "Ready",
      apply: () => document.querySelector(".outcome")?.textContent === "Applied to sample",
      key: () => text() !== before,
      suggest: () => {
        const options = root().querySelectorAll(".cm-tooltip-autocomplete [role=option],.suggest-widget.visible .monaco-list-row");
        return Array.from(options).some(el => el.getBoundingClientRect().width > 0 && el.textContent.includes(expected));
      },
    };
    window.sample = new Promise(resolve => {
      function frame() {
        if (performance.now() - start > 4500) return resolve({ ...times, timeout: kind });
        if (input.time !== previous) {
          const mounted = performance.getEntriesByName("lab-mounted").at(-1)?.startTime;
          if (kind === "open" && mounted > input.time) times.usable = mounted - input.time;
          if (status() !== "Ready") changed = true;
          if (!times[kind] && predicates[kind]()) {
            times[kind] = performance.now() - input.time;
            if (kind !== "key") return resolve(times);
          }
          if (kind === "key" && times.key && status() === "Ready" && changed) {
            const updated = performance.getEntriesByName("lab-updated").at(-1)?.startTime;
            times.input = updated - input.time;
            times.diagnostic = performance.now() - input.time;
            return resolve(times);
          }
        }
        requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
    });
  }
  window.probes = { arm, violations, examples };
}

async function trial(page, base, candidate, tags) {
  const cm = candidate === "codemirror";
  const label = host + "-" + candidate + "-" + tags;
  const report = { host, candidate, tags, samples: {}, errors: [], afterDisconnect: [], checks: {} };
  const button = name => page.getByRole("button", { name, exact: true });
  const click = name => button(name).click();
  const status = page.locator("[role=status]");
  const content = page.locator(cm ? ".cm-content" : ".view-lines");
  const ready = () => status.filter({ hasText: /^Ready$/ }).waitFor();
  const key = value => page.keyboard.press(value);
  let disconnected = false;
  function request(r) {
    if (disconnected && /^https?:/.test(r.url())) report.afterDisconnect.push(r.url().slice(0, 150));
  }
  function error(e) { report.errors.push(e.message.slice(0, 200)); }
  page.on("pageerror", error);
  page.on("request", request);
  const cdp = await page.context().newCDPSession(page);
  const offline = flag => cdp.send("Network.emulateNetworkConditions", {
    offline: flag, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
  });
  const heap = async () => (await cdp.send("Runtime.getHeapUsage")).usedSize;
  const measure = async (group, kind, perform, expected) => {
    await page.evaluate(([kind, expected]) => window.probes.arm(kind, expected), [kind, expected]);
    await perform();
    const result = await page.evaluate(() => window.sample);
    (report.samples[group] ??= []).push(result);
    if (result.timeout) throw new Error(group + " timed out: " + JSON.stringify(result));
  };
  try {
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
    await page.goto(base + "?editor=" + candidate + "&tags=" + tags);
    assert.equal(await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content"), scriptPolicy);
    assert.equal(await page.locator('meta[name="deifinu-editor-lab"]').count(), 1);
    assert.equal(await page.evaluate(() => Boolean(window.chrome?.webview?.postMessage)), desktop);
    await status.filter({ hasText: "Assets ready" }).waitFor();
    report.environment = await page.evaluate(async () => {
      const elapsed = performance.now();
      const frames = [];
      for (let i = 0; i < 10; i++) frames.push(await new Promise(requestAnimationFrame));
      return { userAgent: navigator.userAgent, viewport: [innerWidth, innerHeight], scale: devicePixelRatio,
        fps: Math.round(9000 / (frames.at(-1) - frames[0])), assetsMs: elapsed,
        assets: performance.getEntriesByType("resource").map(r => [r.name.split("/").at(-1), r.decodedBodySize]) };
    });
    report.heapBefore = await heap();
    await offline(true);
    disconnected = true;
    await measure("firstAnswer", "open", () => click("Open editor"));
    report.heapOpened = await heap();
    await page.locator("summary").click();
    await page.getByText("The member does not exist", { exact: false }).first().waitFor();
    report.checks.help = true;
    await click("Expand");
    await button("Restore").waitFor();
    await key("Control+End");
    await page.keyboard.insertText(" // kept");
    await content.filter({ hasText: "kept" }).waitFor();
    await click("Restore");
    await button("Expand").waitFor();
    assert.match(await content.textContent(), /kept/);
    await key("Control+z");
    report.checks.undo = await page.waitForFunction(() => {
      const root = document.querySelector(".mount").firstElementChild.shadowRoot ?? document;
      return !root.querySelector(".cm-content,.view-lines").textContent.includes("kept");
    }, null, {timeout: 1000}).then(() => true, () => false);
    report.checks.expandTypeRestore = true;
    await click("Broken example");
    await page.locator(".issue").filter({ hasText: "TS2339 · 2:16" }).waitFor();
    const marker = page.locator(cm ? ".cm-lintRange-error" : ".squiggly-error").first();
    await marker.waitFor({ state: "attached" });
    report.checks.marker = await marker.boundingBox();
    if (!report.checks.marker?.width) report.errors.push("Missing or zero-width error underline");
    await page.screenshot({ path: resolve(output, label + ".png") });
    await click("Valid example");
    await ready();
    const target = content.locator("span").filter({ hasText: /^Read$/ }).last();
    await target.hover();
    const hover = page.locator(cm ? ".lab-hover" : ".monaco-hover").filter({ hasText: "boolean" });
    report.checks.hover = await hover.first().innerText({timeout: 2000}).catch(() => null);
    if (!report.checks.hover) report.errors.push("No Boolean hover on Read");
    await page.mouse.move(1, 1);
    await key("Escape");
    await key("Control+Home");
    for (let i = 0; i < 17; i++) await key("ArrowRight");
    await measure("tag", "suggest", () => key("Control+Space"), "PumpRunning");
    await key("Escape");
    await key("Control+End");
    for (let i = 0; i < 3; i++) await key("ArrowLeft");
    for (let i = 0; i < count; i++) {
      await measure("completion", "suggest", () => key("Control+Space"), "Read");
      await key("Escape");
    }
    await click("Restart worker");
    await measure("queued", "suggest", () => key("Control+Space"), "Read");
    await key("Escape");
    await ready();
    report.checks.queued = await page.evaluate(() => {
      const d = performance.getEntriesByName("lab-diagnostics").at(-1);
      const c = performance.getEntriesByName("lab-completion").at(-1);
      return d.startTime < c.startTime && c.startTime < d.startTime + d.duration;
    });
    if (!report.checks.queued) report.errors.push("Completion did not overlap diagnostics");
    if (!report.checks.undo) report.errors.push("Undo did not restore the script");
    await key("Control+End");
    for (let i = 0; i < count; i++) {
      await measure("typing", "key", () => key(i % 2 ? "Backspace" : "Space"));
    }
    await measure("restart", "restart", () => click("Restart worker"));
    // Verify a fresh query after an offline restart and check keyboard acceptance.
    await key("Control+a");
    await page.keyboard.insertText('return Tags("PumpRunning")');
    await measure("dot", "suggest", () => key("."), "Read");
    await page.waitForTimeout(100);
    await key("Enter");
    await content.filter({ hasText: ".Read" }).waitFor();
    await click("Valid example");
    await ready();
    await measure("propertyApply", "apply", () => click("Apply to sample"));
    for (const tab of ["Event", "MotorControl.js", "ProcessControl.js"]) {
      await measure(tab, "open", () => click(tab));
      await key("Control+End");
      await measure(tab + "Edit", "key", () => key("Space"));
      await measure(tab + "Apply", "apply", () => click("Apply to sample"));
      await click("Broken example");
      await page.locator(".issue").first().waitFor();
      await click("Valid example");
      await ready();
    }
    await click("MotorControl.js");
    await ready();
    await key("Control+a");
    await page.keyboard.insertText("export function changed() { return 1; }");
    await page.getByText("20 additional callers checked · 20 with errors").waitFor();
    await click("ProcessControl.js");
    await page.locator(".issue").filter({ hasText: "calculateSpeed" }).first().waitFor();
    report.checks.linkedDraft = true;
    report.heapAfter = await heap();
    report.requests = await page.evaluate(() => performance.getEntriesByType("measure")
      .filter(e => e.name.startsWith("lab-")).map(e => [e.name, e.startTime, e.duration, e.detail.workerMs]));
  } catch (e) {
    report.errors.push(e.message.slice(0, 400));
    await page.screenshot({ path: resolve(output, label + "-failure.png") }).catch(() => {});
  } finally {
    report.violations = await page.evaluate(() => window.probes?.violations);
    report.examples = await page.evaluate(() => window.probes?.examples);
    page.off("request", request);
    page.off("pageerror", error);
    await offline(false);
    await cdp.detach();
    await writeFile(resolve(output, label + ".json"), JSON.stringify(report, null, 2));
    console.log(label, "checks", Object.keys(report.checks).length, "violations", report.violations, report.errors);
  }
  return report;
}

const browser = desktop ? await chromium.connectOverCDP(values.desktop, { noDefaults: true }) : await chromium.launch();
const server = desktop ? null : await preview({ root: resolve("web"), mode: "editor-lab", preview: { host: "127.0.0.1", port: 4860, strictPort: true } });
try {
  const base = desktop ? "https://app.deifinu.local/index.html" : "http://127.0.0.1:4860/index.html";
  const results = [];
  const native = desktop ? browser.contexts()[0]?.pages()[0] : undefined;
  if (desktop) {
    assert.equal(browser.contexts().flatMap(c => c.pages()).length, 1);
    assert(native);
    await native.waitForURL(base);
    await native.waitForFunction(() => document.documentElement.dataset.viewerReady === "true");
    assert.equal(await native.locator('meta[name="deifinu-editor-lab"][content="1"]').count(), 1);
    assert(await native.evaluate(() => Boolean(window.chrome?.webview?.postMessage)));
    await native.addInitScript(installProbes);
  } else {
    const interrupted = await browser.newPage();
    await interrupted.route("**/analysis.worker-*.js", route => route.abort("internetdisconnected"));
    await interrupted.goto(base);
    await interrupted.locator('[role=status]').filter({ hasText: "Unavailable" }).waitFor({ timeout: 5000 });
    assert(await interrupted.getByRole("button", { name: "Open editor" }).isDisabled());
    await interrupted.close();
  }
  await writeFile(resolve(output, host + "-machine.json"), JSON.stringify({
    version: browser.version(), cpu: cpus()[0].model, logical: cpus().length, ram: totalmem(), os: release(), count,
    interruptedLoad: desktop ? "Web-only case" : "unavailable, open disabled",
  }, null, 2));
  for (const tags of values.smoke ? [10000] : [10000, 50000]) {
    for (const candidate of ["codemirror", "monaco"]) {
      const page = native ?? await browser.newPage({ viewport: { width: 1360, height: 840 } });
      if (!native) await page.addInitScript(installProbes);
      page.setDefaultTimeout(6000);
      results.push(await trial(page, base, candidate, tags));
      if (!native) await page.close();
    }
  }
  if (results.some(r => r.errors.length || r.afterDisconnect.length || Object.keys(r.violations).length)) process.exitCode = 1;
} finally {
  await server?.close();
  await browser.close();
}
