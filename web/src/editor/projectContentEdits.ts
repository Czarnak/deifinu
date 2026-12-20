import type { BundleEntry } from "../bundle";
import type { Bundle } from "../generated/types";
import { editGlobalScripts, globalScriptInventory, type GlobalScriptOperation } from "./globalScriptEdits";
import type { ProjectChange } from "./projectFiles";
import { projectManifestPath, projectMetadataPath, projectSourcePrefix } from "./projectScreenLifecycle";
import { entryBytes, withOriginalEncoding } from "./projectScreens";

const decoder = new TextDecoder("utf-8", { fatal: true });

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
  includeFaceplates = false) {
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
  for (const path of new Set([...paths, ...faceplatePaths])) {
    files[path] = "";
    if (!includeSource(path)) continue;
    const bytes = await entryBytes(requireEntry(indexed, path));
    files[path] = decoder.decode(bytes);
    sourceBytes.set(path, bytes);
  }
  return { indexed, manifest, manifestFile, baseline, paths, files, sourceBytes };
}

export async function inspectProjectGlobalScripts(entries: readonly BundleEntry[]) {
  const { files, paths, baseline } = await loadProjectContent(entries, isGlobalScriptFile);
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
  const content = await loadProjectContent(entries, (path) => isGlobalScriptFile(path) ||
    (checksReferences && /(?:\.hmi\.js|\.xml|\/definition\.json)$/iu.test(path)), checksReferences);
  const result = editGlobalScripts({ files: content.files, baseline: content.baseline, operations: [operation] });
  const errors = result.diagnostics.filter(({ severity }) => severity === "error");
  if (errors.length) throw new Error(errors.map(({ path, message }) => path ? `${path} — ${message}` : message).join("\n"));
  const edits: ProjectChange[] = [];
  const sources = new Set(content.manifest.contents.sources ?? []);
  const resources = new Set(content.manifest.contents.resources ?? []);
  const occupied = new Map(entries.map(({ path }) => [path.toLowerCase(), path]));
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
    edits.push({ path, bytes: source === null ? null : withOriginalEncoding(source, content.sourceBytes.get(path)) });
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
