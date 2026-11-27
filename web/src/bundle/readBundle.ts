import { errorMessage } from "../errorMessage";
import type { Bundle } from "../generated/types";
import {
  validateBundleManifest,
  validateScenarioFile,
  type ValidationResult,
} from "../schema/validate";
import { strings } from "../strings";
import type { BundleEntry, BundleResult, BundleScenario } from "./types";

const MANIFEST = "bundle.json";

type FileResult<T> = { ok: true; value: T } | { ok: false; errors: string[] };

/** Reads one JSON file and validates it; every error line starts with the file's path in the bundle. */
async function readJsonFile<T>(
  entry: BundleEntry,
  name: string,
  validate: (data: unknown) => ValidationResult<T>,
): Promise<FileResult<T>> {
  let text: string;
  try {
    text = await entry.read();
  } catch (error: unknown) {
    return {
      ok: false,
      errors: [strings.bundleErrors.unreadable(name, errorMessage(error))],
    };
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error: unknown) {
    return {
      ok: false,
      errors: [strings.bundleErrors.notJson(name, errorMessage(error))],
    };
  }
  const result = validate(data);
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
  ];
}

/** Opens a bundle from the files of a folder: validates bundle.json, the listed files and the scenarios. */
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

  const loaded = await Promise.all(
    manifest.value.contents.scenarios.map(async (path) => {
      const entry = files.get(root + path);
      return entry
        ? { path, file: await readJsonFile(entry, path, validateScenarioFile) }
        : null;
    }),
  );

  const scenarios: BundleScenario[] = [];
  const invalid: string[] = [];
  for (const item of loaded) {
    if (!item) continue;
    if (item.file.ok)
      scenarios.push({ path: item.path, scenario: item.file.value });
    else invalid.push(...item.file.errors);
  }

  const errors = [...missing, ...invalid];
  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    bundle: {
      rootName: root.split("/").at(-2) ?? null,
      manifest: manifest.value,
      scenarios,
    },
  };
}
