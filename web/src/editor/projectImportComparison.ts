import type { BundleEntry, OpenedBundle } from "../bundle";
import { readInternalTagTable } from "./internalTagEdits";
import {
  projectSourcePrefix, screenEventSuffix, screenFontSuffix, screenSuffix, screenTextSuffix, screenTriggerSuffix,
} from "./projectScreenLifecycle";
import { mappingAt, parseSimaticMapping, scalar, scalarAt } from "./projection/yaml";
import { verifyScreenImport, type ScreenVerificationFiles, type ScreenVerificationResult } from "./verifyScreenImport";

const companions = [
  ["textLibrary", screenTextSuffix], ["fontLibrary", screenFontSuffix],
  ["eventModule", screenEventSuffix], ["triggerModule", screenTriggerSuffix],
] as const;
const fileLimit = 32 * 1024 * 1024;
const pairLimit = 64 * 1024 * 1024;
const hmiYamlSuffix = ".hmi.yml";
const scriptSourceSuffix = ".hmi.js";
const legacyTagTableSuffix = ".tagtable.hmi.yml";
const utf8 = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

function exportEntries(entries: readonly BundleEntry[]) {
  const paths = new Map<string, { path: string; entry: BundleEntry }>();
  const root = entries[0]?.path.split("/")[0];
  for (const entry of entries) {
    if (!root || !entry.path.startsWith(root + "/")) throw new Error("Choose the root of one fresh SIMATIC SD export.");
    const path = entry.path.slice(root.length + 1);
    const key = path.toLowerCase();
    if (paths.has(key)) throw new Error(`The fresh export contains an ambiguous path: ${path}.`);
    paths.set(key, { path, entry });
  }
  return paths;
}

async function readPackage(find: (path: string) => BundleEntry | undefined, path: string,
  read: (entry: BundleEntry) => Promise<string>): Promise<ScreenVerificationFiles | null> {
  const source = find(path);
  if (!source) return null;
  const stem = path.slice(0, -screenSuffix.length);
  const files: ScreenVerificationFiles = { source: await read(source), sourceStem: stem.split("/").at(-1)! };
  for (const [property, suffix] of companions) {
    const entry = find(stem + suffix);
    if (entry) files[property] = await read(entry);
  }
  return files;
}

function boundedReader() {
  let total = 0;
  return async (entry: BundleEntry): Promise<string> => {
    function bound(length: number): void {
      if (length > fileLimit) throw new Error(`The comparison file exceeds 32 MiB: ${entry.path}.`);
      if (total + length > pairLimit) throw new Error("The comparison exceeds the 64 MiB input limit.");
    }
    const length = await entry.byteLength?.();
    if (length !== undefined) bound(length);
    const bytes = await entry.readBytes?.();
    const text = bytes ? utf8.decode(bytes) : await entry.read();
    const size = bytes?.byteLength ?? length ?? encoder.encode(text).byteLength;
    bound(size);
    total += size;
    return text;
  };
}

export async function compareProjectScreen(bundle: Pick<OpenedBundle, "screens" | "entries">, sourcePath: string,
  entries: readonly BundleEntry[]): Promise<ScreenVerificationResult> {
  if (!bundle.screens.some((screen) => screen.sourcePath === sourcePath) || !sourcePath.toLowerCase().endsWith(screenSuffix)) {
    throw new Error("Choose a screen with retained VCI source in the project.");
  }
  const exported = exportEntries(entries);
  const read = boundedReader();
  const freshSource = exported.get(sourcePath.toLowerCase());
  if (freshSource && freshSource.path !== sourcePath) {
    return { equal: false, differences: [{ code: "screen_path_changed", path: sourcePath,
      message: "The fresh export spells the screen path differently.", expected: sourcePath, actual: freshSource.path }] };
  }
  const expected = await readPackage((path) => bundle.entries.get(projectSourcePrefix + path), sourcePath, read);
  if (!expected) throw new Error(`The project is missing retained VCI source for ${sourcePath}.`);
  const actual = await readPackage((path) => exported.get(path.toLowerCase())?.entry, sourcePath, read);
  return verifyScreenImport(expected, actual);
}

function isScriptMetadata(sourcePath: string): boolean {
  return /^.+\/Scripts\/.+\.hmi\.yml$/iu.test(sourcePath);
}

