import type { BundleEntry } from "../bundle";
import type { Bundle } from "../generated/types";
import { editProjectContent } from "./cliBridge";
import { scriptDevice } from "../scripts/appliedScriptModules";
import { editGlobalScripts, globalScriptInventory, type GlobalScriptOperation } from "./globalScriptEdits";
import { editInternalTags, type InternalTagOperation } from "./internalTagEdits";
import type { ProjectChange } from "./projectFiles";
import { projectManifestPath, projectMetadataPath, projectSourcePrefix, ProjectScreenError } from "./projectScreenLifecycle";
import { entryBytes, withOriginalEncoding } from "./projectScreens";
import { MAX_VCI_SOURCE_BYTES } from "./sourceBytes";

const decoder = new TextDecoder("utf-8", { fatal: true });
const maximumBatchSourceBytes = 64 * 1024 * 1024;
const tagOperations = new Set(["createTagTable", "upsertInternalTags", "renameInternalTag", "deleteInternalTag"]);
const scriptOperations = new Set(["createGlobalScript", "setGlobalScript", "renameGlobalFunction", "renameGlobalScript", "deleteGlobalScript"]);
const scriptReferenceOperations = new Set(["renameGlobalFunction", "renameGlobalScript", "deleteGlobalScript"]);

export type ProjectContentOperationInput = Record<string, unknown> & { op: string };

export function isProjectTagOperation({ op }: ProjectContentOperationInput): boolean {
  return tagOperations.has(op);
}

export function isProjectContentOperation(operation: unknown): operation is ProjectContentOperationInput {
  if (!operation || typeof operation !== "object" || !("op" in operation)) return false;
  return typeof operation.op === "string" && (tagOperations.has(operation.op) || scriptOperations.has(operation.op));
}

function requireEntry(entries: ReadonlyMap<string, BundleEntry>, path: string): BundleEntry {
  const entry = entries.get(path);
  if (!entry) throw new Error(`The project is missing '${path}'.`);
  return entry;
}

export function projectContentSection(path: string, section: string): string | undefined {
  if (!path.startsWith(projectSourcePrefix)) return undefined;
  const parts = path.split("/");
  const index = parts.findIndex((part, position) => position > 0 && position < parts.length - 1 && part.toLowerCase() === section);
  return index < 0 ? undefined : parts.slice(0, index + 1).join("/");
}

function isGlobalScriptFile(path: string): boolean {
  return projectContentSection(path, "scripts") !== undefined && /\.hmi\.(?:yml|js)$/iu.test(path);
}

async function loadProjectContent(entries: readonly BundleEntry[], includeSource: (path: string) => boolean,
  includeFaceplates = false, maximumBytes = Infinity, unavailable?: string[]) {
  const indexed = new Map(entries.map((entry) => [entry.path, entry]));
  const manifestFile = requireEntry(indexed, projectManifestPath);
  const manifest = JSON.parse(await manifestFile.read()) as Bundle;
  const metadata = JSON.parse(await requireEntry(indexed, projectMetadataPath).read()) as { baseline: { path: string }[] };
  const baseline = metadata.baseline.map(({ path }) => path);
  const paths = [...new Set([...(manifest.contents.sources ?? []), ...(manifest.contents.resources ?? [])])]
    .filter((path) => path.startsWith(projectSourcePrefix));
  const sourceBytes = new Map<string, Uint8Array<ArrayBuffer>>();
  const files: Record<string, string> = Object.create(null) as Record<string, string>;
  const faceplatePaths = includeFaceplates ? manifest.contents.faceplates.map(({ path }) => path)
    .filter((path) => path.toLowerCase().startsWith("faceplates/") && path.toLowerCase().endsWith("/definition.json")) : [];
  let remainingBytes = maximumBytes;
  for (const path of new Set([...paths, ...faceplatePaths])) {
    files[path] = "";
    if (!includeSource(path)) continue;
    try {
      const entry = requireEntry(indexed, path);
      if (unavailable && (await entry.byteLength?.() ?? 0) > MAX_VCI_SOURCE_BYTES) throw new RangeError();
      const bytes = await readBatchBytes(entry, remainingBytes);
      if (unavailable && bytes.length > MAX_VCI_SOURCE_BYTES) throw new RangeError();
      remainingBytes -= bytes.length;
      files[path] = decoder.decode(bytes);
      sourceBytes.set(path, bytes);
    } catch (error) {
      if (!unavailable) throw error;
      // Only inventory can skip a failed read. Never offer an empty script in its place.
      delete files[path];
      unavailable.push(path);
    }
  }
  return { indexed, manifest, manifestFile, baseline, paths, files, sourceBytes, remainingBytes };
}

