import { isAlias, isMap, isScalar, isSeq, parseDocument, Scalar, type YAMLMap } from "yaml";

export const MAX_VCI_SOURCE_BYTES = 32 * 1024 * 1024;
const MAX_COLLECTION_DEPTH = 100;
const MAX_NODES = 2_000_000;
const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const NAME_KEYS = new Set(["Tag", "ResourceList"]);

/** Count UTF-8 bytes up to the supplied budget, returning a larger value once exceeded. */
export function vciSourceBytes(source: string, budget = MAX_VCI_SOURCE_BYTES): number {
  if (source.length > budget) return budget + 1;
  // A surrogate pair becomes one four-byte code point. A lone surrogate becomes U+FFFD.
  // Count without allocating a second copy, and without the browser's TextEncoder in native V8.
  let bytes = 0;
  for (const point of source) {
    const first = point.charCodeAt(0);
    bytes += point.length === 2 ? 4 : first < 0x80 ? 1 : first < 0x800 ? 2 : 3;
    if (bytes > budget) break;
  }
  return bytes;
}

function simaticVersion(source: string): string | undefined {
  let version: string | undefined;
  for (const rawLine of source.split(/\r\n|\n|\r/)) {
    const line = rawLine.trim();
    if (line && !line.startsWith("#")) break;
    if (line.startsWith("#Version:")) version = line.slice("#Version:".length).trim();
  }
  return version;
}

/** Read scalar spellings before interpreting the subset typed by the bundle producer. */
export function parseSimaticMapping(source: string): YAMLMap {
  if (vciSourceBytes(source) > MAX_VCI_SOURCE_BYTES) {
    throw new Error("SIMATIC SD source exceeds the 32 MiB file limit.");
  }
  if (simaticVersion(source) !== "2.0") throw new Error("Expected the SIMATIC SD header #Version: 2.0.");

  let document: ReturnType<typeof parseDocument>;
  try {
    document = parseDocument(source, { schema: "failsafe", prettyErrors: false });
  } catch (error) {
    if (error instanceof RangeError) throw new Error("SIMATIC SD YAML nesting is too deep.", { cause: error });
    throw error;
  }
  if (document.errors.length) throw new Error("Could not read SIMATIC SD YAML syntax.");
  if (!isMap(document.contents)) throw new Error("Expected one YAML mapping document.");

  // SIMATIC SD does not use aliases. Bound tree depth before any recursive projection.
  let remaining = MAX_NODES;
  function check(node: unknown, depth: number): void {
    if (--remaining < 0) throw new Error("SIMATIC SD YAML has too many nodes.");
    if (isAlias(node)) throw new Error("YAML aliases are unsupported.");
    if (isMap(node) || isSeq(node)) {
      if (depth >= MAX_COLLECTION_DEPTH) throw new Error("SIMATIC SD YAML nesting is too deep.");
      if (isMap(node)) {
        for (const { key, value } of node.items) {
          check(key, depth + 1);
          check(value, depth + 1);
        }
      } else {
        for (const value of node.items) check(value, depth + 1);
      }
    }
  }
  check(document.contents, 0);
  return document.contents;
}

export function scalar(node: unknown): string | undefined {
  return isScalar(node) && typeof node.value === "string" ? node.value : undefined;
}

export function scalarAt(map: YAMLMap, key: string): string | undefined {
  return scalar(map.get(key, true));
}

export function mappingAt(map: YAMLMap | undefined, key: string): YAMLMap | undefined {
  const node = map?.get(key, true);
  return isMap(node) ? node : undefined;
}

export function decimal(text: string | undefined): number | undefined {
  if (text === undefined || !DECIMAL.test(text.trim())) return undefined;
  const result = Number(text);
  return Number.isFinite(result) ? result : undefined;
}

export function numericAt(map: YAMLMap, key: string): number | undefined {
  return decimal(scalarAt(map, key));
}

function propertyValue(node: unknown, name?: string): unknown {
  if (isMap(node)) return properties(node);
  if (isSeq(node)) return node.items.map((item) => propertyValue(item));
  const text = scalar(node);
  if (text === undefined) return null;
  if (!isScalar(node) || node.type !== Scalar.PLAIN) return text;
  if (text === "" || text === "~") return null;
  // Tag and list names may themselves be words such as True or null, or digits.
  if (name !== undefined && NAME_KEYS.has(name)) return text;
  if (text.toLowerCase() === "null") return null;
  const bool = text.trim().toLowerCase();
  if (bool === "true") return true;
  if (bool === "false") return false;
  const number = Number(text);
  return Number.isSafeInteger(number) && String(number) === text ? number : text;
}

export function properties(map: YAMLMap, excluded?: string): Record<string, unknown> {
  const values = new Map<string, unknown>();
  for (const { key, value } of map.items) {
    const name = scalar(key);
    if (name !== undefined && name !== excluded && !values.has(name)) {
      values.set(name, propertyValue(value, name));
    }
  }
  return Object.fromEntries(values);
}
