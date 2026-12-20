import { isMap, isScalar, Scalar, stringify, type Pair, type YAMLMap } from "yaml";
import { integerValue, integerWidth, isRealType, scalarType } from "../render/bindings/scalarValues";
import { validateTiaName, validateVciFileStem } from "./importDiagnostics";
import { decimal, mappingAt, parseSimaticMapping, scalarAt } from "./projection/yaml";
import { entry, reject, StructuralEditError, StructuralYaml, type Span } from "./structuralYaml";

export interface InternalTagInput {
  name: string;
  dataType?: string;
  initialValue?: string | null;
  comment?: string | null;
}

export type InternalTagOperation =
  | { op: "createTagTable"; path: string }
  | { op: "upsertInternalTags"; path: string; rows: InternalTagInput[] }
  | { op: "renameInternalTag"; path: string; name: string; newName: string }
  | { op: "deleteInternalTag"; path: string; name: string };

interface TagRow {
  name: string;
  dataType: string;
  initialValue?: string;
  comment?: string;
  editable: boolean;
}

interface RowEntry {
  name: string;
  fields: YAMLMap;
  group: string;
  pair: Pair;
}

interface TagTable {
  name: string;
  fields: YAMLMap;
  rows: RowEntry[];
}

type Patch = Span & { text: string };
type Diagnostic = { severity: "error" | "warning"; code: string; message: string };

const suffix = ".hmi.yml";
const tagGroups = ["SimpleTags", "StructureTags", "ArrayTags"];
const yamlOptions = { schema: "failsafe", lineWidth: 0, blockQuote: false } as const;
const textLengths = new Map([["Char", 1], ["WChar", 1], ["String", 254], ["WString", 254]]);
export const internalTagDataTypes = [
  "Bool", "Byte", "SInt", "USInt", "Word", "Int", "UInt", "DWord", "DInt", "UDInt",
  "LWord", "LInt", "ULInt", "Real", "LReal", ...textLengths.keys(),
];

