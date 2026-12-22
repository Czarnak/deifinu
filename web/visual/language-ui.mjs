/* global ClipboardEvent, DataTransfer, document, NodeFilter */
import { firstDevice } from "./language-fixture.mjs";

export const globalEditor = page => page.getByRole("textbox", { name: "JavaScript module", exact: true });
export const moduleEntry = (page, name, device = firstDevice) =>
  page.getByRole("navigation", { name: "Global script modules" })
    .getByRole("button", { name: new RegExp("^" + name + " " + device + "( |$)") });
export const problem = (scope, rule) => scope.locator('.language-problem[data-rule="' + rule + '"]');
export const syntax = scope => scope.locator('.language-problem[data-rule^="syntax-"]');
export const settled = scope => scope.locator(".language-status").filter({ hasText: /Ready|Partial coverage/iu }).first().waitFor();
export const completeOptions = page => page.locator(".cm-tooltip-autocomplete [role=option]");

export async function showProblems(scope) {
  const panel = scope.locator("details.language-problems").first();
  if (await panel.count() && !await panel.evaluate(el => el.open)) await panel.locator("summary").click();
}

// Use a synthetic paste event with a local text payload. This never reads or
// replaces the system clipboard, including when driving WebView2.
export async function paste(editor, text) {
  await editor.press("Control+a");
  await editor.evaluate((el, value) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", value);
    const event = new ClipboardEvent("paste", { bubbles: true, cancelable: true, composed: true, clipboardData });
    // Firefox constructs an empty store for synthetic clipboard events.
    if (event.clipboardData?.getData("text/plain") !== value) {
      Object.defineProperty(event, "clipboardData", { value: clipboardData });
    }
    el.dispatchEvent(event);
  }, text);
  await editor.filter({ hasText: text.trim().split(/\r?\n/u).at(-1) }).waitFor();
}

export async function pointAt(editor, identifier) {
  return editor.evaluate((el, token) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const index = node.textContent.indexOf(token);
      if (index < 0) continue;
      const range = document.createRange();
      range.setStart(node, index);
      range.setEnd(node, index + token.length);
      const rect = range.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    }
    throw new Error("Missing editor token " + token);
  }, identifier);
}

export async function keyboardCompletion(page, editor, label) {
  await editor.press("Control+Space");
  const option = completeOptions(page).filter({ hasText: label }).first();
  await option.waitFor();
  // CodeMirror ignores acceptance keys in the initial accidental-input window.
  await page.waitForTimeout(100);
  if (await option.getAttribute("aria-selected") !== "true") {
    const labels = await completeOptions(page).locator(".cm-completionLabel").allTextContents();
    for (let i = 0; i <= labels.length && await option.getAttribute("aria-selected") !== "true"; i++) {
      await page.keyboard.press("ArrowDown");
    }
  }
  await page.keyboard.press("Tab");
  await option.waitFor({ state: "hidden" });
}
