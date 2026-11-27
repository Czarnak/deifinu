import type { BundleEntry } from "./types";

/** Entries for the files chosen with a folder input (`webkitdirectory`). */
export function entriesFromFileList(
  files: Iterable<File> | ArrayLike<File>,
): BundleEntry[] {
  return Array.from(files, (file) => ({
    path: file.webkitRelativePath || file.name,
    read: () => file.text(),
  }));
}
