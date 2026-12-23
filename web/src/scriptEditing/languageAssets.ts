type AssetStatus = "pending" | "ready" | "failed";
type StartWorker = () => Worker;

const unavailable = "Script assistance could not load. Reconnect and retry. Save your changes before reloading.";

// Keep the factory for the lifetime of the page, independently of any project
// or worker. A restart after disconnecting must need no new asset request.
export function languageAssetLoader(load: () => Promise<StartWorker>) {
  const listeners = new Set<() => void>();
  let state: AssetStatus = "pending";
  let preparation: Promise<void> | undefined;
  let start: StartWorker | undefined;

  function update(next: AssetStatus) {
    if (state === next) return;
    state = next;
    for (const listener of listeners) listener();
  }

  async function download() {
    // Dynamic imports cannot be cancelled. A late result must not replace a
    // subsequent attempt, and a stalled request must leave editing available.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(unavailable)), 45_000);
      });
      start = await Promise.race([Promise.resolve().then(load), deadline]);
    } catch {
      preparation = undefined;
      update("failed");
      throw new Error(unavailable);
    } finally {
      clearTimeout(timer);
    }
    update("ready");
  }

  function prepare() {
    if (preparation) return preparation;
    preparation = download();
    update("pending");
    return preparation;
  }

  return {
    prepare,
    status: () => state,
    subscribe(this: void, listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async create(this: void) {
      // Only a deliberate retry via prepare() may repeat a failed download.
      if (state === "pending") await prepare();
      if (!start) throw new Error(unavailable);
      return start();
    },
  };
}

// Vite emits a local script containing the entire Blob worker, declarations
// and help. The worker itself starts only when a script requests assistance.
const assets = languageAssetLoader(async () => {
  const { default: WorkerConstructor } = await import("../language/service.worker?worker&inline");
  return () => new WorkerConstructor();
});

export const prepareLanguageAssets = assets.prepare;
export const createLanguageWorker = assets.create;
export const getLanguageAssetStatus = assets.status;
export const subscribeLanguageAssets = assets.subscribe;
