import type { Bundle, FaceplateDefinition, GraphicsIndex, InventoryReport, ListsIndex, Scenario, ScreenView } from "../generated/types";
import {
  validateBundle,
  validateFaceplate,
  validateGraphics,
  validateInventory,
  validateLists,
  validateScenario,
  validateScreen,
  type AjvError,
  type GeneratedValidator,
} from "../generated/validators";
import { strings } from "../strings";

const text = strings.validation;

export type ValidationResult<T> =
  { ok: true; value: T } | { ok: false; errors: string[] };

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** Friendly messages for the `pattern` keyword, keyed by the shared definition that owns the pattern. */
const PATTERN_MESSAGES: ReadonlyArray<readonly [string, string]> = [
  ["/$defs/relativePath/", text.relativePath],
  ["/$defs/cultureName/", text.cultureName],
  ["/$defs/semverLike/", text.semverLike],
];

const FORMAT_MESSAGES: Readonly<Record<string, string>> = {
  "date-time": text.dateTime,
};

function decodePointerSegment(segment: string): string {
  return segment.replace(/~1/g, "/").replace(/~0/g, "~");
}

/** Turns a JSON pointer such as /contents/scenarios/0 into contents.scenarios[0]. */
export function readablePath(instancePath: string): string {
  if (instancePath === "") return text.root;
  return instancePath
    .slice(1)
    .split("/")
    .map(decodePointerSegment)
    .reduce((path, segment) => {
      if (/^\d+$/.test(segment)) return `${path}[${segment}]`;
      if (IDENTIFIER.test(segment))
        return path === "" ? segment : `${path}.${segment}`;
      return `${path}[${JSON.stringify(segment)}]`;
    }, "");
}

function describeType(type: unknown): string {
  const types = Array.isArray(type)
    ? type.map(String)
    : String(type).split(",");
  if (types.length <= 1) return types.join("");
  return text.alternatives(types.slice(0, -1), types.at(-1) ?? "");
}

function formatValue(value: unknown): string {
  return value === undefined ? "undefined" : JSON.stringify(value);
}

function describeError(error: AjvError): string {
  const params = error.params;
  // The only property names the schemas constrain are the tag names of a scenario.
  if (error.propertyName === "") return text.emptyTagName;
  switch (error.keyword) {
    case "required":
      return text.missingProperty(formatValue(params.missingProperty));
    case "additionalProperties":
      return text.unexpectedProperty(formatValue(params.additionalProperty));
    case "const":
      return text.mustBe(formatValue(params.allowedValue));
    case "enum": {
      const allowed = Array.isArray(params.allowedValues)
        ? params.allowedValues
        : [];
      return text.oneOf(allowed.map(formatValue));
    }
    case "type":
      return text.mustBe(describeType(params.type));
    case "minLength":
      return params.limit === 1
        ? text.empty
        : text.tooShort(String(params.limit));
    case "uniqueItems":
      return text.duplicates(String(params.j), String(params.i));
    case "format":
      return (
        FORMAT_MESSAGES[String(params.format)] ??
        text.format(String(params.format))
      );
    case "pattern":
      return (
        PATTERN_MESSAGES.find(([key]) => error.schemaPath.includes(key))?.[1] ??
        text.pattern
      );
    default:
      return error.message ?? text.failed(error.keyword);
  }
}

/** A broken file can produce an error per value; more lines than this are summed up. */
const MAX_ERROR_LINES = 50;

/**
 * Converts Ajv errors into short, de-duplicated, human-readable lines: `<path>: <problem>`. Past the
 * limit, a last line says how many more there are.
 */
export function formatValidationErrors(
  errors: readonly AjvError[] | null | undefined,
): string[] {
  const lines = (errors ?? [])
    // propertyNames reports the offending key once more as a nested error; the nested one is enough.
    .filter((error) => error.keyword !== "propertyNames")
    .map(
      (error) => `${readablePath(error.instancePath)}: ${describeError(error)}`,
    );
  const unique = [...new Set(lines)];
  if (unique.length === 0) return [`${text.root}: ${text.notValid}`];
  const hidden = unique.length - MAX_ERROR_LINES;
  return hidden > 0
    ? [...unique.slice(0, MAX_ERROR_LINES), text.more(hidden)]
    : unique;
}

function run<T>(
  validator: GeneratedValidator<T>,
  data: unknown,
): ValidationResult<T> {
  if (validator(data)) return { ok: true, value: data };
  return { ok: false, errors: formatValidationErrors(validator.errors) };
}

/** Validates the contents of a bundle.json manifest against schema/bundle.schema.json. */
export function validateBundleManifest(
  data: unknown,
): ValidationResult<Bundle> {
  return run(validateBundle, data);
}

/** Validates a scenario file against schema/scenario.schema.json. */
export function validateScenarioFile(
  data: unknown,
): ValidationResult<Scenario> {
  return run(validateScenario, data);
}

export function validateFaceplateDefinition(data: unknown): ValidationResult<FaceplateDefinition> {
  const result = run(validateFaceplate, data);
  if (!result.ok) return result;
  const { type, version, compiledName } = result.value;
  if (type.trim() === "" || compiledName !== `${type}_V_${version.replaceAll(".", "_")}`) {
    return { ok: false, errors: ["compiledName must match the faceplate type and version."] };
  }
  return result;
}

export function validateInventoryReport(data: unknown): ValidationResult<InventoryReport> {
  return run(validateInventory, data);
}

export function validateGraphicsIndex(data: unknown): ValidationResult<GraphicsIndex> {
  const result = run(validateGraphics, data);
  if (!result.ok) return result;

  const names = new Set<string>();
  const ids = new Set<number>();
  const files = new Set<string>();
  for (const graphic of result.value.graphics) {
    if (graphic.name !== null) {
      if (names.has(graphic.name)) return { ok: false, errors: ["Duplicate project graphic name."] };
      names.add(graphic.name);
    }
    const file = graphic.file.toLowerCase();
    if (files.has(file)) return { ok: false, errors: ["Duplicate graphics file path."] };
    if (ids.has(graphic.id)) return { ok: false, errors: ["Duplicate graphic element ID."] };
    files.add(file);
    ids.add(graphic.id);
  }
  return result;
}

export function validateListsIndex(data: unknown): ValidationResult<ListsIndex> {
  const result = run(validateLists, data);
  if (!result.ok) return result;
  const { textLists, graphicLists } = result.value;
  for (const [kind, lists] of [["textLists", textLists], ["graphicLists", graphicLists]] as const) {
    const identities = new Set<string>();
    for (const name of Object.keys(lists)) {
      const list = lists[name];
      if (list?.id === undefined) continue;
      const identity = `${list.objectId ?? ""}:${list.id}`;
      if (identities.has(identity)) return { ok: false, errors: [`${kind} contains a duplicate list identity.`] };
      identities.add(identity);
    }
  }
  return result;
}

/** Validates the inspector projection of a screen in a VCI bundle. */
export function validateScreenView(data: unknown): ValidationResult<ScreenView> {
  let result;
  try {
    result = run(validateScreen, data);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return { ok: false, errors: ["The screen object tree exceeds the supported depth."] };
  }
  if (!result.ok) return result;

  const ids = new Set<string>();
  const pending = [result.value.root];
  while (pending.length > 0) {
    const node = pending.pop();
    if (!node) break;
    if (ids.has(node.id)) {
      return { ok: false, errors: ["The screen object tree contains duplicate node IDs."] };
    }
    ids.add(node.id);
    for (const child of node.children) pending.push(child);
  }
  return result;
}
