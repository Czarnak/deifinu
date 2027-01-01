import { parse } from "acorn";
import { catalogueTarget, getItemDescription } from "./catalogue";
import { interfaceEventResolver } from "./faceplateEvents";
import { checkScreenImport, checkScriptImport, checkTagTableImport } from "./importDiagnostics";
import { isObjectOperationName, parseObjectOperation } from "./objectEdits";
import { editGlobalScripts } from "./globalScriptEdits";
import { editInternalTags } from "./internalTagEdits";
import { editScreen, type ScreenEditDiagnostic, type ScreenEditOperation, type ScreenEditResult, type ScreenSourceFiles } from "./screenEdits";
import {
  ProjectScreenError, completeProjectScreenChange, prepareProjectScreenChange,
  type PreparedScreenChange, type ProjectScreenCommand, type ProjectScreenInventory,
} from "./projectScreenLifecycle";
import { verifyScreenRequest } from "./verifyScreenImport";
import { planWorkspaceIntake } from "./workspaceIntake";

export function describeItemTypeJson(type: string): string {
  const item = getItemDescription(type);
  return JSON.stringify(item ? { type, target: catalogueTarget, ...item } : null);
}

/** Only changed screens need their source text passed back across the V8 boundary. */
export function planWorkspaceIntakeJson(input: string): string {
  const { source, screen, sourcePath } = JSON.parse(input) as { source: string; screen: string; sourcePath: string };
  try {
    const plan = planWorkspaceIntake(source, screen, sourcePath);
    return JSON.stringify({ ...(plan.adjustments.length && { source: plan.source }), adjustments: plan.adjustments });
  } catch (error) {
    return JSON.stringify({ error: error instanceof Error ? error.message : `Cannot adjust screen ${screen}.` });
  }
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
  const { source, textLibrary, fontLibrary, eventModule, triggerModule, sourceStem, projectLanguages, batch } = request;
  if (textLibrary !== undefined && typeof textLibrary !== "string") {
    return JSON.stringify(failure({ source }, "invalid_edit_request", "The optional text library must be a string."));
  }
  if (eventModule !== undefined && typeof eventModule !== "string") {
    return JSON.stringify(failure({ source }, "invalid_edit_request", "The optional event module must be a string."));
  }
  if (triggerModule !== undefined && typeof triggerModule !== "string") {
    return JSON.stringify(failure({ source }, "invalid_edit_request", "The optional trigger module must be a string."));
  }
  if (fontLibrary !== undefined && typeof fontLibrary !== "string") {
    return JSON.stringify(failure({ source }, "invalid_edit_request", "The optional font library must be a string."));
  }
  if (sourceStem !== undefined && !isName(sourceStem)) {
    return JSON.stringify(failure({ source }, "invalid_edit_request", "The optional source stem must be a nonempty string."));
  }
  const files = {
    source,
    ...(textLibrary === undefined ? {} : { textLibrary }),
    ...(fontLibrary === undefined ? {} : { fontLibrary }),
    ...(eventModule === undefined ? {} : { eventModule }),
    ...(triggerModule === undefined ? {} : { triggerModule }),
  };
  if (projectLanguages !== undefined && !isStringList(projectLanguages)) {
    return JSON.stringify(failure(files, "invalid_edit_request", "The optional project languages must be an array of strings."));
  }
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
  return JSON.stringify(editScreen({ ...files, ...(sourceStem === undefined ? {} : { sourceStem }),
    ...(projectLanguages === undefined ? {} : { projectLanguages }),
    ...(isRecord(request.faceplateEvents) &&
      { interfaceEvents: interfaceEventResolver(new Map(Object.entries(request.faceplateEvents))) }),
    batch: { screen: batch.screen, operations } }));
}

export function projectScreenLifecycleJson(input: string): string {
  const { inventory, command, prepared, files } = JSON.parse(input) as {
    inventory: ProjectScreenInventory;
    command: ProjectScreenCommand;
    prepared?: PreparedScreenChange;
    files?: Record<string, string>;
  };
  try {
    const result = prepared
      ? completeProjectScreenChange(inventory, command, prepared, files ?? {})
      : prepareProjectScreenChange(inventory, command);
    return JSON.stringify({ result });
  } catch (error) {
    if (!(error instanceof ProjectScreenError)) throw error;
    return JSON.stringify({ error: { code: error.code, message: error.message } });
  }
}

