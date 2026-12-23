import type { ModuleFact } from "../language/contracts";
import { sameRevision, type Reply, type Request, type Result, type Task } from "../language/protocol";

interface Job {
  task: Task;
  current: () => boolean;
  resolve: (value: Result | undefined) => void;
  recovering: () => void;
}

interface IndexHealth {
  revision: number;
  startupFailures: number;
  unavailable: boolean;
  failures: Map<string, number>;
  isolated: Map<string, { module: ModuleFact; confirmed: boolean }>;
}

const limited = "Some draft modules were skipped after a worker failure. Edit them or restart assistance to retry.";
const moduleId = (module: ModuleFact) => module.draftId ?? module.path;

/** Leave unavailable modules in the index so an applied namesake cannot take their place. */
function reduced(task: Task, omit: (entry: ModuleFact) => boolean) {
  let partial = false;
  const overlays = (task.overlays ?? []).map(entry => {
    if (entry.source === undefined || !omit(entry)) return entry;
    partial = true;
    const descriptor = { ...entry };
    delete descriptor.source;
    return descriptor;
  });
  return { task: { ...task, overlays }, partial };
}

// Overlay facts are rebuilt for every request. Match the actual submitted text and metadata,
// independently of the dependency counter shared by all open drafts on this device.
function refreshIsolation(state: IndexHealth, task: Task) {
  if (!state.isolated.size) return;
  const pending = new Set(state.isolated.keys());
  for (const entry of task.overlays ?? []) {
    const id = moduleId(entry);
    const saved = state.isolated.get(id)?.module;
    if (saved && saved.path === entry.path && saved.name === entry.name && saved.source === entry.source) pending.delete(id);
  }
  for (const id of pending) state.isolated.delete(id);
}

// One in-flight operation gives each deadline an owner. A completion can jump the
// queue without interrupting an unrelated draft or charging it for another stall.
export class LanguageChannel {
  private worker: Worker | undefined;
  private acknowledged = false;
  private generation = 0;
  private sequence = 0;
  private disposed = false;
  private running = false;
  private readonly queue: Job[] = [];
  private readonly indexes = new Map<string, IndexHealth>();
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
        const job = this.queue.shift()!;
        const result = await this.process(job);
        job.resolve(!this.disposed && job.current() ? result : undefined);
      }
    } finally { this.running = false; }
  }

  private async process(job: Job): Promise<Result | undefined> {
    const { task, current, recovering } = job;
    if (this.disposed || !current()) return;
    const index = JSON.stringify([task.project, task.device]);
    let state = this.indexes.get(index);
    if (!state || state.revision !== task.revision) {
      state = { revision: task.revision, startupFailures: 0, unavailable: false, failures: new Map(), isolated: new Map() };
      this.indexes.set(index, state);
    }
    const syntax = task.kind === "syntax";
    const key = JSON.stringify([task.document, task.draft, syntax]);
    if (state.startupFailures >= 2 || (!syntax && state.unavailable) || state.failures.get(key) === 2) return;
    if (!syntax) refreshIsolation(state, task);
    const isolated = syntax ? undefined : state.isolated.get(task.document);
    if (isolated?.confirmed || (isolated && task.kind !== "analysis")) return;
    // A suspect from another document's failed batch gets one isolated check of its own.
    let failures = isolated ? 1 : state.failures.get(key) ?? 0;
    const provisional: string[] = [];
    while (!this.disposed && current() && failures < 2) {
      const view = syntax ? { task, partial: false } : reduced(task, entry =>
        moduleId(entry) !== task.document && (failures > 0 || state.isolated.has(moduleId(entry))));
      const result = await this.send(job, state, view.task);
      if (result) {
        state.failures.delete(key);
        if (!syntax) state.isolated.delete(task.document);
        return view.partial ? { ...result, partial: [...(result.partial ?? []), limited] } : result;
      }
      if (this.disposed || state.startupFailures >= 2) return;
      state.failures.set(key, ++failures);
      if (state.failures.size > 256) state.failures.delete(state.failures.keys().next().value!);
      if (failures === 2) {
        // The active revision still failed alone. Release unrelated healthy overlays immediately.
        for (const id of provisional) state.isolated.delete(id);
        const owner = task.overlays?.find(entry => moduleId(entry) === task.document);
        if (!syntax && owner) state.isolated.set(task.document, { module: owner, confirmed: true });
        return;
      }
      if (current()) recovering();
      if (syntax) continue;

      // The first stall can come from any overlay in the shared TS program. Until the
      // next isolated check, keep its source out of other callers' automatic retries.
      for (const module of view.task.overlays ?? []) {
        if (module.source === undefined) continue;
        const id = moduleId(module);
        provisional.push(id);
        state.isolated.set(id, { module, confirmed: false });
      }
      if (!current()) return;
      // Separate a device-wide index failure from a bad active script. This synthetic
      // request is never published. Syntax requests remain independent of this gate.
      const { project, revision, dependencies, device, facts } = task;
      const probe: Task = { project, revision, dependencies, device, document: "", draft: 0,
        kind: "analysis", input: { kind: "global", path: "", text: "", original: "" },
        ...(facts && { facts }), overlays: reduced(task, () => true).task.overlays };
      if (!await this.send(job, state, probe)) {
        state.unavailable = true;
        return;
      }
    }
  }

  private async send(job: Job, state: IndexHealth, task: Task) {
    while (!this.disposed && job.current() && state.startupFailures < 2) {
      const outcome = await this.attempt(task);
      if (outcome && outcome !== "startup") {
        state.startupFailures = 0;
        return outcome;
      }
      this.stop();
      if (outcome !== "startup") return;
      if (++state.startupFailures < 2 && !this.disposed && job.current()) job.recovering();
    }
  }

  private attempt(task: Task) {
    const { project, revision, document, draft, device, dependencies, ...payload } = task;
    const generation = this.generation;
    const stamp = { project, revision, document, draft, device, dependencies, generation, request: ++this.sequence };
    return new Promise<Result | "startup" | undefined>(resolve => {
      let started = false;
      const finish = (result?: Result) => {
        if (this.cancel !== cancel) return;
        this.cancel = undefined;
        clearTimeout(timer);
        resolve(started ? result : "startup");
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
        started = true;
        const index = JSON.stringify([project, revision, device]);
        const overlay = JSON.stringify([index, dependencies, payload.overlays?.map(module => module.source !== undefined)]);
        const request: Request = { ...payload, stamp };
        if (task.kind === "syntax" || index === this.index) delete request.facts;
        if (task.kind === "syntax" || overlay === this.overlay) delete request.overlays;
        worker.onerror = event => {
          event.preventDefault();
          // A worker can report a load error asynchronously after its constructor returned.
          if (!this.acknowledged) started = false;
          cancel();
        };
        worker.onmessageerror = cancel;
        worker.onmessage = ({ data }: MessageEvent<Reply>) => {
          if (this.cancel !== cancel || generation !== this.generation || stamp.request !== data?.stamp?.request ||
            generation !== data.stamp.generation || !sameRevision(stamp, data.stamp)) return;
          this.acknowledged = true;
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
    this.acknowledged = false;
    this.index = this.overlay = "";
  }

  dispose() {
    this.disposed = true;
    this.indexes.clear();
    this.stop();
    for (const job of this.queue.splice(0)) job.resolve(undefined);
  }
}