export function projectScriptsForComparison(entries: ReadonlyMap<string, BundleEntry>) {
  return [...entries.keys()].filter((path) => path.startsWith(projectSourcePrefix))
    .map((path) => path.slice(projectSourcePrefix.length))
    .filter(isScriptMetadata)
    .map((sourcePath) => ({
      sourcePath, kind: "script" as const, name: sourcePath.split("/").at(-1)!.slice(0, -hmiYamlSuffix.length),
    }));
}

function scriptName(source: string, filename: string): string | undefined {
  try {
    const scripts = mappingAt(parseSimaticMapping(source), "ScriptModules");
    const name = scripts?.items.length === 1 ? scalar(scripts.items[0]?.key) : undefined;
    const script = name && mappingAt(scripts, name);
    if (script && scalarAt(script, "ObjectType") === "HmiScriptModule" &&
        scalarAt(script, "ScriptFile") === filename) return name;
  } catch {
    // The caller reports malformed metadata as a failed comparison.
  }
  return undefined;
}

function normalizedScript(source: string): string {
  return source.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n").replace(/\n+$/u, "");
}

export async function compareProjectScript(bundle: Pick<OpenedBundle, "entries">, sourcePath: string,
  entries: readonly BundleEntry[]): Promise<ScreenVerificationResult> {
  const metadata = bundle.entries.get(projectSourcePrefix + sourcePath);
  if (!metadata || !isScriptMetadata(sourcePath)) throw new Error("Choose a global script with retained VCI source in the project.");
  const scriptPath = sourcePath.slice(0, -hmiYamlSuffix.length) + scriptSourceSuffix;
  const script = bundle.entries.get(projectSourcePrefix + scriptPath);
  if (!script) throw new Error(`The project is missing retained VCI source for ${scriptPath}.`);

  const exported = exportEntries(entries);
  const read = boundedReader();
  const actualMetadata = exported.get(sourcePath.toLowerCase());
  const actualScript = exported.get(scriptPath.toLowerCase());
  if (!actualMetadata || !actualScript) {
    const path = !actualMetadata ? sourcePath : scriptPath;
    return { equal: false, differences: [{ code: "script_file_missing", path,
      message: "The fresh export is missing this global script file." }] };
  }
  if (actualMetadata.path !== sourcePath || actualScript.path !== scriptPath) {
    const expected = actualMetadata.path !== sourcePath ? sourcePath : scriptPath;
    const actual = actualMetadata.path !== sourcePath ? actualMetadata.path : actualScript.path;
    return { equal: false, differences: [{ code: "script_path_changed", path: expected,
      message: "The fresh export spells the script path differently.", expected, actual }] };
  }

  const differences: ScreenVerificationResult["differences"] = [];
  const filename = scriptPath.split("/").at(-1)!;
  const expectedName = scriptName(await read(metadata), filename);
  const actualName = scriptName(await read(actualMetadata.entry), filename);
  if (expectedName === undefined || actualName === undefined) {
    differences.push({ code: "invalid_script_metadata", path: sourcePath,
      message: `The ${expectedName === undefined ? "project" : "fresh export"} has invalid metadata for this global script.` });
  } else if (expectedName !== actualName) {
    differences.push({ code: "script_name_changed", path: sourcePath,
      message: "The global script module name changed.", expected: expectedName, actual: actualName });
  }

  const before = normalizedScript(await read(script));
  const after = normalizedScript(await read(actualScript.entry));
  if (before !== after) {
    let start = 0;
    let line = 1;
    for (let offset = 0; before[offset] === after[offset]; offset++) {
      if (before[offset] === "\n") {
        start = offset + 1;
        line++;
      }
    }
    const excerpt = (source: string) => {
      const end = source.indexOf("\n", start);
      return source.slice(start, end < 0 ? start + 400 : Math.min(end, start + 400));
    };
    differences.push({ code: "script_code_changed", path: scriptPath,
      message: `The global script code differs starting at line ${line}.`,
      expected: excerpt(before), actual: excerpt(after) });
  }
  return { equal: differences.length === 0, differences };
}

type TagRow = ReturnType<typeof readInternalTagTable>["rows"][number];

function isTagTable(sourcePath: string): boolean {
  return /^(?:.+\/)?HMI tags\/.+\.hmi\.yml$/iu.test(sourcePath);
}

function canonicalTagPath(path: string): string {
  return path.endsWith(legacyTagTableSuffix) ? path.slice(0, -legacyTagTableSuffix.length) + hmiYamlSuffix : path;
}

