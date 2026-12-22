/* global window, document, Worker, requestAnimationFrame, MutationObserver */
import assert from "node:assert/strict";
import { canary } from "./language-fixture.mjs";

// Executed only in the synthetic page, before opening any script. Record timing
// and message types without copying project text out of the worker channel.
export function installProbe(token) {
  const prior = window.languageProbe;
  if (prior) {
    prior.reset();
    return;
  }
  const state = window.languageProbe = { reset() {
    this.workers = 0;
    this.commands = {};
    this.unknown = 0;
    this.replies = [];
    this.leaks = [];
    this.statuses = [];
    this.inject = "";
    this.injections = 0;
    this.sample = null;
    this.active = null;
  } };
  state.reset();
  const workerIds = new WeakMap();
  const send = Worker.prototype.postMessage;
  const kinds = new Set(["syntax", "analysis", "complete", "hover", "definition", "signature", "symbols"]);
  const stamp = data => JSON.stringify(data.stamp);
  Worker.prototype.postMessage = function (message, ...rest) {
    if (!workerIds.has(this)) {
      const waiting = new Map();
      workerIds.set(this, waiting);
      state.workers++;
      this.addEventListener("message", ({ data }) => {
        if (!data?.stamp) return;
        const request = waiting.get(stamp(data));
        if (!request) return;
        waiting.delete(stamp(data));
        state.replies.push({ ...request, received: performance.now(), error: Boolean(data.error) });
      });
    }
    const kind = message?.kind;
    if (!kinds.has(kind) || message.stamp === undefined) {
      // The simulator starts with a null message and a transferable MessagePort.
      state.unknown++;
    } else {
      state.commands[kind] = 1 + (state.commands[kind] ?? 0);
      workerIds.get(this).set(stamp(message), { kind, sent: performance.now() });
      if (state.inject && kind === "analysis" && message.input.text.includes(state.inject + "-check")) {
        state.injections++;
        if (state.inject === "stall") return;
        if (state.inject === "crash") {
          state.inject = "";
          queueMicrotask(() => this.dispatchEvent(new ErrorEvent("error", { message: "Synthetic analysis failure" })));
          return;
        }
      }
    }
    return Reflect.apply(send, this, [message, ...rest]);
  };
  for (const method of ["pushState", "replaceState"]) {
    const real = window.history[method];
    window.history[method] = function (...args) {
      if (JSON.stringify(args).includes(token)) state.leaks.push("history " + method);
      return Reflect.apply(real, this, args);
    };
  }
  new MutationObserver(() => {
    const text = document.querySelector(".language-status")?.textContent;
    if (text && text !== state.statuses.at(-1)) state.statuses.push(text.slice(0, 100));
  }).observe(document.body, { childList: true, subtree: true, characterData: true });

  // Poll the rendered document at frame boundaries, independent of Playwright
  // polling or the transport's own duration. A frame is a display-latency proxy.
  state.arm = (type, expected, event) => {
    state.sample = null;
    const run = () => {
      const start = performance.now();
      const position = state.replies.length;
      const scope = () => document.querySelector("dialog.script-dialog--expanded") ?? document;
      const activeRoot = () => scope().querySelector(".script-code__host")?.shadowRoot;
      let mutationMs;
      let observer;
      if (type === "input") {
        const content = activeRoot().querySelector(".cm-content");
        observer = new MutationObserver(() => {
          if (content.textContent.includes(expected)) {
            mutationMs = performance.now() - start;
            observer.disconnect();
          }
        });
        observer.observe(content, { childList: true, characterData: true, subtree: true });
      }
      const frame = () => {
        const elapsed = performance.now() - start;
        const root = activeRoot();
        const content = root?.querySelector(".cm-content");
        const response = state.replies.slice(position).find(r => !r.error && r.sent >= start &&
          r.kind === (type === "complete" ? "complete" : "analysis"));
        const ready = /Ready|Partial coverage/iu.test(scope().querySelector(".language-status")?.textContent ?? "");
        const input = content?.textContent.includes(expected);
        if (input && state.active.frame === undefined) state.active.frame = elapsed;
        const done = type === "complete" ? root?.querySelector(".cm-tooltip-autocomplete")?.textContent.includes(expected) :
          type === "input" ? input : type === "diagnostic" ?
            response && [...scope().querySelectorAll(".language-problem")].some(el => el.textContent.includes(expected)) :
            type === "apply" ? scope().textContent.includes(expected) :
            response && ready && input;
        if (done || elapsed > 15000) {
          observer?.disconnect();
          state.sample = { ms: elapsed, timeout: !done, frame: state.active.frame, mutationMs,
            ...(response && { queuedMs: response.sent - start, responseMs: response.received - response.sent }) };
          return;
        }
        requestAnimationFrame(frame);
      };
      state.active = {};
      requestAnimationFrame(frame);
    };
    if (event === "complete") {
      const onKey = event => {
        if (event.code !== "Space") return;
        window.removeEventListener("keydown", onKey, true);
        run();
      };
      window.addEventListener("keydown", onKey, true);
    } else window.addEventListener(event, run, { once: true, capture: true });
  };
}

export async function beginChecks(page, desktop, report) {
  const origin = new URL(page.url()).origin;
  const initialUrl = page.url();
  const blocked = [];
  await page.evaluate(installProbe, canary);
  const observeRequest = request => {
    const url = new URL(request.url());
    if (url.protocol === "blob:" && url.origin === origin) return;
    if (!/^https?:$/u.test(url.protocol)) return;
    blocked.push({ method: request.method(), origin: url.origin, projectText: url.href.includes(canary) });
  };
  const observeNavigation = frame => {
    if (frame === page.mainFrame() && frame.url() !== initialUrl) blocked.push({ navigation: true });
  };
  const newWindow = () => blocked.push({ popup: true });
  const session = desktop ? await page.context().newCDPSession(page) : null;
  const offline = flag => session ? session.send("Network.emulateNetworkConditions", {
    offline: flag, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
  }) : page.context().setOffline(flag);
  await page.locator('[data-assets="ready"], html[data-language-assets="ready"]').first().waitFor({ state: "attached" });
  page.on("request", observeRequest);
  page.on("framenavigated", observeNavigation);
  page.on("popup", newWindow);
  await offline(true);
  return async () => {
    page.off("request", observeRequest);
    page.off("framenavigated", observeNavigation);
    page.off("popup", newWindow);
    await offline(false);
    await session?.detach();
    report.offlineRequests = blocked;
    report.probe = await page.evaluate(token => {
      const { workers, unknown, commands, leaks, statuses, injections } = window.languageProbe;
      if (JSON.stringify([window.history.state, window.location.href]).includes(token)) leaks.push("navigation");
      if ([...document.querySelectorAll("[src], [href]")].some(el => (el.src || el.href || "").includes(token))) {
        leaks.push("rendered URL");
      }
      return { workers, unknown, commands, leaks, statuses, injections };
    }, canary);
    assert.deepEqual(blocked, [], "A request, popup or navigation occurred after assets were ready");
    assert.deepEqual(report.probe.leaks, [], "Project text entered browser history or a URL");
    assert.equal(report.probe.unknown, 0, "A worker received non-language commands while editing");
    assert(report.probe.commands.analysis > 0, "No real analysis request observed");
  };
}
