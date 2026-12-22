import { sameRevision, type Reply, type Request, type Result, type Task } from "../language/protocol";

interface Job {
  task: Task;
  current: () => boolean;
  resolve: (value: Result | undefined) => void;
  recovering: () => void;
}

// One in-flight operation gives each deadline an owner. A completion can jump the
// queue without interrupting an unrelated draft or charging it for another stall.
export class LanguageChannel {
  private worker: Worker | undefined;
  private generation = 0;
  private sequence = 0;
  private disposed = false;
  private running = false;
  private readonly queue: Job[] = [];
  private readonly failures = new Map<string, number>();
  private cancel: (() => void) | undefined;
  private index = "";
  private overlay = "";

  constructor(private readonly create: () => Promise<Worker>, private readonly timeout = 5000) {}

  request(task: Task, current = () => true, recovering = () => {}): Promise<Result | undefined> {
    if (this.disposed || !current()) return Promise.resolve(undefined);
    return new Promise(resolve => {
      const job = { task, current, resolve, recovering };
      if (task.kind === "analysis" || task.kind === "syntax") this.queue.push(job);
      else this.queue.unshift(job);
      void this.run();
    });
  }

  private async run() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length) {
        const { task, current, resolve, recovering } = this.queue.shift()!;
        const key = JSON.stringify([task.project, task.revision, task.device, task.document, task.draft,
          task.dependencies, task.kind === "syntax"]);
        let result: Result | undefined;
        while (!this.disposed && current() && (this.failures.get(key) ?? 0) < 2) {
          result = await this.attempt(task);
          if (result) break;
          this.stop();
          const failures = (this.failures.get(key) ?? 0) + 1;
          this.failures.set(key, failures);
          if (this.failures.size > 256) this.failures.delete(this.failures.keys().next().value!);
          if (failures === 1 && current() && !this.disposed) recovering();
        }
        resolve(!this.disposed && current() ? result : undefined);
      }
    } finally { this.running = false; }
  }

  private attempt(task: Task) {
    const { project, revision, document, draft, device, dependencies, ...payload } = task;
    const generation = this.generation;
    const stamp = { project, revision, document, draft, device, dependencies, generation, request: ++this.sequence };
    return new Promise<Result | undefined>(resolve => {
      const finish = (result?: Result) => {
        if (this.cancel !== cancel) return;
        this.cancel = undefined;
        clearTimeout(timer);
        resolve(result);
      };
      const cancel = () => finish();
      const timer = setTimeout(cancel, this.timeout);
      this.cancel = cancel;
      const send = async () => {
        const worker = this.worker ?? await this.create();
        if (this.cancel !== cancel || generation !== this.generation) {
          worker.terminate();
          return;
        }
        this.worker = worker;
        const index = JSON.stringify([project, revision, device]);
        const overlay = JSON.stringify([index, dependencies]);
        const request: Request = { ...payload, stamp };
        if (index === this.index) delete request.facts;
        if (overlay === this.overlay) delete request.overlays;
        worker.onerror = event => { event.preventDefault(); cancel(); };
        worker.onmessageerror = cancel;
        worker.onmessage = ({ data }: MessageEvent<Reply>) => {
          if (generation !== this.generation || stamp.request !== data?.stamp?.request ||
            generation !== data.stamp.generation || !sameRevision(stamp, data.stamp)) return;
          if (data.result) {
            if (request.facts) this.index = index;
            if (request.overlays) this.overlay = overlay;
          }
          finish(data.result);
        };
        worker.postMessage(request);
      };
      void send().catch(cancel);
    });
  }

  private stop() {
    this.generation++;
    this.cancel?.();
    this.worker?.terminate();
    this.worker = undefined;
    this.index = this.overlay = "";
  }

  dispose() {
    this.disposed = true;
    this.stop();
    for (const job of this.queue.splice(0)) job.resolve(undefined);
  }
}
