import { catalogueTarget, getItemDescription } from "./catalogue";
import { editScreen, type ScreenEditDiagnostic, type ScreenEditOperation, type ScreenEditResult } from "./screenEdits";

export function describeItemTypeJson(type: string): string {
  const item = getItemDescription(type);
  return JSON.stringify(item ? { type, target: catalogueTarget, ...item } : null);
}

/** Plain JSON bridge for the .NET host. The editing core itself has no host dependencies. */
export function editScreenJson(input: string): string {
  let request: unknown;
  try {
    request = JSON.parse(input) as unknown;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  if (!isRecord(request) || typeof request.source !== "string") {
    return JSON.stringify(failure({ source: "" }, "invalid_edit_request", "An edit request must contain a source string."));
  }
  const { source, textLibrary, batch } = request;
  if (textLibrary !== undefined && typeof textLibrary !== "string") {
    return JSON.stringify(failure({ source }, "invalid_edit_request", "The optional text library must be a string."));
  }
  const files = textLibrary === undefined ? { source } : { source, textLibrary };
  if (!isRecord(batch) || !isName(batch.screen) || !Array.isArray(batch.operations)) {
    return JSON.stringify(failure(files, "invalid_edit_batch", "An edit batch needs a screen name and an operations array."));
  }
  const operations: ScreenEditOperation[] = [];
  for (const [index, raw] of batch.operations.entries()) {
    const operation = readOperation(raw);
    if (!operation) {
      const location = isRecord(raw) ? {
        ...(isName(raw.item) ? { item: raw.item } : {}),
        ...(isName(raw.property) ? { property: raw.property } : {}),
      } : {};
      return JSON.stringify(failure(files, "invalid_operation", `Operation ${index + 1} is invalid.`, {
        screen: batch.screen, ...location,
      }));
    }
    operations.push(operation);
  }
  return JSON.stringify(editScreen({ ...files, batch: { screen: batch.screen, operations } }));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isName(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPosition(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function readOperation(value: unknown): ScreenEditOperation | undefined {
  if (!isRecord(value) || !isName(value.item) || (value.layer !== undefined && !isName(value.layer))) return undefined;
  const target = { item: value.item, ...(value.layer === undefined ? {} : { layer: value.layer }) };
  const { op, property, left, top } = value;
  switch (op) {
    case "moveItem":
      if ((left === undefined && top === undefined) || (left !== undefined && !isPosition(left)) ||
          (top !== undefined && !isPosition(top))) return undefined;
      return { ...target, op, ...(left === undefined ? {} : { left }), ...(top === undefined ? {} : { top }) };
    case "setProperty":
      if (!isName(property) || !(typeof value.value === "boolean" || typeof value.value === "string" ||
          (typeof value.value === "number" && Number.isFinite(value.value)))) return undefined;
      return { ...target, op, property, value: value.value };
    case "setText":
      if ((property !== undefined && property !== "Text") || typeof value.text !== "string" ||
          (value.language !== undefined && !isName(value.language))) return undefined;
      return { ...target, op, text: value.text, ...(value.language === undefined ? {} : { language: value.language }) };
    case "bindTag":
      if (!isName(property) || !isName(value.tag)) return undefined;
      return { ...target, op, property, tag: value.tag };
    default:
      return undefined;
  }
}

function failure(
  files: { source: string; textLibrary?: string },
  code: string,
  message: string,
  location: Pick<ScreenEditDiagnostic, "screen" | "item" | "property"> = {},
): ScreenEditResult {
  return { ...files, diagnostics: [{ severity: "error", code, message, ...location }] };
}
