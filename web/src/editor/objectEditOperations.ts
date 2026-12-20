import { isItemBinding, type SetItemBindingOperation } from "./itemBindings";
import { isFaceplateInterfaceOperation, type SetFaceplateInterfaceOperation } from "./faceplateInterfaceEdits";
import { isGeometryInteger, isItemPoint, type ItemGeometryOperation } from "./itemGeometryEdits";
import type { SetPropertyScriptOperation } from "./itemPropertyScripts";
import type { ItemClipboard } from "./itemClipboard";
import { isDuplicateSeriesOperation, type DuplicateSeriesOperation } from "./itemSeries";
import { isLocalizedItemOperation, type LocalizedItemOperation } from "./localizedItemEdits";
import type { EditValue } from "./sourcePatches";
import type { SetTypedPropertyOperation } from "./typedProperties";

interface ItemTarget {
  item: string;
  layer?: string;
}

export interface EventScriptImport {
  module: string;
  alias: string;
}

export type EventAction =
  | { kind: "script"; script: string; imports?: readonly EventScriptImport[] }
  | { kind: "changeScreen"; screen: string }
  | { kind: "setTag"; tag: string; value: EditValue }
  | { kind: "existing"; functionName: string };

export type ObjectEditOperation =
  | ItemGeometryOperation
  | DuplicateSeriesOperation
  | SetFaceplateInterfaceOperation
  | SetItemBindingOperation
  | SetPropertyScriptOperation
  | LocalizedItemOperation
  | SetTypedPropertyOperation
  | { op: "addItem"; type: string; name: string; layer?: string;
      set?: Record<string, EditValue | readonly string[]>; text?: Record<string, string> }
  | { op: "createLayer"; index: number }
  | { op: "setLayerVisibility"; layer: string; visible: boolean }
  | { op: "groupItems"; name: string; layer?: string; items: readonly string[] }
  | { op: "pasteItems"; layer: string; clipboard: ItemClipboard }
  | (ItemTarget & (
    | { op: "copyItem" | "renameItem"; name: string }
    | { op: "deleteItem" | "ungroupItem" }
    | { op: "orderItem"; index: number }
    | { op: "moveItemToLayer"; toLayer: string }
    | { op: "setEvent"; event: string; action: EventAction | null }
  ));

const operationNames = new Set([
  "duplicateSeries",
  "setFaceplateInterface",
  "setItemTexts", "setItemFonts",
  "setItemPoints", "setTypedProperty", "setItemBinding", "setPropertyScript",
  "addItem", "createLayer", "setLayerVisibility", "groupItems", "pasteItems", "copyItem", "renameItem",
  "deleteItem", "ungroupItem", "orderItem", "moveItemToLayer", "setEvent", "moveItemBy", "resizeItem",
]);

export function isObjectOperationName(op: unknown): boolean {
  return typeof op === "string" && operationNames.has(op);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isName(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isIndex(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isSetValue(value: unknown): value is EditValue | readonly string[] {
  return typeof value === "string" || typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value)) ||
    (Array.isArray(value) && value.every((part) => typeof part === "string"));
}

function isEventScriptImport(value: unknown): value is EventScriptImport {
  return isRecord(value) && isName(value.module) && !/[\p{Cc}]/u.test(value.module) && typeof value.alias === "string" &&
    /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u.test(value.alias);
}

function isEventAction(value: unknown): value is EventAction {
  if (!isRecord(value)) return false;
  switch (value.kind) {
    case "changeScreen": return isName(value.screen);
    case "setTag": return isName(value.tag) && (typeof value.value === "string" || typeof value.value === "boolean"
      || (typeof value.value === "number" && Number.isFinite(value.value)));
    case "script": return typeof value.script === "string" && (value.imports === undefined ||
      (Array.isArray(value.imports) && value.imports.every(isEventScriptImport) &&
        new Set(value.imports.map(({ alias }) => alias)).size === value.imports.length));
    case "existing": return isName(value.functionName);
    default: return false;
  }
}

export function isObjectOperation(operation: unknown): operation is ObjectEditOperation {
  if (!isRecord(operation) || (operation.layer !== undefined && !isName(operation.layer))) return false;
  const { op, name, layer, item, index, set, text, items } = operation;
  switch (op) {
    case "duplicateSeries": return isDuplicateSeriesOperation(operation);
    case "setFaceplateInterface": return isFaceplateInterfaceOperation(operation);
    case "addItem":
      return isName(name) && isName(operation.type) &&
        (set === undefined || (isRecord(set) && Object.values(set).every(isSetValue))) &&
        (text === undefined || (isRecord(text) && Object.values(text).every((part) => typeof part === "string")));
    case "createLayer": return isIndex(index);
    case "setLayerVisibility": return isName(layer) && typeof operation.visible === "boolean";
    case "groupItems": return isName(name) && Array.isArray(items) && items.length >= 2 &&
      items.every(isName) && new Set(items).size === items.length;
    case "pasteItems": {
      const clipboard = operation.clipboard;
      if (!isName(layer) || !isRecord(clipboard) || !isName(clipboard.screen) || typeof clipboard.source !== "string"
        || (clipboard.textLibrary !== undefined && typeof clipboard.textLibrary !== "string")
        || (clipboard.fontLibrary !== undefined && typeof clipboard.fontLibrary !== "string")) return false;
      return Array.isArray(clipboard.items) && clipboard.items.length > 0
        && clipboard.items.every((part) => isRecord(part) && isName(part.item) && isName(part.layer));
    }
    case "setItemTexts":
    case "setItemFonts": return isLocalizedItemOperation(operation);
    case "moveItemBy": return isName(item) && isGeometryInteger(operation.dx) && isGeometryInteger(operation.dy);
    case "resizeItem": return isName(item) && isGeometryInteger(operation.width) && isGeometryInteger(operation.height) &&
      operation.width >= 0 && operation.height >= 0 &&
      (operation.dx === undefined || isGeometryInteger(operation.dx)) &&
      (operation.dy === undefined || isGeometryInteger(operation.dy));
    case "setItemPoints": return isName(item) && Array.isArray(operation.points) && operation.points.every(isItemPoint);
    case "setTypedProperty":
      return isName(item) && Array.isArray(operation.path) && operation.path.length > 0 && operation.path.every(isName) &&
        isSetValue(operation.value) && !Array.isArray(operation.value);
    case "setItemBinding": return isName(item) && isName(operation.property) && isItemBinding(operation.binding);
    case "setPropertyScript": return isName(item) && isName(operation.property) && typeof operation.script === "string";
    case "copyItem":
    case "renameItem": return isName(item) && isName(name);
    case "deleteItem":
    case "ungroupItem": return isName(item);
    case "orderItem": return isName(item) && isIndex(index);
    case "moveItemToLayer": return isName(item) && isName(operation.toLayer);
    case "setEvent": return isName(item) && isName(operation.event) &&
      (operation.action === null || isEventAction(operation.action));
    default: return false;
  }
}

export function parseObjectOperation(raw: Record<string, unknown>): ObjectEditOperation | undefined {
  return isObjectOperation(raw) ? raw : undefined;
}
