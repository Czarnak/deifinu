import type { BundleEntry } from "./types";

/** The part of the browser's `FileSystemEntry` (drag and drop) the reader uses. */
export interface DroppedEntry {
  readonly isFile: boolean;
  readonly isDirectory: boolean;
  readonly name: string;
  /** Present on files. */
  file?(
    onSuccess: (file: File) => void,
    onError?: (error: unknown) => void,
  ): void;
  /** Present on folders. */
  createReader?(): DroppedDirectoryReader;
}

export interface DroppedDirectoryReader {
  /** Delivers the next batch of children; an empty batch means there are no more. */
  readEntries(
    onSuccess: (entries: DroppedEntry[]) => void,
    onError?: (error: unknown) => void,
  ): void;
}

/** The part of `DataTransferItem` the reader uses. */
export interface DroppedItem {
  webkitGetAsEntry(): DroppedEntry | null;
}

function fileOf(entry: DroppedEntry): Promise<File> {
  return new Promise((resolve, reject) => {
    entry.file?.(resolve, reject);
  });
}

function childrenOf(directory: DroppedEntry): Promise<DroppedEntry[]> {
  const reader = directory.createReader?.();
  if (!reader) return Promise.resolve([]);
  return new Promise((resolve, reject) => {
    const children: DroppedEntry[] = [];
    const readNextBatch = (): void => {
      reader.readEntries((batch) => {
        if (batch.length === 0) {
          resolve(children);
          return;
        }
        children.push(...batch);
        readNextBatch();
      }, reject);
    };
    readNextBatch();
  });
}

async function walk(
  entry: DroppedEntry,
  parent: string,
): Promise<BundleEntry[]> {
  const path = parent + entry.name;
  if (entry.isFile) {
    let file: Promise<File> | undefined;
    const getFile = () => (file ??= fileOf(entry));
    return [{
      path,
      byteLength: async () => (await getFile()).size,
      read: async () => (await getFile()).text(),
      readBytes: async () => new Uint8Array(await (await getFile()).arrayBuffer()),
    }];
  }
  const children = await childrenOf(entry);
  const nested = await Promise.all(
    children.map((child) => walk(child, `${path}/`)),
  );
  return nested.flat();
}

/** Entries for everything dropped on the page; folders are read recursively. */
export async function entriesFromDataTransfer(
  items: Iterable<DroppedItem> | ArrayLike<DroppedItem>,
): Promise<BundleEntry[]> {
  // The browser empties the item list when the drop handler returns: take the entries before any await.
  const roots = Array.from(items, (item) => item.webkitGetAsEntry()).filter(
    (root) => root !== null,
  );
  const found = await Promise.all(roots.map((root) => walk(root, "")));
  return found.flat();
}
