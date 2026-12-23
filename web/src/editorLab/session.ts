import type { Answer, Documents, Query, Request, Response, Surface } from "./contracts";

type Start = (receive: (result: Response) => void, fail: (reason: Error) => void) => {
  send(request: Request): void;
  stop(): void;
};

export class AnalysisSession {
  private worker: ReturnType<Start> | undefined;
  private sequence = 0;
  private readonly pending = new Map<number, (response?: Response, error?: Error) => void>();
  private readonly start: Start;

  constructor(start: Start) {
    this.start = start;
  }

  ask(kind: Query, surface: Surface, documents: Documents, tagCount: number, offset: number) {
    const id = ++this.sequence;
    const worker = this.worker ??= this.start(
      response => this.pending.get(response.id)?.(response),
      error => this.close(error),
    );
    return new Promise<Answer | undefined>((resolve, reject) => {
      const timer = setTimeout(() => this.close(new Error("Analysis timed out. Restart the worker.")), 10000);
      this.pending.set(id, (result, error) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (error) reject(error);
        else if (result && "error" in result) reject(new Error(result.error));
        else resolve(result?.answer);
      });
      worker.send({ id, kind, surface, documents, tagCount, offset });
    });
  }

  invalidate(error?: Error) {
    for (const complete of this.pending.values()) complete(undefined, error);
  }

  close(error?: Error) {
    this.worker?.stop();
    this.worker = undefined;
    this.invalidate(error);
  }
}
