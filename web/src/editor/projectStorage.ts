import type { BundleEntry } from "../bundle/types";
import { isProjectPath, isTransientProjectPath, readProjectDirectory, saveProjectDirectory } from "./projectDirectory";
import {
  projectEntries, projectVersion, sameProjectFiles, type ProjectChange, type ProjectFile, type ProjectSnapshot,
} from "./projectFiles";
import { directoryRecoveryKey } from "./projectRecovery";
import { createProjectZip } from "./projectZip";

type DirectoryPicker = (options?: { mode: "readwrite" }) => Promise<FileSystemDirectoryHandle>;

const manifestPath = "bundle.json";
const metadataPath = ".editor/project.json";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function directoryPicker(): DirectoryPicker | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { showDirectoryPicker?: DirectoryPicker }).showDirectoryPicker?.bind(window);
}

export function canPickBrowserProject(): boolean {
  return directoryPicker() !== undefined;
}

async function projectName(files: readonly ProjectFile[]): Promise<string> {
  const manifest = files.find(({ path }) => path === manifestPath);
  const metadata = files.find(({ path }) => path === metadataPath);
  if (!manifest || !metadata) throw new Error("Choose an editable Deifinu project containing bundle.json and .editor/project.json.");
  const header = JSON.parse(decoder.decode(await manifest.readBytes())) as { name?: unknown };
  const state = JSON.parse(decoder.decode(await metadata.readBytes())) as { version?: unknown; baseline?: unknown; drafts?: unknown };
  if (!header || typeof header.name !== "string" || !header.name.trim()
    || !state || !Array.isArray(state.baseline)
    || (state.version !== 1 && (state.version !== 2 || !Array.isArray(state.drafts)))) {
    throw new Error("The editable project metadata is unsupported or incomplete.");
  }
  return header.name;
}

export async function pickBrowserProject(): Promise<ProjectSnapshot | null> {
  const pick = directoryPicker();
  if (!pick) throw new Error("This browser does not support saving to a project folder. Open a ZIP or folder to download an edited ZIP.");
  let directory: FileSystemDirectoryHandle;
  try {
    directory = await pick({ mode: "readwrite" });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return null;
    throw error;
  }
  const files = await readProjectDirectory(directory);
  const name = await projectName(files);
  const key = await directoryRecoveryKey(directory);
  function snapshot(currentName: string, entries: readonly ProjectFile[]): ProjectSnapshot {
    const current = { name: currentName, recoveryKey: key, files: entries };
    return {
      ...current,
      async checkFresh() {
        const files = await readProjectDirectory(directory);
        const candidate = { name: await projectName(files), recoveryKey: key, files };
        if (sameProjectFiles(current, candidate)) return null;
        return {
          ...candidate,
          async acceptReload() {
            // Conflict resolution and rebuilding the preview can outlive the version the user reviewed.
            const latest = await readProjectDirectory(directory);
            if (!sameProjectFiles(candidate, { ...candidate, files: latest })) {
              throw Object.assign(new Error("The project changed again. Check the latest disk version."), {
                code: "editor_reload_stale",
              });
            }
            return snapshot(candidate.name, latest);
          },
        };
      },
      async save(changes) {
        const saved = await saveProjectDirectory(directory, key, entries, changes);
        return snapshot(await projectName(saved), saved);
      },
    };
  }
  return snapshot(name, files);
}

export async function browserProjectFromEntries(entries: readonly BundleEntry[]): Promise<ProjectSnapshot> {
  const named = entries.map((entry) => ({ path: entry.path.replace(/\\/g, "/"), entry }));
  const paths = new Set(named.map(({ path }) => path));
  const roots = named
    .filter(({ path }) => (path === manifestPath || path.endsWith("/" + manifestPath))
      && paths.has(path.slice(0, -manifestPath.length) + metadataPath))
    .map(({ path }) => path.slice(0, -manifestPath.length));
  const [root] = roots;
  if (root === undefined || roots.length !== 1) throw new Error("Choose a folder or archive containing one editable Deifinu project.");
  const names = new Set<string>();
  const files: ProjectFile[] = [];
  for (const { path, entry } of named) {
    if (!path.startsWith(root)) continue;
    const relative = path.slice(root.length);
    if (relative.toLowerCase().startsWith(".editor/transaction/")) {
      throw new Error("This project copy contains an interrupted desktop or CLI save. Open the original project to recover it before making a new copy.");
    }
    if (isTransientProjectPath(relative)) continue;
    const key = relative.toLowerCase();
    if (!isProjectPath(relative) || names.has(key)) {
      throw new Error(`The project contains an invalid or duplicate path: ${relative}.`);
    }
    names.add(key);
    const readBytes = async () => entry.readBytes ? entry.readBytes() : encoder.encode(await entry.read());
    const bytes = await readBytes();
    files.push({ path: relative, version: await projectVersion(bytes), size: bytes.byteLength, readBytes });
  }
  return portableProjectSnapshot(files);
}

export async function portableProjectSnapshot(files: readonly ProjectFile[]): Promise<ProjectSnapshot> {
  const name = await projectName(files);
  const versions = files.map(({ path, version }) => `${path}\t${version}`).sort().join("\n");
  return { name, recoveryKey: `portable:${await projectVersion(encoder.encode(versions))}`, files };
}

export async function createBrowserProject(inputName: string): Promise<ProjectSnapshot> {
  const name = inputName.trim();
  if (!name) throw new Error("Enter a project name.");
  const manifest = {
    schemaVersion: "0.2",
    name,
    createdAt: new Date().toISOString(),
    source: { tiaVersion: "V21.1", project: null, hmiDevice: null, deviceType: null },
    languages: [],
    registry: null,
    contents: { screens: [], sources: [], faceplates: [], scenarios: [] },
  };
  const files = await Promise.all(Object.entries({
    [manifestPath]: manifest,
    [metadataPath]: { version: 1, baseline: [] },
  }).map(async ([path, data]): Promise<ProjectFile> => {
    const bytes = encoder.encode(JSON.stringify(data));
    return { path, version: await projectVersion(bytes), size: bytes.byteLength, readBytes: () => Promise.resolve(bytes) };
  }));
  return { name, recoveryKey: `new:${crypto.randomUUID()}`, files };
}

export async function downloadProjectZip(
  project: ProjectSnapshot,
  changes: readonly ProjectChange[] = [],
): Promise<void> {
  const archive = await createProjectZip(projectEntries(project, changes));
  const url = URL.createObjectURL(archive);
  const link = document.createElement("a");
  const name = project.name.replace(/[<>:"/\\|?*]/g, "_").replace(/[.\s]+$/u, "") || "project";
  link.href = url;
  link.download = `${name}.deifinu.zip`;
  link.click();
  // Give the browser time to consume the URL after handling the download.
  globalThis.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
