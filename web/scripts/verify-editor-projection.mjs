import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const [bundleFolder, expectedCount, ...extra] = process.argv.slice(2);
if (!bundleFolder || !/^\d+$/.test(expectedCount ?? "") || extra.length) {
  throw new Error("Usage: node web/scripts/verify-editor-projection.mjs <C# .deifinu bundle folder> <expected screen count>");
}

const root = realpathSync.native(bundleFolder);

function bundleRelativePath(path) {
  if (typeof path !== "string" || /[:\\\p{Cc}]/u.test(path)
    || path.split("/").some((part) => !part || part === "." || part === ".." || /[. ]$/.test(part))) {
    throw new Error("Expected a manifest path relative to the bundle.");
  }
  return path;
}

function bundleFile(path) {
  const file = realpathSync.native(resolve(root, bundleRelativePath(path)));
  const fromRoot = relative(root, file);
  if (!fromRoot || fromRoot === ".." || fromRoot.startsWith(`..${sep}`) || isAbsolute(fromRoot)) {
    throw new Error("A manifest file resolves outside the bundle.");
  }
  if (!statSync(file).isFile()) throw new Error("Expected a regular file in the bundle.");
  return file;
}

function manifestPaths(paths) {
  if (!Array.isArray(paths)) throw new Error("Expected a manifest file list.");
  const byName = new Map();
  for (const entry of paths) {
    const path = bundleRelativePath(entry);
    const key = path.toLowerCase();
    if (byName.has(key)) throw new Error("The manifest contains duplicate file paths.");
    byName.set(key, path);
  }
  return byName;
}

// Reproduce with `deifinu-cli vci bundle <export folder> <new .deifinu bundle folder>`.
const bundle = JSON.parse(readFileSync(bundleFile("bundle.json"), "utf8"));
const screenFiles = [...manifestPaths(bundle.contents.screens).values()];
const sourceFiles = manifestPaths(bundle.contents.sources);
const sources = new Set([...sourceFiles.keys()].filter((path) => path.endsWith(".screen.hmi.yml")));
if (screenFiles.length !== Number(expectedCount) || sources.size !== screenFiles.length) {
  throw new Error(`Expected ${expectedCount} screens, found ${screenFiles.length} views and ${sources.size} screen sources.`);
}

const result = await build({
  configFile: false,
  publicDir: false,
  logLevel: "warn",
  build: {
    write: false,
    reportCompressedSize: false,
    minify: false,
    lib: {
      entry: fileURLToPath(new URL("../src/editor/projection/index.ts", import.meta.url)),
      formats: ["es"],
    },
  },
});
const outputs = Array.isArray(result) ? result.flatMap(({ output }) => output) : result.output;
const [output] = outputs;
if (outputs.length !== 1 || output.type !== "chunk" || output.imports.length) {
  throw new Error("Expected a self-contained verification module.");
}
const { projectVciScreen } = await import(`data:text/javascript;base64,${Buffer.from(output.code).toString("base64")}`);

let inexactNumbers = 0;
let maxCoordinateError = 0;

function mismatch(actual, expected, path = "$") {
  if (actual === expected) return undefined;
  if (typeof actual === "number" && typeof expected === "number" && /\.geometry\.|^\$\.(?:width|height)$/.test(path)) {
    // V8 and .NET can differ by a few binary floating-point steps in sin/cos. All other fields compare exactly.
    const difference = Math.abs(actual - expected);
    if (difference <= 1e-10) {
      inexactNumbers++;
      maxCoordinateError = Math.max(maxCoordinateError, difference);
      return undefined;
    }
  }
  if (actual === null || expected === null || typeof actual !== "object" || typeof expected !== "object") return path;
  if (Array.isArray(actual) !== Array.isArray(expected)) return path;
  const expectedKeys = Object.keys(expected);
  if (expectedKeys.length !== Object.keys(actual).length) return path;
  for (const key of expectedKeys) {
    if (!Object.hasOwn(actual, key)) return `${path}.${key}`;
    const difference = mismatch(actual[key], expected[key], `${path}.${key}`);
    if (difference) return difference;
  }
  return undefined;
}

function companionFile(stem, suffix) {
  const path = sourceFiles.get(stem + suffix);
  return path === undefined ? undefined : bundleFile(path);
}

function readCompanion(stem, suffix) {
  const file = companionFile(stem, suffix);
  return file === undefined ? undefined : readFileSync(file, "utf8");
}

const mismatches = [];
for (const file of screenFiles) {
  const expected = JSON.parse(readFileSync(bundleFile(file), "utf8"));
  const source = `source/${bundleRelativePath(expected.sourcePath)}`.toLowerCase();
  if (!sources.delete(source)) throw new Error(`No unique source for ${file}.`);
  const stem = source.slice(0, -".hmi.yml".length);
  let actual;
  try {
    actual = projectVciScreen({
      sourcePath: expected.sourcePath,
      source: readFileSync(bundleFile(sourceFiles.get(source)), "utf8"),
      companions: {
        textLibrary: readCompanion(stem, ".textlibrary.hmi.yml"),
        fontLibrary: readCompanion(stem, ".fontlibrary.hmi.yml"),
        eventModule: companionFile(stem, ".virtualeventmodule.hmi.js") !== undefined,
        triggerModule: companionFile(stem, ".virtualtriggermodule.hmi.js") !== undefined,
      },
    });
  } catch (error) {
    mismatches.push({ screen: file, error: error.message });
    continue;
  }
  const difference = mismatch(actual, expected);
  if (difference) mismatches.push({ screen: file, difference });
}

console.log(JSON.stringify({
  matched: screenFiles.length - mismatches.length,
  total: screenFiles.length,
  coordinateScalarsWithinTolerance: inexactNumbers,
  maxCoordinateError,
  mismatches: mismatches.slice(0, 12),
}, null, 2));
if (mismatches.length || sources.size) process.exitCode = 1;
