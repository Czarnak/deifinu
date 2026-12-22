/* global document, window, MutationObserver */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { scriptPolicy } from "../src/scripts/scriptPolicy.ts";

// Keep every raw event, including browser-generated ones. A normal screenshot
// in Playwright WebKit inserts and removes a "body {}" sheet on its own.
export function observePolicy() {
  const first = !window.editorPolicy;
  window.editorPolicy = { events: [], syncSheets: [], screenshot: "" };
  if (!first) return;
  document.addEventListener("securitypolicyviolation", event => {
    const { effectiveDirective, blockedURI, sourceFile, lineNumber, columnNumber } = event;
    const { screenshot, events } = window.editorPolicy;
    events.push({ effectiveDirective, blockedURI, sourceFile, lineNumber, columnNumber, screenshot,
      target: event.target?.nodeName, style: event.target?.getAttribute?.("style") });
  });
  new MutationObserver(records => {
    const { screenshot, syncSheets } = window.editorPolicy;
    if (!screenshot) return;
    for (const record of records) {
      for (const node of record.removedNodes) {
        if (node.nodeName === "STYLE" && node.textContent === "body {}") syncSheets.push(screenshot);
      }
    }
  }).observe(document.head, { childList: true });
}

export async function capture(page, name, path, webkit) {
  if (!webkit) return page.screenshot({ path, animations: "disabled" });
  await page.evaluate(id => { window.editorPolicy.screenshot = id; }, name);
  try {
    await page.screenshot({ path, caret: "initial" });
    await page.evaluate(() => new Promise(resolve => window.requestAnimationFrame(() => resolve())));
  } finally {
    await page.evaluate(() => { window.editorPolicy.screenshot = ""; });
  }
}

const isSelect = e => e.target === "SELECT" && e.style === null &&
  e.effectiveDirective === "style-src-attr" && e.blockedURI === "inline";
const isCapture = e => e.target === "#document" && e.screenshot &&
  e.effectiveDirective === "style-src-elem" && e.blockedURI === "inline";

// Prove the current browser exhibits these events without any app or axe code.
export async function webkitBaseline(browser) {
  const page = await browser.newPage();
  try {
    await page.setContent('<meta http-equiv="Content-Security-Policy" content="' + scriptPolicy + '"><body></body>');
    await page.evaluate(observePolicy);
    await page.evaluate(() => document.body.appendChild(document.createElement("select")));
    await capture(page, "baseline", undefined, true);
    return await page.evaluate(() => window.editorPolicy);
  } finally {
    await page.close();
  }
}

export async function checkPolicy(page, report, baseline) {
  const { events, syncSheets } = await page.evaluate(() => window.editorPolicy);
  report.policyEvents = events;
  if (baseline) {
    report.policyBaseline = baseline;
    const scripts = new Map();
    const select = baseline.events.some(isSelect);
    const capture = baseline.events.some(isCapture) && baseline.syncSheets.includes("baseline");
    for (const event of events) {
      if (select && isSelect(event)) {
        // Restrict attribution to the ordinary React select constructor. A
        // setAttribute call or a nonempty inline style must still fail.
        const source = /\/assets\/([\w-]+\.js)$/u.exec(event.sourceFile)?.[1];
        if (!source) continue;
        if (!scripts.has(source)) {
          const file = resolve(report.site ? "artifacts/site/app" : "web/dist", "assets", source);
          scripts.set(source, (await readFile(file, "utf8")).split("\n"));
        }
        const line = scripts.get(source)[event.lineNumber - 1] ?? "";
        const near = line.slice(Math.max(0, event.columnNumber - 32), event.columnNumber + 32);
        if (/createElement\([`"']select[`"']/u.test(near)) event.attribution = "WebKit native select";
      } else if (capture && isCapture(event)) {
        const sheet = syncSheets.indexOf(event.screenshot);
        if (sheet < 0) continue;
        syncSheets.splice(sheet, 1);
        event.attribution = "Playwright WebKit screenshot synchronization";
      }
    }
  }
  return events.filter(event => !event.attribution);
}