export function projectTagTablesForComparison(entries: ReadonlyMap<string, BundleEntry>) {
  return [...entries.keys()].filter((path) => path.startsWith(projectSourcePrefix))
    .map((path) => path.slice(projectSourcePrefix.length))
    .filter(isTagTable)
    .map((sourcePath) => ({
      sourcePath, kind: "tags" as const,
      name: canonicalTagPath(sourcePath).split("/").at(-1)!.slice(0, -hmiYamlSuffix.length),
    }));
}

function tagKey(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

function indexedTagRows(rows: readonly TagRow[], path: string): Map<string, TagRow> {
  const index = new Map<string, TagRow>();
  for (const row of rows) {
    const key = tagKey(row.name);
    if (index.has(key)) throw new Error(`The tag table has more than one spelling of "${row.name}": ${path}.`);
    index.set(key, row);
  }
  return index;
}

function matchingInitialValue(before: TagRow, after: TagRow): boolean {
  const expected = before.initialValue;
  const actual = after.initialValue;
  return expected === undefined || expected === actual || (before.dataType === "Bool" &&
    /^(?:true|false)$/iu.test(expected) && expected.toLowerCase() === actual?.toLowerCase());
}

export async function compareProjectTagTable(bundle: Pick<OpenedBundle, "entries">, sourcePath: string,
  entries: readonly BundleEntry[]): Promise<ScreenVerificationResult> {
  const source = bundle.entries.get(projectSourcePrefix + sourcePath);
  if (!source || !isTagTable(sourcePath)) throw new Error("Choose a tag table with retained VCI source in the project.");

  const canonicalPath = canonicalTagPath(sourcePath);
  const legacyPath = canonicalPath.slice(0, -hmiYamlSuffix.length) + legacyTagTableSuffix;
  const exported = exportEntries(entries);
  const current = exported.get(canonicalPath.toLowerCase());
  const legacy = exported.get(legacyPath.toLowerCase());
  if (current && legacy) {
    return { equal: false, differences: [{ code: "tag_table_path_ambiguous", path: sourcePath,
      message: "The fresh export contains two files for this tag table." }] };
  }
  const fresh = current ?? legacy;
  if (!fresh) {
    return { equal: false, differences: [{ code: "tag_table_missing", path: sourcePath,
      message: "The fresh export is missing this tag table." }] };
  }
  if (fresh.path !== canonicalPath && fresh.path !== legacyPath) {
    return { equal: false, differences: [{ code: "tag_table_path_changed", path: sourcePath,
      message: "The fresh export spells the tag table path differently.", expected: sourcePath, actual: fresh.path }] };
  }

  const read = boundedReader();
  const path = projectSourcePrefix + canonicalPath;
  const expected = readInternalTagTable(path, await read(source));
  const actual = readInternalTagTable(path, await read(fresh.entry));
  const differences: ScreenVerificationResult["differences"] = [];
  if (expected.name !== actual.name) {
    differences.push({ code: "tag_table_name_changed", path: sourcePath, message: "The tag table name changed.",
      expected: expected.name, actual: actual.name });
  }
  const before = indexedTagRows(expected.rows, sourcePath);
  const after = indexedTagRows(actual.rows, fresh.path);
  for (const [key, row] of before) {
    if (!row.editable) continue;
    const actualRow = after.get(key);
    const location = { path: sourcePath, item: row.name };
    if (!actualRow) {
      differences.push({ ...location, code: "tag_missing", message: `The fresh table is missing "${row.name}".` });
      continue;
    }
    if (actualRow.name !== row.name || !actualRow.editable) {
      differences.push({ ...location, code: "tag_identity_changed",
        message: `The fresh tag "${actualRow.name}" has a different identity.` });
      continue;
    }
    function different(property: string, expected: string | undefined, actual: string | undefined) {
      differences.push({ ...location, code: "tag_property_changed", property,
        message: `"${row.name}" has a different ${property} value.`, expected, actual });
    }
    if (row.dataType !== actualRow.dataType) different("DataType", row.dataType, actualRow.dataType);
    if (!matchingInitialValue(row, actualRow)) different("InitialValue", row.initialValue, actualRow.initialValue);
    if (row.comment !== undefined && row.comment !== actualRow.comment) different("Comment", row.comment, actualRow.comment);
  }
  for (const [key, row] of after) {
    if (row.editable && !before.get(key)?.editable) {
      differences.push({ code: "tag_unexpected", path: sourcePath, item: row.name,
        message: `The fresh table contains an additional internal tag "${row.name}".` });
    }
  }
  return { equal: differences.length === 0, differences };
}
