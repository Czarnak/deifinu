import { errorMessage } from "../errorMessage";
import type { Bundle, FaceplateRef, InventoryReport, ScreenView } from "../generated/types";
import { validateNestedFaceplates } from "./faceplateLinks";
import {
  validateBundleManifest,
  validateFaceplateDefinition,
  validateGraphicsIndex,
  validateInventoryReport,
  validateListsIndex,
  validateScenarioFile,
  validateScreenView,
  type ValidationResult,
} from "../schema/validate";
import { readScriptCatalog } from "../scripts/scriptCatalog";
import { strings } from "../strings";
import type {
  BundleEntry,
  BundleFaceplate,
  BundleInventory,
  BundleResult,
  BundleScenario,
  BundleSourceDiagnostic,
  OpenedBundle,
} from "./types";
import { readSources } from "./readSources";

const MANIFEST = "bundle.json";
const MIB = 1024 * 1024;
const MAX_JSON_FILE_SIZE = 16 * MIB;
const MAX_PROJECTION_JSON_SIZE = 64 * MIB;
const MAX_ASSET_SIZE = 32 * MIB;
const utf8 = new TextEncoder();
const latestBundleFormat = ["0", "6"] as const;
const latestBundleVersion = latestBundleFormat.join(".");
const supportedBundleVersions = new Set(["0.1", "0.2", "0.3", "0.4", "0.5", latestBundleVersion]);
const bundleVersionPattern = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u;

type FileResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: string[]; sizeLimit?: true };

/** Canonical decimal components compare by digit count and then by value at each position. */
function compareDecimalComponents(left: string, right: string): number {
  return left.length - right.length || (left === right ? 0 : left < right ? -1 : 1);
}

function validateSupportedManifest(data: unknown): ValidationResult<Bundle> {
  const text = strings.bundleErrors;
  if (typeof data !== "object" || data === null || !Object.hasOwn(data, "schemaVersion")) {
    return { ok: false, errors: [text.formatMissing] };
  }
  const version = (data as { schemaVersion: unknown }).schemaVersion;
  const format = typeof version === "string" && bundleVersionPattern.exec(version);
  if (!format) {
    return { ok: false, errors: [text.formatMalformed(latestBundleVersion)] };
  }
  const [encountered, major = "0", minor = "0"] = format;
  if (supportedBundleVersions.has(encountered)) return validateBundleManifest(data);

  const newer = (compareDecimalComponents(major, latestBundleFormat[0]) ||
    compareDecimalComponents(minor, latestBundleFormat[1])) > 0;
  const displayedVersion = encountered.length <= 96 ? encountered : `${encountered.slice(0, 95)}…`;
  return {
    ok: false,
    errors: [newer
      ? text.formatNewer(displayedVersion, latestBundleVersion)
      : text.formatOlder(displayedVersion, latestBundleVersion)],
  };
}

/** Reads one JSON file and validates it; every error line starts with the file's path in the bundle. */
async function readJsonFile<T>(
  entry: BundleEntry,
  name: string,
  validate: (data: unknown) => ValidationResult<T>,
  budget?: { remaining: number },
): Promise<FileResult<T>> {
  const limit = Math.min(MAX_JSON_FILE_SIZE, budget?.remaining ?? Infinity);
  const tooLarge = (): FileResult<T> => ({
    ok: false,
    errors: [
      limit < MAX_JSON_FILE_SIZE
        ? `${name}: projection JSON exceeds the 64 MiB bundle limit`
        : `${name}: JSON exceeds the 16 MiB file limit`,
    ],
    sizeLimit: true,
  });
  if (limit <= 0) return tooLarge();
  let text: string;
  let bytes: number | undefined;
  try {
    bytes = await entry.byteLength?.();
    if (bytes !== undefined && bytes > limit) return tooLarge();
    text = await entry.read();
  } catch (error: unknown) {
    return {
      ok: false,
      errors: [strings.bundleErrors.unreadable(name, errorMessage(error))],
    };
  }
  if (text.length > limit) return tooLarge();
  const size = Math.max(text.length, bytes ?? utf8.encode(text).byteLength);
  if (size > limit) return tooLarge();
  if (budget) budget.remaining -= size;
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error: unknown) {
    return {
      ok: false,
      errors: [strings.bundleErrors.notJson(name, errorMessage(error))],
    };
  }
  let result: ValidationResult<T>;
  try {
    result = validate(data);
  } catch {
    return {
      ok: false,
      errors: [strings.bundleErrors.invalid(name, "could not validate the JSON structure")],
    };
  }
  if (result.ok) return result;
  return {
    ok: false,
    errors: result.errors.map((problem) =>
      strings.bundleErrors.invalid(name, problem),
    ),
  };
}

