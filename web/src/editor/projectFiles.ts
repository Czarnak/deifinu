import type { BundleEntry } from "../bundle";
import type { WorkspaceAdjustment } from "./workspaceIntake";

export interface ProjectFile {
  path: string;
  version: string;
  size?: number;
  readBytes(): Promise<Uint8Array<ArrayBuffer>>;
}

export interface ProjectChange {
  path: string;
  bytes: Uint8Array<ArrayBuffer> | null;
}

export interface ProjectSnapshot {
  name: string;
  recoveryKey: string;
  nativeSessionId?: string;
  /** Transient creation report. The saved source and baseline carry the actual changes. */
  workspaceAdjustments?: readonly WorkspaceAdjustment[];
  files: readonly ProjectFile[];
  save?(changes: readonly ProjectChange[]): Promise<ProjectSnapshot>;
  /** Rescan before a script submission, even when there is no watcher event. */
  checkFresh?(): Promise<ProjectSnapshot | null>;
  reload?(): Promise<ProjectSnapshot | null>;
  acceptReload?(overlays?: readonly ProjectChange[]): Promise<ProjectSnapshot>;
  /** Retry reads without reusing a failed preview's cached bytes or changing the accepted session. */
  resetPreviewCache?(overlays?: readonly ProjectChange[]): ProjectSnapshot;
  close?(): Promise<void>;
}

export interface ProjectRecovery {
  versions: Record<string, string>;
  changes: readonly ProjectChange[];
}

export async function projectVersion(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("").toUpperCase();
}

export function projectVersions(project: ProjectSnapshot): Record<string, string> {
  return Object.fromEntries(project.files.map(({ path, version }) => [path, version]));
}

function sameVersions(project: ProjectSnapshot, expected: Record<string, string>): boolean {
  return project.files.length === Object.keys(expected).length &&
    project.files.every(({ path, version }) => Object.hasOwn(expected, path) && expected[path] === version);
}

export function sameProjectFiles(left: ProjectSnapshot, right: ProjectSnapshot): boolean {
  return left.recoveryKey === right.recoveryKey && sameVersions(left, projectVersions(right));
}

export async function projectRecoveryState(project: ProjectSnapshot, recovery: ProjectRecovery) {
  if (sameVersions(project, recovery.versions)) return "available";

  // The host may have finished writing before the UI could remove the draft.
  const savedVersions = Object.assign(Object.create(null) as Record<string, string>, recovery.versions);
  for (const { path, bytes } of recovery.changes) {
    if (bytes === null) delete savedVersions[path];
    else savedVersions[path] = await projectVersion(bytes);
  }
  return sameVersions(project, savedVersions) ? "saved" : "conflict";
}

export function projectEntries(
  project: ProjectSnapshot | Pick<ProjectSnapshot, "files">, changes: readonly ProjectChange[] = [],
): BundleEntry[] {
  const files = new Map<string, BundleEntry>();
  const decoder = new TextDecoder();
  for (const file of project.files) {
    const { size } = file;
    files.set(file.path, {
      path: file.path,
      ...(size !== undefined && { byteLength: () => Promise.resolve(size) }),
      readBytes: () => file.readBytes(),
      read: async () => decoder.decode(await file.readBytes()),
    });
  }
  for (const { path, bytes } of changes) {
    if (bytes === null) files.delete(path);
    else files.set(path, {
      path,
      byteLength: () => Promise.resolve(bytes.byteLength),
      readBytes: () => Promise.resolve(bytes),
      read: () => Promise.resolve(decoder.decode(bytes)),
    });
  }
  return [...files.values()];
}

/** Repeated edits to a file collapse to one change relative to the version originally opened. */
export async function mergeProjectChanges(
  project: ProjectSnapshot,
  previous: readonly ProjectChange[],
  edits: readonly ProjectChange[],
): Promise<ProjectChange[]> {
  const versions = projectVersions(project);
  const pending = new Map(previous.map((edit) => [edit.path, edit]));
  for (const edit of edits) {
    const before = Object.hasOwn(versions, edit.path) ? versions[edit.path] : undefined;
    const after = edit.bytes === null ? undefined : await projectVersion(edit.bytes);
    if (before === after) pending.delete(edit.path);
    else pending.set(edit.path, edit);
  }
  return [...pending.values()];
}

/** Capture the bytes an edit replaces so undo can also restore them after a save. */
export async function invertProjectChanges(
  project: ProjectSnapshot,
  previous: readonly ProjectChange[],
  edits: readonly ProjectChange[],
): Promise<ProjectChange[]> {
  const pending = new Map(previous.map(({ path, bytes }) => [path, bytes]));
  const files = new Map(project.files.map((file) => [file.path, file]));
  const inverse: ProjectChange[] = [];
  for (const { path } of edits) {
    const bytes = pending.has(path) ? pending.get(path) : await files.get(path)?.readBytes();
    inverse.push({ path, bytes: bytes ?? null });
  }
  return inverse;
}
