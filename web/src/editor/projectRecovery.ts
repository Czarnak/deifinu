import type { ProjectRecovery } from "./projectFiles";

export type StoredProjectRecovery = ProjectRecovery & { id: string };

interface RememberedDirectory {
  key: string;
  handle: FileSystemDirectoryHandle;
}

const databaseName = "deifinu-project-editor";
const draftStore = "drafts";
const directoryStore = "directories";

function openRecoveryDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(draftStore);
      request.result.createObjectStore(directoryStore, { keyPath: "key" });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Cannot open recovery storage."));
  });
}

async function recoveryRequest<T>(
  store: string,
  mode: IDBTransactionMode,
  action: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const database = await openRecoveryDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      const options = mode === "readwrite" ? { durability: "strict" as const } : undefined;
      const transaction = database.transaction(store, mode, options);
      const request = action(transaction.objectStore(store));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error ?? request.error ?? new Error("Recovery storage was interrupted."));
    });
  } finally {
    database.close();
  }
}

export async function readProjectRecovery(key: string): Promise<StoredProjectRecovery | null> {
  const recovery = await recoveryRequest(draftStore, "readonly", (store) =>
    store.get(key) as IDBRequest<StoredProjectRecovery | undefined>);
  return recovery ?? null;
}

async function updateProjectRecovery<T>(
  key: string,
  update: (current: StoredProjectRecovery | undefined, store: IDBObjectStore) => T,
): Promise<T> {
  const database = await openRecoveryDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(draftStore, "readwrite", { durability: "strict" });
      const store = transaction.objectStore(draftStore);
      const request = store.get(key) as IDBRequest<StoredProjectRecovery | undefined>;
      let updated: T;
      let failure: unknown;
      // Check and change the draft in the same transaction, before IndexedDB
      // makes the transaction inactive when the request handler returns.
      request.onsuccess = () => {
        try {
          updated = update(request.result, store);
        } catch (error) {
          failure = error;
          transaction.abort();
        }
      };
      transaction.oncomplete = () => resolve(updated);
      transaction.onabort = () => reject(failure instanceof Error
        ? failure : transaction.error ?? request.error ?? new Error("Recovery storage was interrupted."));
    });
  } finally {
    database.close();
  }
}

export function writeProjectRecovery(
  key: string,
  recovery: ProjectRecovery,
  expectedId: string | null,
): Promise<StoredProjectRecovery> {
  return updateProjectRecovery(key, (current, store) => {
    if ((current?.id ?? null) !== expectedId) {
      throw new Error("Another editor window updated this project's recovery copy. Reopen the project before editing.");
    }
    const updated = { ...recovery, id: crypto.randomUUID() };
    store.put(updated, key);
    return updated;
  });
}

export function clearProjectRecovery(key: string, expectedId: string): Promise<void> {
  return updateProjectRecovery(key, (current, store) => {
    if (current?.id === expectedId) store.delete(key);
  });
}

/** Match the selected directory by handle, even after CLI changes or a same-named copy. */
export async function directoryRecoveryKey(handle: FileSystemDirectoryHandle): Promise<string> {
  async function remember(): Promise<string> {
    const remembered = await recoveryRequest(directoryStore, "readonly", (store) =>
      store.getAll() as IDBRequest<RememberedDirectory[]>);
    for (const previous of remembered) {
      if (await handle.isSameEntry(previous.handle)) return previous.key;
    }
    const key = `directory:${crypto.randomUUID()}`;
    await recoveryRequest(directoryStore, "readwrite", (store) => store.put({ key, handle }));
    return key;
  }

  return navigator.locks
    ? navigator.locks.request("deifinu-editor-directory-identity", remember)
    : remember();
}
