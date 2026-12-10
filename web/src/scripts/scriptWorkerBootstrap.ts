/// <reference lib="webworker" />

import type { ScriptWorkerReply, ScriptWorkerRequest } from "./scriptWorker";

const scope = globalThis as unknown as DedicatedWorkerGlobalScope;

const removedGlobals = [
  "fetch", "XMLHttpRequest", "WebSocket", "WebSocketStream", "WebTransport", "EventSource", "FontFace", "fonts",
  "Worker", "SharedWorker", "indexedDB", "caches", "BroadcastChannel", "chrome", "postMessage", "onmessage", "close",
];

function disable(target: object, key: string): void {
  // Shadowing just the global would leave the native getter or method available on its prototype.
  for (let owner: object | null = target; owner; owner = Reflect.getPrototypeOf(owner)) {
    if (Object.hasOwn(owner, key)) {
      Object.defineProperty(owner, key, { value: undefined, configurable: false, writable: false });
    }
  }
  Object.defineProperty(target, key, { value: undefined, configurable: false, writable: false });
}

function connect(port: MessagePort): void {
  // Bundle code shares the worker's intrinsics. Retain the native operations without giving
  // bundle code the ability to replace them or observe the private port through a prototype.
  const send = port.postMessage.bind(port) as (reply: ScriptWorkerReply) => void;
  // Both of these methods are called below with an explicit receiver via Reflect.apply.
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const readData = Object.getOwnPropertyDescriptor(MessageEvent.prototype, "data")?.get;
  if (!readData) throw new Error("Script worker message accessor is unavailable.");
  const apply = Reflect.apply;
  const own = Object.hasOwn;
  const describe = Reflect.getOwnPropertyDescriptor;
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const slice = String.prototype.slice;
  const WorkerError = Error;
  const factories = new Map<string, () => unknown>();
  const getFactory = factories.get.bind(factories);
  const setFactory = factories.set.bind(factories);
  const contexts = new Map<string, Record<string, unknown>>();
  const getContext = contexts.get.bind(contexts);
  const setContext = contexts.set.bind(contexts);

  function failureMessage(error: unknown): string {
    try {
      const message: unknown = typeof error === "object" && error !== null ?
        describe(error, "message")?.value : error;
      if (typeof message === "string") return apply<string, [number, number], string>(slice, message, [0, 400]);
    } catch {
      // Inspecting a thrown proxy can itself throw.
    }
    return "Script failed.";
  }

  async function loadFactory(moduleId: string, url: string): Promise<void> {
    if (getFactory(moduleId)) return;
    const module: unknown = await import(/* @vite-ignore */ url);
    if (!module || typeof module !== "object" || !("default" in module) || typeof module.default !== "function") {
      throw new WorkerError("Script module has no factory.");
    }
    setFactory(moduleId, module.default as () => unknown);
  }

  async function execute(request: ScriptWorkerRequest): Promise<unknown> {
    switch (request.kind) {
      case "load":
        return loadFactory(request.moduleId, request.url);
      case "instantiate": {
        const factory = getFactory(request.moduleId);
        if (!factory) throw new WorkerError("Script module is not loaded.");
        const instance = factory();
        if (!instance || typeof instance !== "object") throw new WorkerError("Script factory did not return exports.");
        setContext(request.contextId, instance as Record<string, unknown>);
        return undefined;
      }
      case "invoke": {
        const context = getContext(request.contextId);
        if (!context || !own(context, request.exportName)) throw new WorkerError("Script export is unavailable.");
        const handler = context[request.exportName];
        if (typeof handler !== "function") throw new WorkerError("Script export is not a function.");
        return apply(handler, undefined, request.args) as unknown;
      }
    }
  }

  async function respond(request: ScriptWorkerRequest): Promise<void> {
    try {
      const value = await execute(request);
      try {
        send({ kind: "result", id: request.id, value });
      } catch {
        send({ kind: "error", id: request.id, message: "Script returned a value that could not be copied." });
      }
    } catch (error) {
      send({ kind: "error", id: request.id, message: failureMessage(error) });
    }
  }

  for (const key of removedGlobals) disable(scope, key);
  disable(scope.navigator, "storage");
  port.addEventListener("message", (event) => {
    const request = apply(readData, event, []) as ScriptWorkerRequest;
    void respond(request);
  });
  port.start();
}

scope.addEventListener("message", (event) => {
  const port = event.ports[0];
  if (!port) throw new Error("Script worker requires a private message port.");
  connect(port);
}, { once: true });