function normalized(name: string): string {
  return name.toLowerCase();
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pathInfo(path: string) {
  const parts = path.split("/");
  const folder = parts.findIndex((part) => normalized(part) === "hmi tags");
  const filename = parts.at(-1)!;
  const name = filename.slice(0, -suffix.length);
  if (parts[0] !== "source" || folder < 1 || folder >= parts.length - 1 || !normalized(filename).endsWith(suffix) || !name ||
      parts.some((part) => !part || /[<>:"|?*\\\p{Cc}]/u.test(part) || /[ .]$/u.test(part))) {
    return undefined;
  }
  return { name, folder: normalized(parts.slice(0, folder + 1).join("/") + "/") };
}

function tagName(name: string): void {
  if (name.trim() !== name || validateTiaName(name)) reject("invalid_internal_tag_name", `Invalid internal tag name "${name}".`);
}

function namedMaps(map: YAMLMap): { name: string; fields: YAMLMap; pair: Pair }[] {
  return map.items.map((pair) => {
    if (!isScalar(pair.key) || typeof pair.key.value !== "string" || !pair.key.value || !isMap(pair.value)) {
      return reject("invalid_tag_table_source", "Expected named YAML mappings in the tag source.");
    }
    return { name: pair.key.value, fields: pair.value, pair };
  });
}

function tablesIn(path: string, source: string): TagTable[] {
  const info = pathInfo(path) ?? reject("invalid_tag_table_path", `Invalid HMI tag table path "${path}".`);
  const root = parseSimaticMapping(source);
  const tables = mappingAt(root, "TagTables");
  const named = tables ? namedMaps(tables) : !root.has("TagTables") && tagGroups.some((group) => root.has(group))
    ? [{ name: info.name, fields: root }] : [];
  if (!named.length) reject("invalid_tag_table_source", `No tag table found in "${path}".`);
  return named.map(({ name, fields }) => ({ name, fields, rows: tagGroups.flatMap((group) => {
    if (!fields.has(group)) return [];
    const mapped = mappingAt(fields, group) ?? reject("invalid_tag_table_source", `Expected a mapping for "${group}" in "${path}".`);
    return namedMaps(mapped).map((row) => ({ ...row, group }));
  }) }));
}

function namedTable(path: string, source: string): TagTable {
  const tables = tablesIn(path, source);
  if (tables.length === 1) return tables[0]!;
  const name = pathInfo(path)!.name;
  return tables.find((table) => table.name === name) ??
    reject("ambiguous_tag_table", `No unique table matching "${name}" was found in the tag source.`);
}

function internal(row: RowEntry): boolean {
  return row.group === "SimpleTags" && scalarAt(row.fields, "ObjectType") === "HmiSimpleTag" &&
    ["Connection", "Address", "SymbolicAddress", "PlcTag"].every((key) => !row.fields.has(key) || scalarAt(row.fields, key) === "");
}

function valueKey(fields: YAMLMap): "InitialValue" | "StartValue" {
  if (fields.has("InitialValue") && fields.has("StartValue")) {
    reject("ambiguous_internal_tag_value", "A tag contains both InitialValue and StartValue.");
  }
  return fields.has("StartValue") ? "StartValue" : "InitialValue";
}

export function readInternalTagTable(path: string, source: string): { name: string; rows: TagRow[] } {
  const table = namedTable(path, source);
  return { name: table.name, rows: table.rows.map((row) => {
    const initialValue = scalarAt(row.fields, "InitialValue") ?? scalarAt(row.fields, "StartValue");
    const comment = scalarAt(row.fields, "Comment");
    return { name: row.name, dataType: scalarAt(row.fields, "DataType") ?? scalarAt(row.fields, "StructureType") ?? "Unknown",
      ...(initialValue !== undefined && { initialValue }), ...(comment !== undefined && { comment }), editable: internal(row) };
  }) };
}

function canonicalType(input: string): string {
  const type = internalTagDataTypes.find((candidate) => normalized(candidate) === scalarType(input));
  return type ?? reject("unsupported_internal_tag_type", `Unsupported internal tag type "${input}".`);
}

function defaultLength(type: string): number {
  const width = integerWidth(type);
  if (width !== undefined) return Math.abs(width) / 8;
  return textLengths.get(type) ?? (type === "LReal" ? 8 : type === "Real" ? 4 : 1);
}

function validatedValue(type: string, name: string, value: string, length: number): string {
  const invalid = () => reject("invalid_internal_tag_value", `Invalid ${type} initial value for "${name}".`);
  const kind = scalarType(type);
  if (kind === "bool") {
    const bool = normalized(value.trim());
    if (bool === "true" || bool === "1") return "True";
    if (bool === "false" || bool === "0") return "False";
    return invalid();
  }
  const width = integerWidth(type);
  if (width !== undefined) {
    const bits = BigInt(Math.abs(width));
    const limit = 1n << (width < 0 ? bits : bits - 1n);
    const integer = integerValue(value);
    return integer !== undefined && integer >= (width < 0 ? 0n : -limit) && integer < limit ? value.trim() : invalid();
  }
  if (isRealType(type)) {
    const real = decimal(value);
    return real !== undefined && (kind === "lreal" || Number.isFinite(Math.fround(real))) ? value.trim() : invalid();
  }
  if (textLengths.has(type)) {
    if (kind.endsWith("char") && value.length !== 1) return invalid();
    return value.length <= length ? value : invalid();
  }
  return invalid();
}

function renderScalar(value: string): string {
  return value === "" ? '""' : stringify(value, yamlOptions).trimEnd();
}

function scalarPatch(yaml: StructuralYaml, node: Scalar, value: string): Patch {
  if (!node.range || node.anchor || node.tag) return reject("unsupported_yaml_layout", "An affected scalar cannot be changed in place.");
  const [start, end] = node.range;
  let text = renderScalar(value);
  if (start === end && yaml.source.at(start - 1) === ":") text = " " + text;
  if (node.type === Scalar.BLOCK_LITERAL || node.type === Scalar.BLOCK_FOLDED) {
    if (node.comment !== undefined) text += ` #${node.comment}`;
    if (yaml.source.at(end - 1) === "\n") text += yaml.newline;
  }
  return { start, end, text };
}

function renderMapping(yaml: StructuralYaml, fields: Record<string, unknown>, indent: number): string {
  return yaml.shift(stringify(fields, yamlOptions).replaceAll("\n", yaml.newline), indent);
}

function editTagRow(yaml: StructuralYaml, row: RowEntry, input: InternalTagInput, baseline?: RowEntry): Patch[] {
  const fields = row.fields;
  const initial = valueKey(fields);
  const currentType = scalarAt(fields, "DataType");
  const type = input.dataType === undefined ? currentType : canonicalType(input.dataType);
  const typeChanged = type !== undefined && scalarType(type) !== scalarType(currentType ?? "");
  const existingValue = scalarAt(fields, initial);
  const length = !typeChanged ? decimal(scalarAt(fields, "MaxLength")) : undefined;
  const set = new Map<string, string | null>();
  if (typeChanged && type !== undefined) {
    set.set("DataType", type);
    set.set("MaxLength", String(defaultLength(type)));
  }
  const candidate = input.initialValue === undefined && typeChanged ? existingValue : input.initialValue;
  if (candidate !== undefined) {
    const previous = baseline && scalarAt(baseline.fields, valueKey(baseline.fields));
    if ((candidate === null || candidate === "") && previous !== undefined && previous !== "") {
      reject("tia_tag_value_cannot_clear", `The initial value of "${input.name}" must be cleared in TIA.`);
    }
    if (candidate === null) set.set(initial, null);
    else {
      const knownType = canonicalType(type ?? "");
      set.set(initial, validatedValue(knownType, input.name, candidate, length ?? defaultLength(knownType)));
    }
  }
  if (input.comment !== undefined) {
    const previous = baseline && scalarAt(baseline.fields, "Comment");
    if ((input.comment === null || input.comment === "") && previous !== undefined && previous !== "") {
      reject("tia_tag_value_cannot_clear", `The comment of "${input.name}" must be cleared in TIA.`);
    }
    set.set("Comment", input.comment);
  }

  const edits: Patch[] = [];
  const added = new Map<string, string>();
  // Flow-mapping punctuation is not a standalone line and cannot use these block patches.
  if (fields.flow && set.size) reject("unsupported_yaml_layout", "Internal tag edits require block YAML mappings.");
  for (const [key, next] of set) {
    const pair = entry(fields, key);
    if (!pair) {
      if (next !== null) added.set(key, next);
    } else if (!isScalar(pair.value)) {
      reject("unsupported_yaml_layout", `"${key}" is not a scalar internal tag property.`);
    } else if (next === null) {
      edits.push({ ...yaml.pairSpan(pair), text: "" });
    } else if (pair.value.value !== next) {
      edits.push(scalarPatch(yaml, pair.value, next));
    }
  }
  if (added.size) edits.push(yaml.append(fields, renderMapping(yaml, Object.fromEntries(added), yaml.indent(fields))));
  return edits;
}

function newTag(input: InternalTagInput): Record<string, unknown> {
  const type = canonicalType(input.dataType ?? "");
  const length = defaultLength(type);
  const initial = input.initialValue == null ? undefined : validatedValue(type, input.name, input.initialValue, length);
  return { ObjectType: "HmiSimpleTag", DataType: type, AcquisitionCycle: "T1s", AccessMode: "SymbolicAccess", MaxLength: String(length),
    ...(initial !== undefined && { InitialValue: initial }), ...(input.comment != null && { Comment: input.comment }) };
}

function operationsAt(raw: unknown): InternalTagOperation {
  if (!record(raw) || typeof raw.path !== "string" || !pathInfo(raw.path)) {
    return reject("invalid_tag_table_path", "An internal tag operation needs a valid project HMI tag table path.");
  }
  const { op, path } = raw;
  if (op === "createTagTable") return { op, path };
  if (op === "deleteInternalTag" && typeof raw.name === "string") return { op, path, name: raw.name };
  if (op === "renameInternalTag" && typeof raw.name === "string" && typeof raw.newName === "string") {
    return { op, path, name: raw.name, newName: raw.newName };
  }
  if (op === "upsertInternalTags" && Array.isArray(raw.rows) && raw.rows.length) {
    const rows = raw.rows.map((item: unknown) => {
      if (!record(item) || typeof item.name !== "string" || (item.dataType !== undefined && typeof item.dataType !== "string") ||
          (item.initialValue !== undefined && item.initialValue !== null && typeof item.initialValue !== "string") ||
          (item.comment !== undefined && item.comment !== null && typeof item.comment !== "string") ||
          Object.keys(item).some((key) => !["name", "dataType", "initialValue", "comment"].includes(key))) {
        return reject("invalid_internal_tag_row", "Expected a name and optional DataType, InitialValue and Comment fields for each tag.");
      }
      return item as unknown as InternalTagInput;
    });
    return { op, path, rows };
  }
  return reject("invalid_internal_tag_operation", "Invalid internal tag operation.");
}

function occupiedNames(project: ReadonlyMap<string, string>, path: string, table: TagTable): Set<string> {
  const folder = pathInfo(path)!.folder;
  const names = new Set<string>();
  for (const [other, source] of project) {
    if (!normalized(other).startsWith(folder) || !normalized(other).endsWith(suffix)) continue;
    for (const candidate of tablesIn(other, source)) {
      if (other !== path || candidate.name !== table.name) {
        for (const row of candidate.rows) names.add(normalized(row.name));
      }
    }
  }
  return names;
}

function findRow(table: TagTable | undefined, name: string): RowEntry | undefined {
  const matches = table?.rows.filter((row) => normalized(row.name) === normalized(name)) ?? [];
  if (matches.length > 1) reject("ambiguous_internal_tag", `The tag "${name}" has multiple matching rows.`);
  return matches[0];
}

function enforceInternal(row: RowEntry): void {
  if (!internal(row)) reject("unsupported_internal_tag", `Only simple internal tags can be edited. "${row.name}" is read-only.`);
}

function requireFree(name: string, occupied: Set<string>): void {
  if (occupied.has(normalized(name))) reject("internal_tag_name_taken", `The tag name "${name}" is already in use on this device.`);
}

function upsertRows(yaml: StructuralYaml, table: TagTable, baseline: TagTable | undefined, occupied: Set<string>, rows: InternalTagInput[]): string {
  const edits: Patch[] = [];
  const added = new Map<string, Record<string, unknown>>();
  const visited = new Set<string>();
  for (const input of rows) {
    tagName(input.name);
    requireFree(input.name, occupied);
    requireFree(input.name, visited);
    visited.add(normalized(input.name));
    const row = findRow(table, input.name);
    if (!row) added.set(input.name, newTag(input));
    else {
      enforceInternal(row);
      edits.push(...editTagRow(yaml, row, input, findRow(baseline, row.name)));
    }
  }
  if (added.size) {
    const text = renderMapping(yaml, Object.fromEntries(added), yaml.childIndent(table.fields, "SimpleTags"));
    const append = yaml.appendTo(table.fields, "SimpleTags", text);
    const coincident = edits.find((patch) => patch.start === append.start && patch.end === append.end && patch.start === patch.end);
    if (coincident) coincident.text += append.text;
    else edits.push(append);
  }
  return yaml.patch(edits);
}

function renameOrDelete(yaml: StructuralYaml, table: TagTable, baseline: TagTable | undefined,
  occupied: Set<string>, operation: Extract<InternalTagOperation, { op: "renameInternalTag" | "deleteInternalTag" }>): string {
  const row = findRow(table, operation.name) ?? reject("internal_tag_not_found", `No tag named "${operation.name}" exists in this table.`);
  enforceInternal(row);
  if (findRow(baseline, row.name)) reject("original_tia_tag", `Rename or delete the original tag "${row.name}" in TIA.`);
  if (operation.op === "renameInternalTag") {
    tagName(operation.newName);
    if (operation.newName === row.name) return yaml.source;
    requireFree(operation.newName, occupied);
    if (normalized(operation.newName) !== normalized(row.name) && findRow(table, operation.newName)) {
      reject("internal_tag_name_taken", `The tag name "${operation.newName}" is already in use on this device.`);
    }
    const map = mappingAt(table.fields, row.group);
    if (!map || map.flow || !isScalar(row.pair.key)) return reject("unsupported_yaml_layout", "Internal tag edits require block YAML mappings.");
    return yaml.patch([scalarPatch(yaml, row.pair.key, operation.newName)]);
  }

  const group = mappingAt(table.fields, row.group)!;
  const span = yaml.pairSpan(row.pair);
  if (group.items.length > 1) return yaml.patch([{ ...span, text: "" }]);
  // Retain the group and any comments attached to its own heading.
  const key = entry(table.fields, row.group)?.key;
  if (!isScalar(key) || !key.range || group.flow) return reject("unsupported_yaml_layout", "Internal tag edits require block YAML mappings.");
  const colon = /^ *:/u.exec(yaml.source.slice(key.range[1]))?.[0];
  if (!colon) return reject("unsupported_yaml_layout", "The tag group has no editable heading.");
  const offset = key.range[1] + colon.length;
  return yaml.patch([{ ...span, text: "" }, { start: offset, end: offset, text: " {}" }]);
}

/** Plan a transaction over the retained TIA source files. A rejected operation publishes no changes. */
export function editInternalTags(input: { files: Record<string, string>; baseline: Record<string, string>; operations: unknown[] }):
  { changes: Record<string, string | null>; diagnostics: Diagnostic[] } {
  const files = new Map(Object.entries(input.files));
  const changed = new Set<string>();
  try {
    for (const raw of input.operations) {
      const operation = operationsAt(raw);
      const { path } = operation;
      if (operation.op === "createTagTable") {
        const key = normalized(path);
        if ([...files.keys(), ...Object.keys(input.baseline)].some((existing) => normalized(existing) === key)) {
          reject("tag_table_exists", `A tag table already uses "${path}".`);
        }
        const name = pathInfo(path)!.name;
        const nameProblem = validateVciFileStem(name);
        if (nameProblem) reject("invalid_tag_table_name", nameProblem);
        files.set(path, "#Version: 2.0\n#DirectExport\n\n" + stringify({ TagTables: {
          [name]: { ObjectType: "TagTable", SimpleTags: {} },
        } }, yamlOptions));
      } else {
        const source = files.get(path) ?? reject("tag_table_not_found", `Tag table "${path}" is unavailable.`);
        const yaml = new StructuralYaml(source);
        const table = namedTable(path, source);
        const baseline = Object.hasOwn(input.baseline, path) ? namedTable(path, input.baseline[path]!) : undefined;
        const occupied = occupiedNames(files, path, table);
        const next = operation.op === "upsertInternalTags"
          ? upsertRows(yaml, table, baseline, occupied, operation.rows)
          : renameOrDelete(yaml, table, baseline, occupied, operation);
        namedTable(path, next);
        files.set(path, next);
      }
      changed.add(path);
    }
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { changes: {}, diagnostics: [{ severity: "error", code: error instanceof StructuralEditError ? error.code : "invalid_tag_table_source",
      message: error.message }] };
  }
  return { changes: Object.fromEntries([...changed].flatMap((path) => {
    const source = files.get(path)!;
    return input.files[path] === source ? [] : [[path, source]];
  })), diagnostics: [] };
}

const pasteFields = ["name", "dataType", "initialValue", "comment"] as const;
const pasteHeaders = new Map<string, typeof pasteFields[number]>([
  ["name", "name"], ["tagname", "name"], ["datatype", "dataType"], ["type", "dataType"],
  ["initialvalue", "initialValue"], ["startvalue", "initialValue"], ["comment", "comment"],
]);

function clipboardRows(input: string): string[][] {
  const cells: string[][] = [[]];
  let cell = "";
  let quoted = false;
  let closed = false;
  for (let offset = 0; offset < input.length; offset++) {
    const char = input[offset]!;
    if (quoted) {
      if (char !== '"') cell += char;
      else if (input[offset + 1] === '"') {
        cell += char;
        offset++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (char === "\t" || char === "\r" || char === "\n") {
      cells.at(-1)!.push(cell);
      cell = "";
      closed = false;
      if (char !== "\t") cells.push([]);
      if (char === "\r" && input[offset + 1] === "\n") offset++;
    } else if (!cell && !closed && char === '"') quoted = true;
    else if (closed) throw new Error("An Excel cell has text after its closing quote.");
    else cell += char;
  }
  if (quoted) throw new Error("An Excel cell has an unclosed quote.");
  cells.at(-1)!.push(cell);
  return cells.filter((row) => row.some((value) => value.trim()));
}

/** Excel's plain-text clipboard uses TSV with CSV-style quoting for multiline fields. */
export function parseInternalTagPaste(text: string): InternalTagInput[] {
  if (text.length > 4 * 1024 * 1024) throw new Error("The Excel paste exceeds 4 MiB.");
  const rows = clipboardRows(text.replace(/^\uFEFF/u, ""));
  if (!rows.length) throw new Error("Paste at least one internal tag row.");
  const header = rows[0]!.map((cell) => pasteHeaders.get(normalized(cell.trim()).replace(/[ _-]/gu, "")));
  const hasHeader = header.includes("name") && (header.length === 1 || header.some((field) => field && field !== "name") || header.filter((field) => field === "name").length > 1);
  if (hasHeader && (header.includes(undefined) || new Set(header).size !== header.length)) {
    throw new Error("The Excel header must use distinct Name, DataType, InitialValue and Comment columns.");
  }
  const fields = hasHeader ? header : pasteFields;
  const data = hasHeader ? rows.slice(1) : rows;
  if (!data.length) throw new Error("Paste at least one internal tag row below the header.");
  return data.map((cells, index) => {
    if (cells.length > fields.length) throw new Error(`Tag row ${index + 1} has too many columns.`);
    const row = Object.fromEntries(cells.flatMap((cell, column) => {
      const field = fields[column]!;
      const value = field === "name" || field === "dataType" ? cell.trim() : cell;
      return value === "" ? [] : [[field, value]];
    }));
    if (!row.name) throw new Error(`Tag row ${index + 1} has no name.`);
    return row as unknown as InternalTagInput;
  });
}