async function readBatchBytes(entry: BundleEntry, remaining: number): Promise<Uint8Array<ArrayBuffer>> {
  const tooLarge = () => new ProjectScreenError("file_error", "Project content inputs exceed 64 MiB.");
  if (Number.isFinite(remaining) && (await entry.byteLength?.() ?? 0) > remaining) throw tooLarge();
  const bytes = await entryBytes(entry);
  if (bytes.length > remaining) throw tooLarge();
  return bytes;
}

export async function inspectProjectGlobalScripts(entries: readonly BundleEntry[]) {
  const unavailable: string[] = [];
  const { files, paths, baseline } = await loadProjectContent(entries, isGlobalScriptFile, false, Infinity, unavailable);
  const scripts = globalScriptInventory(files);
  const roots = new Set<string>();
  for (const path of paths) {
    for (const section of ["screens", "scripts", "hmi tags"]) {
      const location = projectContentSection(path, section);
      if (location) roots.add(location.slice(0, location.lastIndexOf("/") + 1) + "Scripts");
    }
  }
  const directories = [...new Set([...roots, ...scripts.map(({ path }) => path.slice(0, path.lastIndexOf("/")))])].sort();
  const originals = new Set(baseline.map((path) => path.toLowerCase()));
  return {
    unavailable,
    scripts: scripts.map((script) => ({ ...script,
      original: originals.has(script.path.toLowerCase()) || originals.has(script.scriptPath.toLowerCase()),
    })).sort((left, right) => left.path.localeCompare(right.path)),
    directories,
    defaultDirectory: roots.size === 1 ? [...roots][0]! : roots.size === 0 ? "source/Scripts" : "",
  };
}

export async function planProjectGlobalScriptEdit(entries: readonly BundleEntry[], operation: GlobalScriptOperation) {
  const checksReferences = operation.op === "renameGlobalFunction" || operation.op === "renameGlobalScript" ||
    operation.op === "deleteGlobalScript";
  const destination = operation.op === "createGlobalScript" ? scriptDevice(operation.directory, "scripts") : undefined;
  const content = await loadProjectContent(entries, (path) => {
    if (operation.op === "setGlobalScript") {
      return path === operation.path || path === operation.path.replace(/\.yml$/u, ".js");
    }
    // Keep every path reserved, but only names on the destination device can conflict.
    if (operation.op === "createGlobalScript") {
      return isGlobalScriptFile(path) && path.toLowerCase().endsWith(".hmi.yml") && scriptDevice(path, "scripts") === destination;
    }
    return isGlobalScriptFile(path) || /(?:\.hmi\.js|\.xml|\/definition\.json)$/iu.test(path);
  }, checksReferences);
  const result = editGlobalScripts({ files: content.files, baseline: content.baseline, operations: [operation] });
  return planContentChanges(content, result);
}

export async function planProjectInternalTagEdit(entries: readonly BundleEntry[], operation: InternalTagOperation) {
  const section = projectContentSection(operation.path, "hmi tags")?.toLowerCase();
  const content = await loadProjectContent(entries, (path) => operation.op !== "createTagTable" && section !== undefined &&
    projectContentSection(path, "hmi tags")?.toLowerCase() === section && /\.hmi\.yml$/iu.test(path));
  const baseline: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const path of content.baseline) {
    if (path.toLowerCase() !== operation.path.toLowerCase()) continue;
    const bytes = await entryBytes(requireEntry(content.indexed, `.editor/baseline/${path}`));
    baseline[operation.path] = decoder.decode(bytes);
  }
  const result = editInternalTags({ files: content.files, baseline, operations: [operation] });
  return planContentChanges(content, result);
}