/** The bundle.json files closest to the top of the selection; a valid selection has exactly one. */
function topManifests(paths: readonly string[]): string[] {
  const found = paths.filter(
    (path) => path === MANIFEST || path.endsWith(`/${MANIFEST}`),
  );
  const depth = (path: string): number => path.split("/").length;
  const top = found.reduce(
    (min, path) => Math.min(min, depth(path)),
    Number.POSITIVE_INFINITY,
  );
  return found.filter((path) => depth(path) === top).sort();
}

/** Every file the manifest lists, with the manifest property that lists it. */
function listedFiles({ contents }: Bundle): { where: string; path: string }[] {
  return [
    ...contents.screens.map((path, i) => ({
      where: `contents.screens[${String(i)}]`,
      path,
    })),
    ...contents.faceplates.flatMap(({ path, files }, i) => [
      { where: `contents.faceplates[${String(i)}].path`, path },
      ...(files ?? []).map((path, fileIndex) => ({
        where: `contents.faceplates[${String(i)}].files[${String(fileIndex)}]`,
        path,
      })),
    ]),
    ...contents.scenarios.map((path, i) => ({
      where: `contents.scenarios[${String(i)}]`,
      path,
    })),
    ...(contents.sources ?? []).map((path, i) => ({
      where: `contents.sources[${String(i)}]`,
      path,
    })),
    ...(contents.resources ?? []).map((path, i) => ({
      where: `contents.resources[${String(i)}]`,
      path,
    })),
    ...(contents.inventory === undefined
      ? []
      : [{ where: "contents.inventory", path: contents.inventory }]),
  ];
}

async function readListedJson<T>(
  paths: readonly string[],
  files: ReadonlyMap<string, BundleEntry>,
  root: string,
  validate: (data: unknown) => ValidationResult<T>,
  budget?: { remaining: number },
): Promise<{ path: string; file: FileResult<T> }[]> {
  const loaded: { path: string; file: FileResult<T> }[] = [];
  for (const path of paths) {
    // The manifest-wide presence check reports all missing paths.
    const entry = files.get(root + path);
    if (!entry) continue;
    const file = await readJsonFile(entry, path, validate, budget);
    loaded.push({ path, file });
    if (!file.ok && file.sizeLimit) break;
  }
  return loaded;
}

function summarizeInventory({ resources, faceplates }: InventoryReport): BundleInventory {
  return {
    resources: resources ? {
      scope: resources.scope,
      languages: resources.languages,
      categories: resources.categories.map(({ kind, status, count, detail }) => ({ kind, status, count, detail })),
      referenceIssues: resources.referenceIssues.filter(
        ({ status }) => status !== "empty" && status !== "builtIn",
      ).length,
    } : null,
    faceplates: faceplates ?? null,
  };
}

function retainEntry(path: string, entry: BundleEntry): BundleEntry {
  const readBytes = entry.readBytes?.bind(entry);
  return {
    path,
    read: () => entry.read(),
    ...(entry.byteLength && { byteLength: () => entry.byteLength!() }),
    ...(readBytes && {
      async readBytes() {
        const size = await entry.byteLength?.();
        if (size !== undefined && size > MAX_ASSET_SIZE) {
          throw new Error("Binary asset exceeds the 32 MiB file limit.");
        }
        const bytes = await readBytes();
        if (bytes.byteLength > MAX_ASSET_SIZE) {
          throw new Error("Binary asset exceeds the 32 MiB file limit.");
        }
        return bytes;
      },
    }),
  };
}

