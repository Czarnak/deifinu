import InlineScriptWorker from "./scriptWorkerBootstrap?worker&inline";

type ScriptCommand =
  | { kind: "load"; moduleId: string; url: string }
  | { kind: "instantiate"; moduleId: string; contextId: string }
  | { kind: "invoke"; contextId: string; exportName: string; args: readonly unknown[] };

export type ScriptWorkerRequest = ScriptCommand & { id: number };
export type ScriptWorkerReply =
  | { kind: "result"; id: number; value: unknown }
  | { kind: "error"; id: number; message: string };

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

export class ScriptWorker {
  readonly #worker: Worker;
  readonly #port: MessagePort;
  #active: PendingRequest | undefined;
  #closed: Error | undefined;
  #nextId = 0;

  constructor() {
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

  async load(moduleId: string, source: string): Promise<void> {
    const url = URL.createObjectURL(new Blob([source], { type: "text/javascript" }));
    try {
      await this.#request({ kind: "load", moduleId, url });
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
    if (!this.#active || !message || typeof message !== "object" ||
        !("id" in message) || message.id !== this.#active.id || !("kind" in message)) {
      return;
    }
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

  #stop(error: Error): void {
    if (this.#closed) return;
    this.#closed = error;
    this.#port.close();
    this.#worker.terminate();
    this.#takeActive()?.reject(error);
  }
}
