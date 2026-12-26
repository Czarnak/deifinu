import { projectVersion, type ProjectChange, type ProjectFile } from "./projectFiles";

const manifestPath = "bundle.json";
const metadataPath = ".editor/project.json";
export const projectHistoryPath = ".editor/history.json";
const lockPath = ".editor/write.lock";
const exclusiveWrite: FileSystemCreateWritableOptions & { mode: "exclusive" } = { mode: "exclusive" };

export function isProjectPath(path: string): boolean {
  return path.split("/").every((segment) => segment.length > 0
    && !/[<>:"\\|?*]/.test(segment)
    && !/[.\s]$/u.test(segment)
    && [...segment].every((character) => character.charCodeAt(0) >= 32));
}

export function isTransientProjectPath(path: string): boolean {
  const key = path.toLowerCase();
  return key === lockPath || key === ".editor/transaction" || key.startsWith(".editor/transaction/");
}

function isMissing(error: unknown): boolean {
  return error instanceof DOMException && error.name === "NotFoundError";
}

async function assertNoInterruptedTransaction(root: FileSystemDirectoryHandle): Promise<void> {
  try {
    const editor = await root.getDirectoryHandle(".editor");
    await editor.getDirectoryHandle("transaction");
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  throw new Error("A desktop or CLI save is in progress or needs recovery. Open the project in Deifinu or the CLI before saving here.");
}

async function assertNativeLockReadable(root: FileSystemDirectoryHandle): Promise<void> {
  try {
    const editor = await root.getDirectoryHandle(".editor");
    const lock = await editor.getFileHandle("write.lock");
    // On Windows a running desktop or CLI transaction holds this file exclusively.
    await (await lock.getFile()).arrayBuffer();
  } catch (error) {
    if (isMissing(error)) return;
    throw new Error("The desktop or CLI is using the project. Open it again after the other operation finishes.", { cause: error });
  }
}

function fileReader(file: File): ProjectFile["readBytes"] {
  return async () => new Uint8Array(await file.arrayBuffer());
}

// Directory enumeration is unordered. Inspect the same manifest bytes we hash before
// deciding which custom views to retain, buffering only root handles, never asset bytes.
async function* manifestFirst(root: FileSystemDirectoryHandle) {
  const pending = [];
  for await (const entry of root.entries()) {
    if (entry[0] === manifestPath) yield entry;
    else pending.push(entry);
  }
  yield* pending;
}

/** Snapshot all project files so a later compare includes resources as well as edited source. */
export async function readProjectDirectory(root: FileSystemDirectoryHandle): Promise<ProjectFile[]> {
  await assertNativeLockReadable(root);
  await assertNoInterruptedTransaction(root);
  const files: ProjectFile[] = [];
  const names = new Set<string>();
  let views: ReadonlySet<string> | undefined;
  async function visit(directory: FileSystemDirectoryHandle, prefix: string): Promise<void> {
    for await (const [name, handle] of prefix ? directory.entries() : manifestFirst(directory)) {
      const path = prefix + name;
      if (isTransientProjectPath(path)) continue;
      const key = path.toLowerCase();
      if (!isProjectPath(path) || names.has(key)) {
        throw new Error(`The project folder contains an invalid or duplicate path: ${path}.`);
      }
      names.add(key);
      if (handle.kind === "directory") {
        await visit(handle, `${path}/`);
      } else {
        const file = await handle.getFile();
        const read = fileReader(file);
        const bytes = await read();
        if (path === manifestPath) {
          try { views = new Set(screenPaths(bytes)); }
          catch { /* Leave invalid manifests to project validation or the stale-file comparison. */ }
        }
        // A browser File can become unreadable on replacement. Retain the text needed to
        // rebase edits, keeping binary assets and the original TIA baseline file-backed.
        const editable = path === manifestPath || path === metadataPath || (views?.has(path) && !key.startsWith(".editor/")) ||
          /^(?:source\/.+\.(?:yml|js)|screens\/.+\.json)$/iu.test(path);
        files.push({ path, version: await projectVersion(bytes), size: file.size,
          readBytes: editable ? () => Promise.resolve(bytes) : read });
      }
    }
  }
  await visit(root, "");
  await assertNoInterruptedTransaction(root);
  await assertNativeLockReadable(root);
  return files;
}

function changedOnDisk(path: string): Error {
  return new Error(`${path} changed on disk. Reopen the project before saving.`);
}

function compareFiles(expected: ReadonlyMap<string, string>, current: readonly ProjectFile[]): void {
  for (const file of current) {
    if (file.version !== expected.get(file.path)) throw changedOnDisk(file.path);
  }
  if (expected.size !== current.length) {
    const present = new Set(current.map(({ path }) => path));
    const missing = [...expected.keys()].find((path) => !present.has(path));
    throw changedOnDisk(missing ?? "The project");
  }
}

async function parentDirectory(root: FileSystemDirectoryHandle, path: string, create: boolean) {
  const parts = path.split("/");
  const name = parts.pop()!;
  let directory = root;
  for (const part of parts) {
    directory = await directory.getDirectoryHandle(part, { create });
  }
  return { directory, name };
}

async function getProjectFile(root: FileSystemDirectoryHandle, path: string): Promise<File | null> {
  try {
    const { directory, name } = await parentDirectory(root, path, false);
    return await (await directory.getFileHandle(name)).getFile();
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

async function getCurrentVersion(root: FileSystemDirectoryHandle, path: string): Promise<string | null> {
  const file = await getProjectFile(root, path);
  return file === null ? null : projectVersion(new Uint8Array(await file.arrayBuffer()));
}

interface SaveAttempt {
  path: string;
  before: Uint8Array<ArrayBuffer> | null;
  version: string;
  handle?: FileSystemFileHandle;
  phase?: "closing" | "closed";
}

async function writeFile(
  root: FileSystemDirectoryHandle,
  path: string,
  expected: string | null,
  bytes: Uint8Array<ArrayBuffer>,
  attempt?: SaveAttempt,
): Promise<void> {
  await assertNativeLockReadable(root);
  await assertNoInterruptedTransaction(root);
  if (await getCurrentVersion(root, path) !== expected) throw changedOnDisk(path);
  const { directory, name } = await parentDirectory(root, path, true);
  const handle = await directory.getFileHandle(name, { create: expected === null });
  if (attempt) attempt.handle = handle; // A create has already published an empty placeholder.
  const newFileVersion = expected === null ? await projectVersion(new Uint8Array()) : expected;
  const writable = await handle.createWritable(exclusiveWrite);
  try {
    await writable.write(bytes);
    await assertNativeLockReadable(root);
    await assertNoInterruptedTransaction(root);
    if (await getCurrentVersion(root, path) !== newFileVersion) throw changedOnDisk(path);
    if (attempt) attempt.phase = "closing"; // close can reject after the new bytes become visible.
    await writable.close();
    if (attempt) attempt.phase = "closed";
  } catch (error) {
    await writable.abort().catch(() => undefined);
    throw error;
  }
}

async function compensate(root: FileSystemDirectoryHandle, attempt: SaveAttempt): Promise<void> {
  const { path, before, version, handle, phase } = attempt;
  if (!handle || (!phase && before !== null)) return;
  await assertNativeLockReadable(root);
  await assertNoInterruptedTransaction(root);
  const { directory, name } = await parentDirectory(root, path, false);
  const current = await directory.getFileHandle(name);
  if (!await current.isSameEntry(handle)) throw changedOnDisk(path);
  const original = await projectVersion(before ?? new Uint8Array());
  const observed = await getCurrentVersion(root, path);
  if (before === null) {
    // Remove only our untouched placeholder or the exact version we attempted to commit.
    const placeholder = phase !== "closed" && observed === original;
    if (!placeholder && !(phase && observed === version)) throw changedOnDisk(path);
    await directory.removeEntry(name);
  } else if (observed !== original) {
    if (observed !== version) throw changedOnDisk(path);
    await writeFile(root, path, version, before);
  }
}

function screenPaths(bytes: Uint8Array<ArrayBuffer>): string[] {
  const manifest = JSON.parse(new TextDecoder().decode(bytes)) as { contents?: { screens?: unknown } };
  const screens = manifest.contents?.screens;
  return Array.isArray(screens) ? screens.filter((path): path is string => typeof path === "string") : [];
}

function changeOrder(change: ProjectChange): number {
  if (change.path === manifestPath) return 2;
  if (change.path === metadataPath || change.path === projectHistoryPath) return 1;
  return 0;
}

export async function saveProjectDirectory(
  root: FileSystemDirectoryHandle,
  recoveryKey: string,
  files: readonly ProjectFile[],
  changes: readonly ProjectChange[],
): Promise<ProjectFile[]> {
  const writes = changes.filter((change): change is ProjectChange & { bytes: Uint8Array<ArrayBuffer> } => change.bytes !== null);
  if (writes.length !== changes.length) {
    throw new Error("Download the project ZIP to save changes that rename or delete files.");
  }

  async function save(): Promise<ProjectFile[]> {
    const expected = new Map(files.map(({ path, version }) => [path, version]));
    const disk = await readProjectDirectory(root);
    compareFiles(expected, disk);
    const previous = new Map(disk.map((file) => [file.path, file]));
    const manifest = previous.get(manifestPath);
    if (!manifest) throw changedOnDisk(manifestPath);
    const views = new Set(screenPaths(await manifest.readBytes()));
    const nextManifest = writes.find(({ path }) => path === manifestPath)?.bytes;
    if (nextManifest) screenPaths(nextManifest).forEach((path) => views.add(path));
    const pending = new Set<string>();
    const names = new Map(disk.map(({ path }) => [path.toLowerCase(), path]));
    for (const { path } of writes) {
      const key = path.toLowerCase();
      const writable = path === manifestPath || path === metadataPath || path === projectHistoryPath
        || /^source\/|^screens\/|^reports\//.test(path) || views.has(path);
      if (!isProjectPath(path) || isTransientProjectPath(path) || !writable
        || (key.startsWith(".editor/") && path !== metadataPath && path !== projectHistoryPath)
        || (names.has(key) && names.get(key) !== path) || pending.has(key)) {
        throw new Error(`The project file cannot be saved: ${path}.`);
      }
      pending.add(key);
    }

    const attempts: SaveAttempt[] = [];
    let writing: string | null = null;
    try {
      for (const { path, bytes } of writes.toSorted((left, right) => changeOrder(left) - changeOrder(right))) {
        writing = path;
        const oldFile = previous.get(path);
        const before = oldFile ? await oldFile.readBytes() : null;
        const version = await projectVersion(bytes);
        const attempt = { path, version, before };
        attempts.push(attempt);
        await writeFile(root, path, oldFile?.version ?? null, bytes, attempt);
        expected.set(path, version);
      }
      writing = null;
      const saved = await readProjectDirectory(root);
      compareFiles(expected, saved);
      return saved;
    } catch (error) {
      const failures: string[] = [];
      for (const attempt of attempts.reverse()) {
        try {
          await compensate(root, attempt);
        } catch {
          failures.push(attempt.path);
        }
      }
      if (failures.length) {
        // A conflict can stop the current file before close, or surface during final verification.
        if (writing && !failures.includes(writing)) failures.unshift(writing);
        const detail = !writing && error instanceof Error ? error.message + " " : "";
        throw new Error(`The save was interrupted. ${detail}Reopen the project and check these files: ${failures.join(", ")}. `
          + "Download the project ZIP to keep your draft.", { cause: error });
      }
      throw error;
    }
  }
  return navigator.locks ? navigator.locks.request(`deifinu-editor-write:${recoveryKey}`, save) : save();
}