export function checkImportJson(input: string): string {
  const checks = JSON.parse(input) as ({ kind: "screen"; files: ScreenSourceFiles;
    options: Parameters<typeof checkScreenImport>[1] } |
    { kind: "script" | "tags"; files: ScreenSourceFiles; options: { retainedFiles: string[] } })[];
  return JSON.stringify(checks.map(({ kind, files, options }) => {
    if (kind === "screen") return checkScreenImport(files, options);
    if (kind === "script") return checkScriptImport(files.source, options.retainedFiles);
    return checkTagTableImport(files.source);
  }));
}

export function editProjectContentJson(input: string): string {
  return JSON.stringify(editProjectContent(JSON.parse(input) as ProjectContentRequest));
}

type ProjectContentRequest = Parameters<typeof editGlobalScripts>[0] & {
  eventPath?: string;
  tagBaseline: Record<string, string>;
};

export function editProjectContent(request: ProjectContentRequest) {
  const isTagOperation = (operation: unknown) => isRecord(operation) &&
    (operation.op === "createTagTable" || operation.op === "upsertInternalTags" ||
      operation.op === "renameInternalTag" || operation.op === "deleteInternalTag");
  const scriptOperations = request.operations.filter((operation) => !isTagOperation(operation));
  const tagOperations = request.operations.filter(isTagOperation);
  const scripts = scriptOperations.length ? editGlobalScripts({ ...request, operations: scriptOperations })
    : { changes: {}, diagnostics: [] };
  const tags = tagOperations.length ? editInternalTags({
    files: request.files, baseline: request.tagBaseline, operations: tagOperations,
  }) : { changes: {}, diagnostics: [] };
  const diagnostics = [...scripts.diagnostics, ...tags.diagnostics];
  const changes: Record<string, string | null> = diagnostics.some(({ severity }) => severity === "error")
    ? {} : { ...scripts.changes, ...tags.changes };
  const path = request.eventPath;
  const module = path == null ? undefined
    : Object.hasOwn(changes, path) ? changes[path] : request.files[path];
  const eventImports: [string, string][] = [];
  if (module && !diagnostics.some(({ severity }) => severity === "error")) {
    try {
      for (const statement of parse(module, { ecmaVersion: "latest", sourceType: "module" }).body) {
        if (statement.type !== "ImportDeclaration" || typeof statement.source.value !== "string") continue;
        for (const specifier of statement.specifiers) {
          if (specifier.type === "ImportNamespaceSpecifier") {
            eventImports.push([specifier.local.name, statement.source.value]);
          }
        }
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return { changes, diagnostics, eventImports: Object.fromEntries(eventImports),
    ...(scripts.movedFrom && { movedFrom: scripts.movedFrom }) };
}

export function verifyScreenJson(input: string): string {
  return verifyScreenRequest(input);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isName(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isStringList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((part) => typeof part === "string");
}

function isPosition(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

export function readOperation(value: unknown): ScreenEditOperation | undefined {
  if (!isRecord(value)) return undefined;
  if (value.op === "setScreenProperties") {
    const { width, height, background } = value;
    if ((width !== undefined && !isPosition(width)) || (height !== undefined && !isPosition(height)) ||
        (background !== undefined && typeof background !== "string") ||
        (width === undefined && height === undefined && background === undefined)) return undefined;
    return {
      op: "setScreenProperties",
      ...(width === undefined ? {} : { width }),
      ...(height === undefined ? {} : { height }),
      ...(background === undefined ? {} : { background }),
    };
  }
  if (isObjectOperationName(value.op)) return parseObjectOperation(value);
  if (!isName(value.item) || (value.layer !== undefined && !isName(value.layer))) return undefined;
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
  files: ScreenSourceFiles,
  code: string,
  message: string,
  location: Pick<ScreenEditDiagnostic, "screen" | "item" | "property"> = {},
): ScreenEditResult {
  return { ...files, diagnostics: [{ severity: "error", code, message, ...location }] };
}
