import type { BundleEntry } from "./types";

/** Entries for the files chosen with a folder input (`webkitdirectory`). */
export function entriesFromFileList(
  files: Iterable<File> | ArrayLike<File>,
): BundleEntry[] {
  return Array.from(files, (file) => ({
    path: file.webkitRelativePath || file.name,
    byteLength: () => Promise.resolve(file.size),
    read: () => file.text(),
    readBytes: async () => new Uint8Array(await file.arrayBuffer()),
  }));
}
