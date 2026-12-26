import type { BundleEntry } from "../bundle";
import type { Bundle, FaceplateResolution, ScreenNode, ScreenView } from "../generated/types";
import type { ProjectChange } from "./projectFiles";
import { projectVciScreen } from "./projection";
import {
  completeProjectScreenChange, prepareProjectScreenChange, projectManifestPath, projectMetadataPath,
  projectSourcePrefix, screenEventSuffix, screenFontSuffix, screenSuffix, screenTextSuffix, screenTriggerSuffix,
  packageSuffixes, ProjectScreenError, type ProjectScreenCommand, type ProjectScreenInventory,
} from "./projectScreenLifecycle";
import type { ScreenEditDiagnostic } from "./screenEdits";

export type { ProjectScreenCommand } from "./projectScreenLifecycle";

interface ProjectMetadata {
  baseline: { path: string; hash: string }[];
  drafts?: ProjectScreenInventory["drafts"];
}

const utf8 = new TextEncoder();
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

function jsonFile(value: unknown): Uint8Array<ArrayBuffer> {
  return utf8.encode(JSON.stringify(value, null, 2) + "\n");
}

function requiredEntry(entries: ReadonlyMap<string, BundleEntry>, path: string): BundleEntry {
  const entry = entries.get(path);
  if (!entry) throw new Error(`The project is missing '${path}'.`);
  return entry;
}

export async function entryBytes(entry: BundleEntry): Promise<Uint8Array<ArrayBuffer>> {
  return entry.readBytes ? entry.readBytes() : utf8.encode(await entry.read());
}

/** Match ScreenPackage.Fingerprint using raw bytes, including BOM and line endings. */
export async function screenFingerprint(members: ReadonlyMap<string, Uint8Array<ArrayBuffer>>): Promise<string> {
  if (!members.has(screenSuffix)) throw new ProjectScreenError("file_error", "The screen package has no primary source.");
  const frame = new Uint8Array(packageSuffixes.length * 33);
  let offset = 0;
  for (const suffix of packageSuffixes) {
    const bytes = members.get(suffix);
    frame[offset++] = bytes ? 1 : 0;
    if (bytes) {
      frame.set(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), offset);
      offset += 32;
    }
  }
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", frame.subarray(0, offset)));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function withOriginalEncoding(text: string, before?: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const bytes = utf8.encode(text);
  if (before?.[0] !== 0xef || before[1] !== 0xbb || before[2] !== 0xbf) return bytes;
  const output = new Uint8Array(bytes.length + 3);
  output.set(before.subarray(0, 3));
  output.set(bytes, 3);
  return output;
}

export function faceplateLinks(views: readonly ScreenView[]): ReadonlyMap<string, FaceplateResolution> {
  const links = new Map<string, FaceplateResolution>();
  function collect(node: ScreenNode): void {
    if (node.faceplateType && node.faceplate && !links.has(node.faceplateType)) {
      links.set(node.faceplateType, node.faceplate);
    }
    node.children.forEach(collect);
  }
  for (const { root } of views) collect(root);
  return links;
}

export async function planProjectScreenChange(
  entries: readonly BundleEntry[], command: ProjectScreenCommand,
): Promise<{ changes: readonly ProjectChange[]; viewPath: string | null; sourcePath: string | null; diagnostics: ScreenEditDiagnostic[] }> {
  const indexed = new Map(entries.map((entry) => [entry.path, entry]));
  const manifest = JSON.parse(await requiredEntry(indexed, projectManifestPath).read()) as Bundle;
  const metadata = JSON.parse(await requiredEntry(indexed, projectMetadataPath).read()) as ProjectMetadata;
  const views: ScreenView[] = [];
  for (let start = 0; start < manifest.contents.screens.length; start += 8) {
    views.push(...await Promise.all(manifest.contents.screens.slice(start, start + 8).map(async (path) =>
      JSON.parse(await requiredEntry(indexed, path).read()) as ScreenView)));
  }
  const inventory: ProjectScreenInventory = {
    screens: manifest.contents.screens.map((viewPath, index) => {
      const { sourcePath, name } = views[index]!;
      return { sourcePath, name, viewPath };
    }),
    sources: manifest.contents.sources ?? [],
    resources: manifest.contents.resources ?? [],
    baseline: metadata.baseline.map(({ path }) => path),
    drafts: metadata.drafts ?? [],
    occupied: [...indexed.keys()],
  };
  const prepared = prepareProjectScreenChange(inventory, command);
  const binary = new Map<string, Uint8Array<ArrayBuffer>>();
  const texts = new Map<string, string>();
  for (const { path } of prepared.packageFiles) {
    const bytes = await entryBytes(requiredEntry(indexed, path));
    binary.set(path, bytes);
    texts.set(path, strictUtf8.decode(bytes));
  }
  for (const path of prepared.references) {
    texts.set(path, strictUtf8.decode(await entryBytes(requiredEntry(indexed, path))));
  }
  const plan = completeProjectScreenChange(inventory, command, prepared, Object.fromEntries(texts));
  const issue = plan.diagnostics.find(({ severity }) => severity === "error");
  if (issue) throw new ProjectScreenError(issue.code, issue.message);
  const result = { viewPath: plan.viewPath, sourcePath: plan.sourcePath, diagnostics: plan.diagnostics };
  if (!plan.edits.length) return { changes: [], ...result };

  const changes = plan.edits.map(({ path, copyFrom, text }): ProjectChange => {
    const bytes = copyFrom === undefined ? undefined : binary.get(copyFrom);
    return { path, bytes: text === undefined ? bytes ?? null : withOriginalEncoding(text, bytes) };
  });
  if (plan.viewPath && plan.sourcePath) {
    const targetStem = projectSourcePrefix + plan.sourcePath.slice(0, -screenSuffix.length);
    const modified = new Map(changes.map(({ path, bytes }) => [path, bytes]));
    const decode = (suffix: string) => {
      const bytes = modified.get(targetStem + suffix);
      return bytes ? strictUtf8.decode(bytes) : undefined;
    };
    const source = decode(screenSuffix);
    if (source === undefined) throw new Error("The edited project has no primary screen source.");
    const textLibrary = decode(screenTextSuffix);
    const fontLibrary = decode(screenFontSuffix);
    const previous = views.find(({ sourcePath }) => sourcePath === prepared.previous?.sourcePath);
    const links = faceplateLinks(previous ? [previous, ...views] : views);
    const view = projectVciScreen({
      sourcePath: plan.sourcePath,
      source,
      resolveFaceplate: (token) => links.get(token),
      companions: {
        ...(textLibrary === undefined ? {} : { textLibrary }),
        ...(fontLibrary === undefined ? {} : { fontLibrary }),
        eventModule: modified.has(targetStem + screenEventSuffix),
        triggerModule: modified.has(targetStem + screenTriggerSuffix),
      },
    });
    view.diagnostics = [...new Set([...view.diagnostics, ...(previous?.diagnostics ?? [])])];
    changes.push({ path: plan.viewPath, bytes: jsonFile(view) });
  } else if (prepared.previous) {
    changes.push({ path: prepared.previous.viewPath, bytes: null });
  }
  changes.push({ path: projectManifestPath, bytes: jsonFile({
    ...manifest, contents: { ...manifest.contents, screens: plan.views, sources: plan.sources },
  }) });
  changes.push({ path: projectMetadataPath, bytes: jsonFile({ ...metadata, version: 2, drafts: plan.drafts }) });
  return { changes, ...result };
}