async function readGraphics(
  path: string,
  root: string,
  files: ReadonlyMap<string, BundleEntry>,
  declaredEntries: Map<string, BundleEntry>,
  budget: { remaining: number },
): Promise<Pick<OpenedBundle, "graphics" | "graphicsDiagnostics">> {
  const index = files.get(root + path);
  if (!index) {
    return {
      graphics: null,
      graphicsDiagnostics: [{ path, message: "The graphics index is missing from this bundle." }],
    };
  }
  const result = await readJsonFile(index, path, validateGraphicsIndex, budget);
  if (!result.ok) {
    return {
      graphics: null,
      graphicsDiagnostics: result.errors.map((message) => ({ path, message })),
    };
  }

  declaredEntries.set(path, retainEntry(path, index));
  const graphicsDiagnostics = [];
  for (const graphic of result.value.graphics) {
    const asset = files.get(root + graphic.file);
    if (asset) declaredEntries.set(graphic.file, retainEntry(graphic.file, asset));
    else graphicsDiagnostics.push({ path: graphic.file, message: "The image file is missing from this bundle." });
  }
  return { graphics: result.value, graphicsDiagnostics };
}

async function readLists(
  path: string,
  root: string,
  files: ReadonlyMap<string, BundleEntry>,
  declaredEntries: Map<string, BundleEntry>,
  budget: { remaining: number },
): Promise<Pick<OpenedBundle, "lists" | "listDiagnostics">> {
  const index = files.get(root + path);
  if (!index) {
    return {
      lists: null,
      listDiagnostics: [{ path, message: "The resource lists index is missing from this bundle." }],
    };
  }
  const result = await readJsonFile(index, path, validateListsIndex, budget);
  if (!result.ok) return { lists: null, listDiagnostics: result.errors.map((message) => ({ path, message })) };

  declaredEntries.set(path, retainEntry(path, index));
  return { lists: result.value };
}

function validateFaceplateLinks(
  screen: ScreenView,
  faceplates: ReadonlyMap<string, BundleFaceplate>,
): string[] {
  const pending = [screen.root];
  const problems = new Set<string>();
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node) break;
    const resolution = node.faceplate;
    if (resolution?.status === "resolved") {
      const embedded = resolution.path === null ? undefined : faceplates.get(resolution.path);
      if (embedded === undefined)
        problems.add(`missing embedded definition ${JSON.stringify(resolution.path)}`);
      else if (resolution.contentHash !== null && embedded.reference.contentHash !== undefined &&
          resolution.contentHash.toLowerCase() !== embedded.reference.contentHash.toLowerCase())
        problems.add(`content hash differs for definition ${JSON.stringify(resolution.path)}`);
    }
    for (const child of node.children) pending.push(child);
  }
  return [...problems];
}

