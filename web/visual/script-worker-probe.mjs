import { compileScriptFactory } from "../src/scripts/compileScriptFactory.ts";
import { ScriptWorker } from "../src/scripts/scriptWorker.ts";

const browser = globalThis;

const source = compileScriptFactory(`
let calls = 0;
export function increment() {
  return ++calls;
}
export function environment() {
  const removed = [
    'fetch', 'XMLHttpRequest', 'WebSocket', 'WebSocketStream', 'WebTransport', 'EventSource',
    'FontFace', 'fonts', 'Worker', 'SharedWorker', 'indexedDB', 'caches', 'BroadcastChannel',
    'chrome', 'postMessage', 'onmessage', 'close',
  ];
  return {
    exposed: removed.filter((name) => typeof globalThis[name] !== 'undefined'),
    storage: typeof navigator.storage,
    origin: location.protocol,
    hour: new Intl.DateTimeFormat('en-GB', {
      timeZone: 'America/New_York', hour: '2-digit', hourCycle: 'h23',
    }).format(new Date(Date.UTC(2026, 0, 1, 12))),
  };
}
export function fakeWrite() {
  try {
    globalThis.postMessage({ kind: 'write', name: 'SyntheticBit', value: true });
    return 'sent';
  } catch (error) {
    return error.name;
  }
}
export function changeMessagePrototypes() {
  MessagePort.prototype.postMessage = () => { throw new Error('Public send replaced'); };
  Object.defineProperty(MessageEvent.prototype, 'data', {
    get() { throw new Error('Public message access replaced'); },
  });
  return true;
}
export function loop() {
  while (true) {}
}
`);

async function initializeRunner() {
  const runner = new ScriptWorker();
  try {
    await runner.load("test-module", source);
    await runner.instantiate("test-module", "first");
    return runner;
  } catch (error) {
    runner.terminate();
    throw error;
  }
}

const cspChecks = `
const nestedSource = \`
  addEventListener('securitypolicyviolation', (event) => postMessage(event.effectiveDirective), { once: true });
  fetch('https://deifinu-csp-probe.invalid/connection').catch(() => undefined);
\`;
const nestedUrl = URL.createObjectURL(new Blob([nestedSource], { type: 'text/javascript' }));
const nested = new Worker(nestedUrl, { type: 'module' });
const connection = new Promise((resolve) => {
  nested.addEventListener('message', (event) => resolve(event.data), { once: true });
});
const font = new Promise((resolve) => {
  addEventListener('securitypolicyviolation', (event) => resolve(event.effectiveDirective), { once: true });
});
new FontFace('ScriptCspProbe', 'url(https://deifinu-csp-probe.invalid/font.woff2)').load().catch(() => undefined);
postMessage(await Promise.all([connection, font]));
nested.terminate();
URL.revokeObjectURL(nestedUrl);
`;

function checkPolicy() {
  const url = browser.URL.createObjectURL(new browser.Blob([cspChecks], { type: "text/javascript" }));
  const worker = new browser.Worker(url, { type: "module" });
  const done = (finish, value) => {
    worker.terminate();
    browser.URL.revokeObjectURL(url);
    finish(value);
  };
  return new Promise((resolve, reject) => {
    worker.addEventListener("message", (event) => done(resolve, event.data), { once: true });
    worker.addEventListener("error", (event) => done(reject, new Error(event.message)), { once: true });
  });
}

async function runWorkerProbe() {
  const runner = await initializeRunner();
  let replacement;
  try {
    await runner.instantiate("test-module", "second");
    const calls = [
      await runner.invoke("first", "increment"),
      await runner.invoke("first", "increment"),
      await runner.invoke("second", "increment"),
    ];
    const environment = await runner.invoke("first", "environment");
    const fakeWrite = await runner.invoke("first", "fakeWrite");
    const changedPrototypes = await runner.invoke("first", "changeMessagePrototypes");
    const callsAfterChange = await runner.invoke("second", "increment");
    browser.document.documentElement.dataset.scriptProbe = "loop";
    const started = browser.performance.now();
    const watchdog = await runner.invoke("first", "loop").then(
      () => undefined,
      (error) => ({ name: error.name, elapsed: browser.performance.now() - started }),
    );
    replacement = await initializeRunner();
    const recovered = await replacement.invoke("first", "increment");
    return { calls, environment, fakeWrite, changedPrototypes, callsAfterChange, watchdog, recovered };
  } finally {
    runner.terminate();
    replacement?.terminate();
  }
}

browser.deifinuScriptProbe = { checkPolicy, runWorkerProbe };