function isTagTableFile(path: string): boolean {
  return projectContentSection(path, "hmi tags") !== undefined && /\.hmi\.yml$/iu.test(path);
}

/** Use the same combined content operations as the CLI, against the editor's staged files. */
export async function planProjectContentBatch(entries: readonly BundleEntry[], operations: readonly ProjectContentOperationInput[],
  eventPath?: string) {
  const readsTags = operations.some(isProjectTagOperation);
  const readsScripts = operations.some((operation) => !isProjectTagOperation(operation));
  const checksReferences = operations.some(({ op }) => scriptReferenceOperations.has(op));
  const content = await loadProjectContent(entries, (path) => (readsTags && isTagTableFile(path)) ||
    (readsScripts && (isGlobalScriptFile(path) || /\.hmi\.js$/iu.test(path))) ||
    (checksReferences && /(?:\.xml|\/definition\.json)$/iu.test(path)), checksReferences, maximumBatchSourceBytes);
  const tagBaseline: Record<string, string> = Object.create(null) as Record<string, string>;
  let remainingBytes = content.remainingBytes;
  for (const path of readsTags ? content.baseline.filter(isTagTableFile) : []) {
    const bytes = await readBatchBytes(requireEntry(content.indexed, `.editor/baseline/${path}`), remainingBytes);
    remainingBytes -= bytes.length;
    tagBaseline[path] = decoder.decode(bytes);
  }
  const result = editProjectContent({ files: content.files, baseline: content.baseline, tagBaseline,
    operations: [...operations], ...(eventPath !== undefined && { eventPath }) });
  if (result.diagnostics.some(({ severity }) => severity === "error")) {
    return { edits: [], diagnostics: result.diagnostics, sources: {}, eventImports: result.eventImports };
  }
  return { ...await planContentChanges(content, result), eventImports: result.eventImports };
}

async function planContentChanges<T extends { severity: "error" | "warning"; message: string; path?: string }>(
  content: Awaited<ReturnType<typeof loadProjectContent>>,
  result: { changes: Record<string, string | null>; diagnostics: T[]; movedFrom?: Record<string, string> },
) {
  const errors = result.diagnostics.filter(({ severity }) => severity === "error");
  if (errors.length) throw new Error(errors.map(({ path, message }) => path ? `${path} — ${message}` : message).join("\n"));
  const edits: ProjectChange[] = [];
  const sources = new Set(content.manifest.contents.sources ?? []);
  const resources = new Set(content.manifest.contents.resources ?? []);
  const occupied = new Map([...content.indexed.keys()].map((path) => [path.toLowerCase(), path]));
  let manifestChanged = false;
  for (const [path, source] of Object.entries(result.changes)) {
    if (source === null) {
      const removedSource = sources.delete(path);
      const removedResource = resources.delete(path);
      manifestChanged ||= removedSource || removedResource;
    } else if (!sources.has(path) && !resources.has(path)) {
      const collision = occupied.get(path.toLowerCase());
      if (collision) throw new Error(`The project already contains '${collision}'.`);
      resources.add(path);
      manifestChanged = true;
    }
    const original = content.sourceBytes.get(result.movedFrom?.[path] ?? path);
    const bytes = source === null ? null : withOriginalEncoding(source, original);
    if (bytes && /\.hmi\.js$/iu.test(path) && bytes.length > MAX_VCI_SOURCE_BYTES) {
      throw new Error(`The complete JavaScript module '${path}' exceeds the 32 MiB UTF-8 file limit.`);
    }
    edits.push({ path, bytes });
  }
  if (manifestChanged) {
    const manifest = { ...content.manifest, contents: {
      ...content.manifest.contents, sources: [...sources], resources: [...resources],
    } };
    const bytes = withOriginalEncoding(JSON.stringify(manifest, null, 2) + "\n", await entryBytes(content.manifestFile));
    edits.push({ path: projectManifestPath, bytes });
  }
  return { edits, diagnostics: result.diagnostics, sources: result.changes };
}
