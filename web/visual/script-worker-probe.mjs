import { TagStore } from "../src/render/bindings/tagStore.ts";
import { compileScriptModule } from "../src/scripts/compileScriptFactory.ts";
import { ScriptSession } from "../src/scripts/scriptSession.ts";
import { ScriptWorker } from "../src/scripts/scriptWorker.ts";

const browser = globalThis;

const source = compileScriptModule(`
let calls = 0;
export function increment() {
  return ++calls;
}
export function environment() {
  const removed = [
    'fetch', 'XMLHttpRequest', 'WebSocket', 'WebSocketStream', 'WebTransport', 'EventSource',
    'FontFace', 'fonts', 'Worker', 'SharedWorker', 'indexedDB', 'caches', 'BroadcastChannel',
    'chrome', 'postMessage', 'onmessage', 'close',
    'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'cancelAnimationFrame',
    'navigator', 'webkitRequestFileSystem', 'webkitRequestFileSystemSync',
    'webkitResolveLocalFileSystemURL', 'webkitResolveLocalFileSystemSyncURL',
    'MessageChannel', 'scheduler', 'FileReader', 'PerformanceObserver', 'ReportingObserver', 'PressureObserver',
    'Notification', 'AudioDecoder', 'AudioEncoder', 'ImageDecoder', 'VideoDecoder', 'VideoEncoder',
    'FinalizationRegistry', 'AsyncDisposableStack', 'Observable', 'Subscriber', 'OffscreenCanvas',
    'ReadableStream', 'WritableStream', 'TransformStream', 'Response', 'Request',
  ];
  const members = [
    ['AbortSignal.timeout', AbortSignal.timeout],
    ['Array.fromAsync', Array.fromAsync],
    ['EventTarget.prototype.when', EventTarget.prototype.when],
    ['Blob.prototype.stream', Blob.prototype.stream],
  ];
  let hasNavigatorGetter = false;
  for (let owner = globalThis; owner; owner = Object.getPrototypeOf(owner)) {
    if (typeof Object.getOwnPropertyDescriptor(owner, 'navigator')?.get === 'function') hasNavigatorGetter = true;
  }
  return {
    exposed: removed.filter((name) => typeof globalThis[name] !== 'undefined'),
    exposedMembers: members.filter(([, member]) => typeof member !== 'undefined').map(([name]) => name),
    hasNavigatorGetter,
    origin: location.protocol,
    hour: new Intl.DateTimeFormat('en-GB', {
      timeZone: 'America/New_York', hour: '2-digit', hourCycle: 'h23',
    }).format(new Date(Date.UTC(2026, 0, 1, 12))),
  };
}
export function globalEventIsolation() {
  const delivered = [];
  const canceled = [];
  for (const name of [
    'error', 'unhandledrejection', 'rejectionhandled', 'languagechange', 'messageerror',
    'securitypolicyviolation', 'online', 'offline',
  ]) {
    const listener = () => delivered.push(name);
    globalThis.addEventListener(name, listener, { capture: true });
    if (!globalThis.dispatchEvent(new Event(name, { cancelable: true }))) canceled.push(name);
    globalThis.removeEventListener(name, listener, { capture: true });
  }
  return { delivered, canceled };
}
export function dynamicCode() {
  function resultOf(compile) {
    try {
      compile();
      return 'allowed';
    } catch (error) {
      return error.name;
    }
  }
  return [
    resultOf(() => eval('1')),
    resultOf(() => new Function('return 1')),
    resultOf(() => new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))),
  ];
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
    const globalEvents = await runner.invoke("first", "globalEventIsolation");
    const dynamicCompilation = await runner.invoke("first", "dynamicCode");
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
    return {
      calls, environment, globalEvents, dynamicCompilation, fakeWrite, changedPrototypes, callsAfterChange, watchdog, recovered,
    };
  } finally {
    runner.terminate();
    replacement?.terminate();
  }
}

async function runSimulationProbe() {
  const runner = new ScriptWorker();
  const moduleId = "simulation";
  const ref = { scope: "", path: "Counter" };
  const invoke = (contextId, exportName) => runner.invokeScript({ contextId, moduleId, kind: "screen", scope: "", exportName });
  try {
    await runner.initialize({
      startTime: 1_000,
      tables: [{ path: "Demo.hmi.yml", name: "Demo", tags: [{ name: "Counter", dataType: "Int", members: [] }] }],
      values: [{ ref, value: 4, timestamp: 1_000 }],
    });
    await runner.load(moduleId, compileScriptModule(`
      let calls = 0;
      export function step() {
        const before = Tags('Counter').Read();
        const code = Tags.SysFct.IncreaseTag('Counter', 1);
        return { calls: ++calls, before, code };
      }
      export function suspend() { return new Promise(() => {}); }
      export async function gap() { Tags.SysFct.Unavailable('Counter'); }
    `));
    const first = await invoke("first", "step");
    const pending = await invoke("first", "suspend");
    const second = await invoke("second", "step");
    const gap = await invoke("first", "gap");
    await runner.synchronize({ values: [{ ref, value: 15, timestamp: 1_500 }] });
    const recovered = await invoke("first", "step");
    return { first, pending, second, gap, recovered };
  } finally {
    runner.terminate();
  }
}

async function runTriggerResultProbe() {
  const starts = [];
  const continuations = [];
  const completions = Array.from({ length: 3 }, () => Promise.withResolvers());
  const runner = new ScriptWorker({
    onBegin(origin) {
      if (origin.kind === "trigger") starts.push(origin.id);
    },
    onBackgroundReport(origin, report) {
      if (!report.ok || report.resultState === "settled") {
        completions[starts.indexOf(origin.runId)]?.resolve({ origin, report });
      } else {
        continuations.push({ origin, report });
      }
    },
  });
  const moduleId = "trigger-results";
  const invoke = (exportName, args, kindOfEntry) => runner.invokeScript({
    contextId: "trigger-results-screen", moduleId, kind: "screen", scope: "", exportName, args, kindOfEntry,
  });
  try {
    await runner.initialize({ startTime: 1_000, tables: [] });
    await runner.load(moduleId, compileScriptModule(`
      const callbacks = new Map();
      export function pending(id) {
        return new Promise((resolve, reject) => callbacks.set(id, { resolve, reject }));
      }
      export async function pendingWithAwait(id) {
        return await pending(id);
      }
      export function finish(id, value, fail) {
        const { resolve, reject } = callbacks.get(id);
        callbacks.delete(id);
        if (fail) reject(new Error(value));
        else resolve(value);
        return id;
      }
    `, undefined, { instrumentAwait: true }));
    const pending = [await invoke("pendingWithAwait", [0], "trigger"),
      await invoke("pending", [1], "trigger"), await invoke("pending", [2], "trigger")];
    if (pending.some((report) => report.resultState !== "pending")) return { pending };
    const event = await invoke("finish", [1, undefined]);
    const newer = await completions[1].promise;
    await invoke("finish", [0, "older result"]);
    const older = await completions[0].promise;
    await invoke("finish", [2, "Late failure", true]);
    const rejected = await completions[2].promise;
    return { starts, pending, event, continuations, newer, older, rejected };
  } finally {
    runner.terminate();
  }
}

async function runContinuationProbe() {
  const continuation = Promise.withResolvers();
  const timer = Promise.withResolvers();
  let timerRan = false;
  const runner = new ScriptWorker({ onBackgroundReport(origin, report) {
    if (origin.kind === "continuation") continuation.resolve({ origin, report });
    if (origin.kind === "timer") {
      timerRan = true;
      timer.resolve({ origin, report });
    }
  } });
  const moduleId = "scheduler";
  const invoke = (exportName) => runner.invokeScript({
    contextId: "scheduler-screen", moduleId, kind: "screen", scope: "", exportName,
  });
  try {
    await runner.initialize({
      startTime: 1_000,
      tables: [{ path: "Demo.hmi.yml", name: "Demo", tags: [{ name: "Counter", dataType: "Int", members: [] }] }],
    });
    await runner.load(moduleId, compileScriptModule(`
      export async function resume() {
        const value = await Promise.resolve(Tags('Counter').Read());
        Tags('Counter').Write(value + 2);
      }
      export function schedule() {
        HMIRuntime.Timers.SetTimeout(() => Tags.SysFct.IncreaseTag('Counter', 3), 100);
      }
    `, undefined, { instrumentAwait: true }));
    await runner.setPaused(true);
    await invoke("resume");
    const resumed = await continuation.promise;
    await invoke("schedule");
    await new Promise((resolve) => browser.setTimeout(resolve, 150));
    const ranWhilePaused = timerRan;
    await runner.setPaused(false);
    return { resumed, ranWhilePaused, timer: await timer.promise };
  } finally {
    runner.terminate();
  }
}

async function runWriteTimingProbe() {
  const continuation = Promise.withResolvers();
  const timer = Promise.withResolvers();
  const runner = new ScriptWorker({ onBackgroundReport(origin, report) {
    if (origin.kind === "continuation") continuation.resolve(report);
    if (origin.kind === "timer") timer.resolve(report);
  } });
  const moduleId = "write-timing";
  const invoke = (exportName) => runner.invokeScript({
    contextId: "write-timing-screen", moduleId, kind: "screen", scope: "", exportName,
  });
  try {
    await runner.initialize({
      startTime: 1_000,
      tables: [{ path: "Demo.hmi.yml", name: "Demo", tags: [{ name: "Counter", dataType: "Int", members: [] }] }],
    });
    await runner.load(moduleId, compileScriptModule(`
      const counter = Tags('Counter');
      counter.Write(1);
      const duringModule = counter.Read();

      export function firstCall() {
        const before = counter.Read();
        counter.Write(2);
        return { duringModule, before, immediate: counter.Read() };
      }

      export async function awaitBoundary() {
        counter.Write(3);
        HMIRuntime.Trace('Before await: ' + counter.Read());
        await Promise.resolve();
        HMIRuntime.Trace('After await: ' + counter.Read());
        counter.Write(4);
        HMIRuntime.Trace('After continuation write: ' + counter.Read());
      }

      export function armTimer() {
        counter.Write(5);
        HMIRuntime.Timers.SetTimeout(() => {
          const before = counter.Read();
          counter.Write(6);
          return { before, immediate: counter.Read() };
        }, 0);
        return counter.Read();
      }

      export function readSettled() {
        return counter.Read();
      }
    `, undefined, { instrumentAwait: true }));
    const firstCall = await invoke("firstCall");
    const beforeAwait = await invoke("awaitBoundary");
    const afterAwait = await continuation.promise;
    const scheduled = await invoke("armTimer");
    const fired = await timer.promise;
    const settled = await invoke("readSettled");
    return { firstCall, beforeAwait, afterAwait, scheduled, fired, settled };
  } finally {
    runner.terminate();
  }
}

function waitForSession(session, predicate) {
  return new Promise((resolve) => {
    const unsubscribe = session.subscribe(check);
    check();
    function check() {
      const snapshot = session.getSnapshot();
      if (!predicate(snapshot)) return;
      unsubscribe();
      resolve(snapshot);
    }
  });
}

async function runCommitFailureProbe() {
  const source = `
    export async function failCommit() {
      Tags('CommitFailureCounter').Write(3);
      await Promise.resolve();
      Tags('CommitFailureCounter').Write(42);
      HMIRuntime.Trace('Uncommitted continuation');
    }
    export function checkRecoveredValue() {
      HMIRuntime.Trace('Recovered value: ' + Tags('CommitFailureCounter').Read());
    }
  `;
  const screenPath = "Demo/Screens/Main.screen.hmi.yml";
  const moduleId = "Demo/Screens/Main.screen.VirtualEventModule.hmi.js";
  const functions = ["failCommit", "checkRecoveredValue"];
  const events = functions.map((name) => ({
    itemId: name, itemPath: [name], event: "Up", functionName: name, moduleId, source,
  }));
  const catalog = {
    modules: new Map([[moduleId, {
      id: moduleId, path: moduleId, kind: "event", source, imports: [], api: [],
      functions: new Map(functions.map((name) => [name, source])),
    }]]),
    screens: new Map([[screenPath, { events, dynamizations: [] }]]),
    faceplates: new Map(), globals: new Map(), diagnostics: [], roleNames: [],
    apiInventory: { scripts: [], totals: [], willStopBySource: new Map() },
  };
  const tables = [{
    path: "Demo.hmi.yml", name: "Demo", tags: [{ name: "CommitFailureCounter", dataType: "Int", members: [] }],
  }];
  const store = new TagStore(tables);
  const stopped = Promise.withResolvers();
  let workerCount = 0;
  const session = new ScriptSession({
    catalog, store, tables, desktopProduced: true,
    trustStore: { read: () => "allow", write() {} },
    createWorker(observers) {
      workerCount++;
      return new ScriptWorker({
        ...observers,
        onStopped(error, origin) {
          observers.onStopped(error, origin);
          stopped.resolve({ origin });
        },
      });
    },
  });
  session.connect();
  try {
    session.setInstances([{ key: "root", sourcePath: screenPath, rootItemId: "root" }]);
    await session.requestRun();
    await waitForSession(session, ({ mode, starting }) => mode === "run" && !starting);
    session.invokeEvent("root", "failCommit", "Up");
    const failure = await stopped.promise;
    await waitForSession(session, ({ mode, starting }) => mode === "run" && !starting);
    const valueAfterFailure = store.read({ scope: "", path: "CommitFailureCounter" }).value;
    session.invokeEvent("root", "checkRecoveredValue", "Up");
    const { trace } = await waitForSession(session, ({ trace }) => trace.some(({ message }) =>
      message.startsWith("Recovered value:")));
    return { stopped: failure, workerCount, valueAfterFailure, trace: trace.map(({ message }) => message) };
  } finally {
    session.disconnect();
  }
}

async function runFaceplatePlacementProbe() {
  const timer = Promise.withResolvers();
  const runner = new ScriptWorker({ onBackgroundReport(origin, report) {
    if (origin.kind === "timer") timer.resolve({ origin, report });
  } });
  const contextId = "shared-faceplate-type";
  const moduleId = "placement";
  function invoke(placementId, scope, name, exportName, args) {
    return runner.invokeScript({
      contextId, moduleId, kind: "faceplate", placementId, scope, exportName, args,
      faceplateProperties: { Caption: name },
    });
  }
  try {
    await runner.initialize({
      startTime: 1_000,
      tables: [{ path: "Demo.hmi.yml", name: "Demo", tags: [
        { name: "Alpha", dataType: "Int", startValue: "3", members: [] },
        { name: "Beta", dataType: "Int", startValue: "5", members: [] },
      ] }],
      registrations: [
        { scope: "scope-a", upstream: "", localTags: [], aliases: { PanelValue: "Alpha" } },
        { scope: "scope-b", upstream: "", localTags: [], aliases: { PanelValue: "Beta" } },
      ],
    });
    await runner.load(moduleId, compileScriptModule(`
      let sharedCount = 0;
      export function inspect() {
        return { count: sharedCount, caption: Faceplate.Properties.Caption };
      }
      export function arm(delay) {
        ++sharedCount;
        HMIRuntime.Timers.SetTimeout(() => {
          Tags.SysFct.IncreaseTag('PanelValue', sharedCount);
          return Faceplate.Properties.Caption;
        }, delay);
        return inspect();
      }
    `, undefined, { instrumentAwait: true }));
    await runner.setPaused(true);
    const alpha = await invoke("placement-a", "scope-a", "First", "arm", [0]);
    const beta = await invoke("placement-b", "scope-b", "Second", "arm", [40]);
    const wrongScope = await invoke("placement-a", "scope-b", "Second", "inspect", []).then(
      () => undefined, (error) => error.message,
    );
    await runner.dropInstance(contextId, "placement-a");
    await runner.setPaused(false);
    const survivingTimer = await timer.promise;
    const survivingContext = await invoke("placement-b", "scope-b", "Second", "inspect", []);
    return { alpha, beta, wrongScope, survivingTimer, survivingContext };
  } finally {
    runner.terminate();
  }
}

browser.deifinuScriptProbe = {
  checkPolicy, runWorkerProbe, runSimulationProbe, runTriggerResultProbe, runContinuationProbe, runWriteTimingProbe, runCommitFailureProbe,
  runFaceplatePlacementProbe,
};