/** Opens a bundle and validates the manifest, its listed files and the supported JSON payloads. */
export async function readBundle(
  entries: readonly BundleEntry[],
): Promise<BundleResult> {
  const files = new Map(
    entries.map((entry) => [entry.path.replace(/\\/g, "/"), entry]),
  );
  const manifests = topManifests([...files.keys()]);
  const [manifestPath] = manifests;
  const manifestEntry =
    manifestPath === undefined ? undefined : files.get(manifestPath);
  if (manifestPath === undefined || !manifestEntry) {
    return { ok: false, errors: [strings.bundleErrors.noManifest] };
  }
  if (manifests.length > 1) {
    return {
      ok: false,
      errors: [strings.bundleErrors.severalManifests(manifests)],
    };
  }

  const manifest = await readJsonFile(
    manifestEntry,
    MANIFEST,
    validateSupportedManifest,
  );
  if (!manifest.ok) return manifest;

  const root = manifestPath.slice(0, -MANIFEST.length);
  const declared = listedFiles(manifest.value);
  const declaredEntries = new Map<string, BundleEntry>();
  const missing: string[] = [];
  for (const { where, path } of declared) {
    const entry = files.get(root + path);
    if (entry) declaredEntries.set(path, retainEntry(path, entry));
    else missing.push(strings.bundleErrors.missingFile(where, path));
  }

  const { contents, schemaVersion } = manifest.value;
  const loadedScenarios = await readListedJson(
    contents.scenarios, files, root, validateScenarioFile,
  );
  const declaredScenarios = new Set(contents.scenarios);
  const downloadedPaths = [...files.keys()].filter((path) => path.startsWith(root))
    .map((path) => path.slice(root.length))
    .filter((path) => /^scenarios\/[^/]+\.json$/i.test(path) && !declaredScenarios.has(path)).sort();
  const downloadedScenarios = await readListedJson(downloadedPaths, files, root, validateScenarioFile);
  const budget = { remaining: MAX_PROJECTION_JSON_SIZE };
  const hasScreenViews = schemaVersion !== "0.1";
  const loadedScreens = await readListedJson(
    hasScreenViews ? contents.screens : [],
    files,
    root,
    validateScreenView,
    budget,
  );

  const scenarios: BundleScenario[] = [];
  const invalid: string[] = [];
  for (const item of loadedScenarios) {
    if (item.file.ok)
      scenarios.push({ path: item.path, scenario: item.file.value });
    else invalid.push(...item.file.errors);
  }
  const scenarioDiagnostics = [];
  for (const { path, file } of downloadedScenarios) {
    if (file.ok) scenarios.push({ path, scenario: file.value });
    else for (const error of file.errors) scenarioDiagnostics.push({ path, message: error.slice(path.length + 2) });
  }

  const faceplateRefs = new Map<string, FaceplateRef>();
  if (hasScreenViews) {
    for (const reference of contents.faceplates) {
      if (faceplateRefs.has(reference.path))
        invalid.push(`bundle.json: duplicate faceplate definition path ${JSON.stringify(reference.path)}`);
      else
        faceplateRefs.set(reference.path, reference);
    }
  }
  const loadedFaceplates = await readListedJson(
    [...faceplateRefs.keys()], files, root, validateFaceplateDefinition, budget,
  );
  const faceplates = new Map<string, BundleFaceplate>();
  for (const { path, file } of loadedFaceplates) {
    const reference = faceplateRefs.get(path);
    if (!file.ok) invalid.push(...file.errors);
    else if (reference !== undefined)
      faceplates.set(path, { reference, definition: file.value });
  }
  if (manifest.value.schemaVersion === "0.6")
    invalid.push(...validateNestedFaceplates(faceplates));

  let inventory: BundleInventory | null = null;
  let inventoryDiagnostics: BundleSourceDiagnostic[] = [];
  if (hasScreenViews && contents.inventory !== undefined) {
    const entry = files.get(root + contents.inventory);
    if (entry !== undefined) {
      const result = await readJsonFile(entry, contents.inventory, validateInventoryReport, budget);
      if (!result.ok) invalid.push(...result.errors);
      else {
        inventory = summarizeInventory(result.value);
        inventoryDiagnostics = (result.value.diagnostics ?? [])
          .map(({ code, path, message }) => code === "compiled-identity-user-confirmed"
            ? { path, message, severity: "warning" }
            : { path, message });
      }
    }
  }

  const screens: ScreenView[] = [];
  const sourcePaths = new Set(contents.sources);
  const screenSources = new Set<string>();
  for (const { path, file } of loadedScreens) {
    if (!file.ok) {
      invalid.push(...file.errors);
      continue;
    }

    const screen = file.value;
    if (!sourcePaths.has(`source/${screen.sourcePath}`)) {
      invalid.push(
        `${path}: sourcePath ${JSON.stringify(screen.sourcePath)} is not listed in contents.sources`,
      );
    } else if (screenSources.has(screen.sourcePath)) {
      invalid.push(`${path}: another screen uses the same sourcePath`);
    } else {
      screens.push(screen);
      screenSources.add(screen.sourcePath);
      for (const problem of validateFaceplateLinks(screen, faceplates))
        invalid.push(strings.bundleErrors.invalid(path, problem));
    }
  }

  const errors = [...missing, ...invalid];
  if (errors.length > 0) return { ok: false, errors };
  const graphics = contents.graphics === undefined
    ? {}
    : await readGraphics(contents.graphics, root, files, declaredEntries, budget);
  const lists = contents.lists === undefined
    ? {}
    : await readLists(contents.lists, root, files, declaredEntries, budget);
  const [sources, scriptCatalog] = await Promise.all([
    readSources(manifest.value, screens, declaredEntries),
    readScriptCatalog(manifest.value, screens, faceplates, declaredEntries),
  ]);
  return {
    ok: true,
    bundle: {
      rootName: root.split("/").at(-2) ?? null,
      manifest: manifest.value,
      scenarios,
      screens,
      faceplates,
      scriptCatalog,
      inventory,
      entries: declaredEntries,
      ...(files.has(root + ".editor/project.json") && {
        editorProjectEntries: entries.filter((entry) => entry.path.replace(/\\/g, "/").startsWith(root)),
      }),
      ...graphics,
      ...lists,
      ...sources,
      sourceDiagnostics: [...sources.sourceDiagnostics, ...scenarioDiagnostics, ...inventoryDiagnostics],
    },
  };
}
