import InlineScriptWorker from "./scriptWorkerBootstrap?worker&inline";
import type { CompiledScriptModule } from "./compileScriptFactory";
import type { ScriptTagDelta, ScriptTagSnapshot } from "./scriptTagMirror";
import type {
  ScriptCommand, ScriptInvocation, ScriptInvocationReport, ScriptTimerOrigin, ScriptTimerReport, ScriptWorkerRequest,
} from "./scriptWorkerProtocol";

export type { ScriptInvocation, ScriptInvocationReport, ScriptTimerReport } from "./scriptWorkerProtocol";

const requestTimeoutMs = 2_000;

export class ScriptWorkerTimeoutError extends Error {
  constructor() {
    super("Script worker exceeded the 2,000 ms time limit.");
    this.name = "ScriptWorkerTimeoutError";
  }
}

interface PendingRequest {
  id: number;
  timer: number;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function validTimerOrigin(value: unknown): value is ScriptTimerOrigin {
  return record(value) && typeof value.timerId === "number" && Number.isSafeInteger(value.timerId) &&
    value.timerId > 0 && typeof value.contextId === "string" && typeof value.scope === "string";
}

function validTagRef(value: unknown): boolean {
  return record(value) && typeof value.scope === "string" && typeof value.path === "string";
}

function validScalar(value: unknown): boolean {
  return typeof value === "boolean" || typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value));
}

function validWrite(value: unknown): boolean {
  return record(value) && typeof value.path === "string" && validTagRef(value.ref) && validScalar(value.value);
}

function validTrace(value: unknown): boolean {
  return record(value) && typeof value.message === "string" && typeof value.severity === "number" &&
    Number.isFinite(value.severity);
}

function validProblem(value: unknown): boolean {
  return record(value) && typeof value.code === "string" && typeof value.message === "string";
}

function validInvocationReport(value: unknown): value is ScriptInvocationReport {
  if (!record(value) || !record(value.effects)) return false;
  const effects = value.effects;
  if (!Array.isArray(effects.reads) || !effects.reads.every(validTagRef) ||
      !Array.isArray(effects.writes) || !effects.writes.every(validWrite) ||
      !Array.isArray(effects.traces) || !effects.traces.every(validTrace) ||
      !Array.isArray(effects.problems) || !effects.problems.every(validProblem)) return false;
  return value.ok === true ? "value" in value :
    value.ok === false && "message" in value && typeof value.message === "string";
}

export class ScriptWorker {
  readonly #worker: Worker;
  readonly #port: MessagePort;
  #active: PendingRequest | undefined;
  #closed: Error | undefined;
  #nextId = 0;
  #activeTimer: { origin: ScriptTimerOrigin; timeout: number } | undefined;

  constructor(private readonly onTimerReport?: (report: ScriptTimerReport) => void) {
    const channel = new MessageChannel();
    this.#port = channel.port1;
    try {
      this.#worker = new InlineScriptWorker({ name: "deifinu-scripts" });
    } catch (error) {
      channel.port1.close();
      channel.port2.close();
      throw error;
    }

    this.#worker.addEventListener("error", (event) => {
      event.preventDefault();
      this.#stop(new Error("Script worker could not start or stopped unexpectedly."));
    });
    this.#port.addEventListener("message", (event: MessageEvent<unknown>) => this.#onReply(event.data));
    this.#port.addEventListener("messageerror", () => this.#stop(new Error("Script worker sent an unreadable reply.")));
    this.#port.start();
    try {
      // The port transfer is the worker's only message on its default channel.
      this.#worker.postMessage(null, [channel.port2]);
    } catch (error) {
      channel.port2.close();
      this.terminate();
      throw error;
    }
  }

  async load(moduleId: string, { source, dependencies, dynamicDependencies }: CompiledScriptModule): Promise<void> {
    const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    try {
      await this.#request({ kind: "load", moduleId, url, dependencies, dynamicDependencies });
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  async instantiate(moduleId: string, contextId: string): Promise<void> {
    await this.#request({ kind: "instantiate", moduleId, contextId });
  }

  invoke(contextId: string, exportName: string, args: readonly unknown[] = []): Promise<unknown> {
    return this.#request({ kind: "invoke", contextId, exportName, args });
  }

  async initialize(snapshot: ScriptTagSnapshot): Promise<void> {
    await this.#request({ kind: "initialize", snapshot });
  }

  async synchronize(update: ScriptTagDelta): Promise<void> {
    await this.#request({ kind: "synchronize", update });
  }

  async invokeScript(invocation: ScriptInvocation): Promise<ScriptInvocationReport> {
    const report = await this.#request({ kind: "invoke-script", invocation });
    if (!validInvocationReport(report)) throw new Error("Script worker sent an invalid invocation result.");
    return report;
  }

  async dropContext(contextId: string): Promise<void> {
    await this.#request({ kind: "drop-context", contextId });
  }

  terminate(): void {
    this.#stop(new Error("Script worker was terminated."));
  }

  #request(command: ScriptCommand): Promise<unknown> {
    if (this.#closed) return Promise.reject(this.#closed);
    if (this.#active) return Promise.reject(new Error("A script worker request is already in progress."));

    return new Promise((resolve, reject) => {
      const id = ++this.#nextId;
      const timer = window.setTimeout(() => this.#stop(new ScriptWorkerTimeoutError()), requestTimeoutMs);
      this.#active = { id, timer, resolve, reject };
      try {
        this.#port.postMessage({ ...command, id } satisfies ScriptWorkerRequest);
      } catch (error) {
        this.#takeActive();
        reject(error instanceof Error ? error : new Error("Script request could not be sent."));
      }
    });
  }

  #onReply(message: unknown): void {
    if (!message || typeof message !== "object" || !("kind" in message) || this.#closed) return;
    if (message.kind === "timer-begin" && "origin" in message && validTimerOrigin(message.origin)) {
      if (this.#activeTimer) return;
      const timeout = window.setTimeout(() => this.#stop(new ScriptWorkerTimeoutError()), requestTimeoutMs);
      this.#activeTimer = { origin: message.origin, timeout };
      return;
    }
    if (message.kind === "timer-done" && "report" in message && validTimerOrigin(message.report)) {
      const active = this.#activeTimer;
      const report = message.report;
      if (!active || active.origin.timerId !== report.timerId || active.origin.scope !== report.scope ||
          active.origin.contextId !== report.contextId) return;
      this.#clearTimerWatchdog();
      if ("result" in report && validInvocationReport(report.result)) this.onTimerReport?.({ ...report, result: report.result });
      return;
    }
    if (!this.#active || !("id" in message) || message.id !== this.#active.id) return;
    if (message.kind === "result" && "value" in message) {
      this.#takeActive()?.resolve(message.value);
    } else if (message.kind === "error" && "message" in message && typeof message.message === "string") {
      this.#takeActive()?.reject(new Error(message.message));
    }
  }

  #takeActive(): PendingRequest | undefined {
    const active = this.#active;
    this.#active = undefined;
    if (active) window.clearTimeout(active.timer);
    return active;
  }

  #clearTimerWatchdog(): void {
    if (this.#activeTimer) window.clearTimeout(this.#activeTimer.timeout);
    this.#activeTimer = undefined;
  }

  #stop(error: Error): void {
    if (this.#closed) return;
    this.#closed = error;
    this.#clearTimerWatchdog();
    this.#port.close();
    this.#worker.terminate();
    this.#takeActive()?.reject(error);
  }
}
