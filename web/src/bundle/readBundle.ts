import { errorMessage } from "../errorMessage";
import type { Bundle, ScreenView } from "../generated/types";
import {
  validateBundleManifest,
  validateScenarioFile,
  validateScreenView,
  type ValidationResult,
} from "../schema/validate";
import { strings } from "../strings";
import type { BundleEntry, BundleResult, BundleScenario } from "./types";

const MANIFEST = "bundle.json";
const MIB = 1024 * 1024;
const MAX_JSON_FILE_SIZE = 16 * MIB;
const MAX_SCREEN_JSON_SIZE = 64 * MIB;

type FileResult<T> =
  | { ok: true; value: T }
  | { ok: false; errors: string[]; sizeLimit?: true };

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
        ? `${name}: screen JSON exceeds the 64 MiB bundle limit`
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
  const size = Math.max(text.length, bytes ?? 0);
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
    ...contents.faceplates.map(({ path }, i) => ({
      where: `contents.faceplates[${String(i)}].path`,
      path,
    })),
    ...contents.scenarios.map((path, i) => ({
      where: `contents.scenarios[${String(i)}]`,
      path,
    })),
    ...(contents.sources ?? []).map((path, i) => ({
      where: `contents.sources[${String(i)}]`,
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
    validateBundleManifest,
  );
  if (!manifest.ok) return manifest;

  const root = manifestPath.slice(0, -MANIFEST.length);
  const missing = listedFiles(manifest.value)
    .filter(({ path }) => !files.has(root + path))
    .map(({ where, path }) => strings.bundleErrors.missingFile(where, path));

  const { contents, schemaVersion } = manifest.value;
  const loadedScenarios = await readListedJson(
    contents.scenarios, files, root, validateScenarioFile,
  );
  const loadedScreens = await readListedJson(
    schemaVersion === "0.2" ? contents.screens : [],
    files,
    root,
    validateScreenView,
    { remaining: MAX_SCREEN_JSON_SIZE },
  );

  const scenarios: BundleScenario[] = [];
  const invalid: string[] = [];
  for (const item of loadedScenarios) {
    if (item.file.ok)
      scenarios.push({ path: item.path, scenario: item.file.value });
    else invalid.push(...item.file.errors);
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
    }
  }

  const errors = [...missing, ...invalid];
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    bundle: {
      rootName: root.split("/").at(-2) ?? null,
      manifest: manifest.value,
      scenarios,
      screens,
    },
  };
}
