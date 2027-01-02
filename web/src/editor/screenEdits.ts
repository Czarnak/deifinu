import { isAlias, isMap, isScalar, isSeq, visit, type Scalar, type YAMLMap } from "yaml";
import { parseColor } from "../render/normalize/values";
import type { InterfaceEventResolver } from "./faceplateEvents";
import type { FaceplateInterfaceBinding } from "./faceplateInterfaceEdits";
import { isResourceReference, validResourceReference } from "./importDiagnostics";
import type { ClipboardTagReference } from "./itemClipboard";
import type { SeriesPreviewRow } from "./itemSeries";
import { geometryChange, isGeometryField, isGeometryInteger, readGeometryNumber, usesCenter } from "./itemGeometryEdits";
import { applyObjectOperation, editableGroupChild, isObjectOperation, isObjectOperationName, type ObjectEditOperation } from "./objectEdits";
import { SourcePatches, sourceDocument, type EditValue } from "./sourcePatches";
import { reject, StructuralEditError, StructuralYaml } from "./structuralYaml";
import { workspaceProblems } from "./workspaceValidation";

interface ItemTarget {
  item: string;
  layer?: string;
}

type SetScreenProperties = { op: "setScreenProperties"; width?: number; height?: number; background?: string };
type ScalarOperation = SetScreenProperties | (ItemTarget & (
  | { op: "moveItem"; left?: number; top?: number }
  | { op: "setProperty"; property: string; value: EditValue }
  | { op: "setText"; property?: "Text"; language?: string; text: string }
  | { op: "bindTag"; property: string; tag: string }
));
export type ScreenEditOperation = ScalarOperation | ObjectEditOperation;

export interface ScreenSourceFiles {
  source: string;
  textLibrary?: string;
  fontLibrary?: string;
  eventModule?: string;
  triggerModule?: string;
}

export interface ScreenEditInput extends ScreenSourceFiles {
  interfaceEvents?: InterfaceEventResolver;
  sourceStem?: string;
  projectLanguages?: readonly string[];
  batch: { screen: string; operations: readonly ScreenEditOperation[] };
}

export interface ScreenEditDiagnostic {
  severity: "error" | "warning";
  code: string;
  screen?: string;
  item?: string;
  property?: string;
  message: string;
  value?: unknown;
  suggestion?: string;
}

export interface ScreenEditResult extends ScreenSourceFiles {
  diagnostics: ScreenEditDiagnostic[];
  pastedTags?: ClipboardTagReference[];
  localizedLanguages?: readonly string[];
  faceplateBindings?: FaceplateInterfaceBinding[];
  seriesPreview?: SeriesPreviewRow[];
  seriesTags?: ClipboardTagReference[];
}

type ScreenDocument = ReturnType<typeof sourceDocument>;
type EditError = Omit<ScreenEditDiagnostic, "severity" | "screen" | "item">;
type AddedScreenProperties = Partial<Record<"Width" | "Height" | "BackColor", EditValue>>;

const editableTypes = new Set([
  "HmiRectangle", "HmiCircle", "HmiEllipse", "HmiLine", "HmiPolyline", "HmiPolygon",
  "HmiCircularArc", "HmiEllipticalArc", "HmiCircleSegment", "HmiEllipseSegment", "HmiTextItem",
  "HmiTextBox", "HmiIOField", "HmiSymbolicIOField", "HmiButton", "HmiGraphicView", "HmiFaceplateContainer",
  "HmiGroup", "HmiScreenWindow",
]);

function parseSource(source: string): ScreenDocument | undefined {
  try {
    const document = sourceDocument(source);
    return document.errors.length ? undefined : document;
  } catch (error) {
    if (error instanceof RangeError) return undefined;
    throw error;
  }
}

function mapValue(value: unknown): YAMLMap | undefined {
  return isMap(value) ? value : undefined;
}

function scalarValue(map: YAMLMap | undefined, key: string): Scalar | undefined {
  const value = map?.get(key, true);
  return isScalar(value) ? value : undefined;
}

/** Apply a validated operation batch to the original VCI text. Both files roll back on error. */
export function editScreen({ batch, sourceStem, projectLanguages, interfaceEvents, ...originals }: ScreenEditInput): ScreenEditResult {
  const diagnostics: ScreenEditDiagnostic[] = [];
  const pastedTags: ClipboardTagReference[] = [];
  const localizedLanguages = new Set<string>();
  const faceplateBindings: FaceplateInterfaceBinding[] = [];
  const seriesPreview: SeriesPreviewRow[] = [];
  const seriesTags: ClipboardTagReference[] = [];
  let current: ScreenSourceFiles = originals;
  let scalarOperations: ScalarOperation[] = [];
  const accept = ({
    pastedTags: tags, localizedLanguages: languages, faceplateBindings: bindings,
    seriesPreview: copies, seriesTags: copiedTags, ...result
  }: ScreenEditResult): boolean => {
    diagnostics.push(...result.diagnostics);
    if (tags) pastedTags.push(...tags);
    for (const language of languages ?? []) localizedLanguages.add(language);
    if (bindings) faceplateBindings.push(...bindings);
    if (copies) seriesPreview.push(...copies);
    if (copiedTags) seriesTags.push(...copiedTags);
    current = result;
    return !result.diagnostics.some((issue) => issue.severity === "error");
  };
  for (const operation of batch.operations) {
    if (!isObjectOperation(operation)) {
      if (isObjectOperationName(operation.op)) {
        return { ...originals, diagnostics: [{
          severity: "error", code: "invalid_operation", screen: batch.screen,
          ...("item" in operation && { item: operation.item }),
          message: "The object operation has invalid parameters.",
        }] };
      }
      scalarOperations.push(operation);
      continue;
    }
    if (scalarOperations.length && !accept(editScalars(current, batch.screen, scalarOperations))) {
      return { ...originals, diagnostics };
    }
    scalarOperations = [];
    if (!accept(applyObjectOperation(current, batch.screen, operation, sourceStem, projectLanguages, interfaceEvents))) {
      return { ...originals, diagnostics };
    }
  }
  if (!accept(editScalars(current, batch.screen, scalarOperations))) return { ...originals, diagnostics };
  const problems = workspaceProblems(current.source, batch.screen, originals.source);
  if (problems.length) return { ...originals, diagnostics: [...diagnostics, ...problems] };
  return {
    ...current, diagnostics,
    ...(pastedTags.length ? { pastedTags } : {}),
    ...(localizedLanguages.size ? { localizedLanguages: [...localizedLanguages] } : {}),
    ...(faceplateBindings.length ? { faceplateBindings } : {}),
    ...(seriesPreview.length ? { seriesPreview } : {}),
    ...(seriesTags.length ? { seriesTags } : {}),
  };
}

function editScalars(files: ScreenSourceFiles, screenName: string, operations: readonly ScalarOperation[]): ScreenEditResult {
  const { source, textLibrary } = files;
  const originals = files;
  const fail = (error: EditError, item?: string): ScreenEditResult => ({
    ...originals,
    diagnostics: [{ severity: "error", screen: screenName, ...(item === undefined ? {} : { item }), ...error }],
  });
  const document = parseSource(source);
  if (!document) return fail({ code: "invalid_screen_file", message: "The screen file is not valid YAML." });
  const screen = mapValue(document.getIn(["Screens", screenName], true));
  if (!screen || screen.get("ObjectType") !== "HmiScreen") {
    return fail({ code: "screen_not_found", message: "No screen with this name exists in the source file." });
  }
  if (!operations.length) return { ...originals, diagnostics: [] };
  if (usesAliases(document)) {
    return fail({ code: "aliased_screen", message: "This screen uses YAML aliases and cannot be edited in place." });
  }

  const edits = new SourcePatches(source);
  const textDocument = textLibrary === undefined ? undefined : parseSource(textLibrary);
  const textEdits = textLibrary === undefined ? undefined : new SourcePatches(textLibrary);
  const addedScreenProperties: AddedScreenProperties = {};
  let items: ReturnType<typeof indexItems> | undefined;
  for (const operation of operations) {
    if (operation.op === "setScreenProperties") {
      const error = setScreenProperties(edits, screen, operation, addedScreenProperties);
      if (error) return fail(error);
      continue;
    }
    items ??= indexItems(screen);
    const matching = (items.get(operation.item) ?? []).filter(({ layer }) =>
      operation.layer === undefined || layer === operation.layer);
    if (matching.length !== 1) {
      const error = matching.length
        ? { code: "ambiguous_item", message: "Several objects have this name.", suggestion: "Supply the layer key to identify the object." }
        : { code: "item_not_found", message: "No object with this name exists in the requested screen or layer." };
      return fail(error, operation.item);
    }
    const { item, depth } = matching[0]!;
    const type = String(item.get("ObjectType"));
    const toggleBinding = operation.op === "bindTag" && type === "HmiToggleSwitch" && operation.property === "IsAlternateState";
    if (!editableTypes.has(type) && !toggleBinding) {
      return fail({ code: "locked_item", message: "This object type is read-only in the editor." }, operation.item);
    }

    let error: EditError | undefined;
    if (operation.op === "moveItem" || (operation.op === "setProperty" && isGeometryField(operation.property))) {
      const children = type === "HmiGroup" ? mapValue(item.get("Items", true)) : undefined;
      if (depth > 1 || children?.items.some(({ value }) => !isMap(value) || !editableGroupChild(String(value.get("ObjectType"))))) {
        return fail({ code: "locked_item", message: "A group contains an unsupported object or a nested group." }, operation.item);
      }
      try {
        if (operation.op === "moveItem") {
          if (operation.left !== undefined) error = moveAxis(edits, item, "Left", operation.left);
          if (!error && operation.top !== undefined) error = moveAxis(edits, item, "Top", operation.top);
        } else {
          error = setScalar(edits, item, operation.property, operation.value);
        }
      } catch (issue) {
        if (!(issue instanceof StructuralEditError)) throw issue;
        return fail({ code: issue.code, message: issue.message, ...(issue.property && { property: issue.property }) }, operation.item);
      }
      if (error) return fail(error, operation.item);
      continue;
    }
    switch (operation.op) {
      case "setProperty":
        error = setProperty(edits, item, operation.property, operation.value);
        break;
      case "setText":
        error = setText(document, item, operation, edits, textDocument, textEdits);
        break;
      case "bindTag":
        error = bindTag(edits, item, operation.property, operation.tag);
        break;
    }
    if (error) return fail(error, operation.item);
  }

  let updated = edits.finish();
  if (Object.keys(addedScreenProperties).length) {
    const updatedScreen = mapValue(parseSource(updated)?.getIn(["Screens", screenName], true));
    if (!updatedScreen) return fail({ code: "invalid_edited_source", message: "The edited screen could not be read." });
    try {
      updated = addScreenProperties(updated, updatedScreen, addedScreenProperties);
    } catch (error) {
      if (!(error instanceof StructuralEditError)) throw error;
      return fail({ code: error.code, message: error.message });
    }
  }
  const updatedTexts = textEdits?.finish();
  if ((updated !== source && !parseSource(updated)) || (
    updatedTexts !== undefined && updatedTexts !== textLibrary && !parseSource(updatedTexts)
  )) {
    return fail({ code: "invalid_edited_source", message: "The edited files would not be valid YAML." });
  }
  return { ...files, source: updated, ...(updatedTexts === undefined ? {} : { textLibrary: updatedTexts }), diagnostics: [] };
}

function setScreenProperties(
  edits: SourcePatches, screen: YAMLMap, { width, height, background }: SetScreenProperties, additions: AddedScreenProperties,
): EditError | undefined {
  if (width === undefined && height === undefined && background === undefined) {
    return { code: "invalid_screen_properties", message: "Supply a screen width, height or background." };
  }
  let backColor: EditValue | undefined;
  if (background !== undefined) {
    const color = typeof background === "string" ? parseColor(background) : undefined;
    if (color === undefined) {
      return { code: "invalid_screen_background", property: "BackColor", message: "Supply a valid WinCC color or a CSS hexadecimal color." };
    }
    const original = scalarValue(screen, "BackColor")?.value;
    const originalMatches = (typeof original === "string" || typeof original === "number") && parseColor(original) === color;
    backColor = originalMatches ? original : "0x" + ((color.slice(7) || "ff") + color.slice(1, 7)).toUpperCase();
  }
  const values = [["Width", width], ["Height", height], ["BackColor", backColor]] as const;
  for (const [property, value] of values) {
    if (value === undefined) continue;
    if (property !== "BackColor" && (!Number.isInteger(value) || value <= 0 || value > 2_147_483_647)) {
      return { code: "invalid_screen_size", property, message: "Supply a positive integer dimension in pixels." };
    }
    if (!screen.has(property)) additions[property] = value;
    else {
      const node = scalarValue(screen, property);
      if (!node || !edits.replace(node, value)) {
        return { code: "property_not_editable", property, message: "This screen property's YAML form cannot be edited in place." };
      }
    }
  }
}

function addScreenProperties(source: string, screen: YAMLMap, additions: AddedScreenProperties): string {
  const layout = new StructuralYaml(source);
  if (!screen.flow) return layout.patch([layout.append(screen, layout.generate(additions, layout.indent(screen)))]);

  // Insert before the first key so any comments and trailing comma retain their original position.
  const firstKey = screen.items[0]?.key;
  if (!isScalar(firstKey) || !firstKey.range) return reject("unsupported_yaml_layout", "The screen has no editable flow mapping.");
  const token = screen.srcToken?.type === "flow-collection" ? screen.srcToken.items.find(({ key }) => key) : undefined;
  const keyPrefix = token?.start.find(({ type }) => type === "explicit-key-ind" || type === "anchor" || type === "tag");
  const offset = keyPrefix?.offset ?? firstKey.range[0];
  const fields = Object.entries(additions).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join(", ");
  return layout.patch([{ start: offset, end: offset, text: fields + ", " }]);
}

function indexItems(screen: YAMLMap) {
  const index = new Map<string, { layer: string; item: YAMLMap; depth: number }[]>();
  const layers = mapValue(screen.get("Layers", true));
  if (!layers) return index;
  for (const pair of layers.items) {
    if (!isScalar(pair.key) || typeof pair.key.value !== "string") continue;
    const layer = pair.key.value;
    const layerItems = mapValue(mapValue(pair.value)?.get("Items", true));
    if (!layerItems) continue;
    const pending = [{ items: layerItems, depth: 0 }];
    while (pending.length) {
      const { items, depth } = pending.pop()!;
      for (const child of items.items) {
        if (!isScalar(child.key) || typeof child.key.value !== "string" || !isMap(child.value)) continue;
        const [name, item] = [child.key.value, child.value];
        const existing = index.get(name);
        if (existing) existing.push({ layer, item, depth });
        else index.set(name, [{ layer, item, depth }]);
        const children = item.get("ObjectType") === "HmiGroup" ? mapValue(item.get("Items", true)) : undefined;
        if (children) pending.push({ items: children, depth: depth + 1 });
      }
    }
  }
  return index;
}

function setScalar(edits: SourcePatches, item: YAMLMap, property: string, value: EditValue): EditError | undefined {
  const node = scalarValue(item, property);
  if (!node) return { code: "property_not_found", property, message: "This object has no editable scalar with this property key." };
  if (isGeometryField(property)) {
    const staged = (key: string) => readGeometryNumber(edits.value(scalarValue(item, key)));
    if (!geometryChange(item, property, edits.value(node), value, staged)) return;
  }
  return edits.replace(node, value) ? undefined
    : { code: "property_not_editable", property, message: "This property's YAML form cannot be edited in place." };
}

function moveAxis(edits: SourcePatches, item: YAMLMap, property: "Left" | "Top", position: number): EditError | undefined {
  if (!isGeometryInteger(position)) {
    return { code: "invalid_geometry", property, message: "Supply an integer position in the supported coordinate range." };
  }
  if (!usesCenter(item, String(item.get("ObjectType")))) {
    return setScalar(edits, item, property, position);
  }
  // The arc and ellipse use the bounding box of the full ellipse in the screen projector.
  const axis = property === "Left" ? "X" : "Y";
  const rawRadius = edits.value(scalarValue(item, `Radius${axis}`) ?? scalarValue(item, "Radius"));
  const radius = readGeometryNumber(rawRadius);
  if (!isGeometryInteger(radius) || radius <= 0) {
    return { code: "invalid_geometry", property, message: "The centered shape has no valid radius on this axis." };
  }
  return setScalar(edits, item, `Center${axis}`, position + radius);
}

function setProperty(edits: SourcePatches, item: YAMLMap, property: string, value: EditValue): EditError | undefined {
  if (property === "ObjectType" || property === "Name") {
    return { code: "read_only_property", property, message: "This property identifies the object and cannot be changed here." };
  }
  if (property === "Text") {
    return { code: "use_set_text", property, message: "Use setText to change the object's text." };
  }
  if (isResourceReference(property) && value !== "" && !validResourceReference(property, value)) {
    return { code: "invalid_resource_reference", property, message: "Use the corresponding reference spelling from a TIA export." };
  }
  return setScalar(edits, item, property, value);
}

function bindTag(edits: SourcePatches, item: YAMLMap, property: string, tag: string): EditError | undefined {
  const dynamics = mapValue(item.get("Dynamics", true));
  const matches = (dynamics?.items ?? []).flatMap(({ key, value }) => {
    const dynamic = mapValue(value);
    const target = dynamic?.get("Property");
    return dynamic && (target === property || (target === undefined && isScalar(key) && key.value === property))
      ? [dynamic] : [];
  });
  if (matches.length > 1) {
    return { code: "ambiguous_binding", property, message: "Several dynamics target this property." };
  }
  const binding = matches[0];
  if (!binding) {
    return { code: "binding_not_found", property, message: "This property has no existing tag binding to retarget." };
  }
  const indirect = binding.get("Indirect");
  if (binding.get("ObjectType") !== "HmiTagDynamic" ||
      (indirect !== undefined && indirect !== false && indirect !== "False" && indirect !== "false")) {
    return { code: "unsupported_binding", property, message: "This property does not have a supported direct tag binding." };
  }
  const error = setScalar(edits, binding, "Tag", tag);
  return error ? { ...error, property } : undefined;
}

function usesAliases(document: ScreenDocument): boolean {
  let aliases = false;
  visit(document, (_key, node) => {
    if (!isAlias(node)) return;
    aliases = true;
    return visit.BREAK;
  });
  return aliases;
}

function isSharedText(document: ScreenDocument, reference: string): boolean {
  let count = 0;
  visit(document, (_key, node) => {
    if (isScalar(node) && node.value === reference && ++count > 1) return visit.BREAK;
  });
  return count > 1;
}

function setText(
  document: ScreenDocument,
  item: YAMLMap,
  operation: Extract<ScreenEditOperation, { op: "setText" }>,
  edits: SourcePatches,
  textDocument: ScreenDocument | undefined,
  textEdits: SourcePatches | undefined,
): EditError | undefined {
  const property = "Text";
  const raw = scalarValue(item, property);
  if (!raw) return { code: "property_not_found", property, message: "This object has no editable Text property." };
  const reference = typeof raw.value === "string" ? /^TextLibrary\.(.+)$/u.exec(raw.value) : null;
  if (!reference) {
    if (operation.language !== undefined) {
      return { code: "inline_text_language", property, message: "An inline Text value has no language slots." };
    }
    if (operation.text.startsWith("TextLibrary.")) {
      return { code: "invalid_inline_text", property, message: "This value would be interpreted as a text library reference." };
    }
    return setScalar(edits, item, property, operation.text);
  }
  if (!textDocument || !textEdits || usesAliases(textDocument)) {
    return { code: "text_library_unavailable", property, message: "Supply the screen's valid, unaliased text library." };
  }
  const library = mapValue(textDocument.getIn(["TextLibraries", "TextLibrary"], true));
  const languages = library?.get("Languages", true);
  const entries = mapValue(library?.get("Entries", true));
  const translations = mapValue(entries?.get(reference[1]!, true))?.get("Text", true);
  if (!isSeq(languages) || !isSeq(translations) || languages.items.length !== translations.items.length) {
    return { code: "invalid_text_library_entry", property, message: "The text entry and its language slots do not match." };
  }
  const language = operation.language ?? library?.get("DefaultLanguage");
  const slots = languages.items.flatMap((slot, index) => isScalar(slot) && slot.value === language ? [index] : []);
  const target = slots.length === 1 ? translations.items[slots[0]!] : undefined;
  if (typeof language !== "string" || !isScalar(target)) {
    return { code: "text_language_not_found", property, message: "There is no unique text slot for the requested or default language." };
  }
  if (target.value !== operation.text && isSharedText(document, reference[0])) {
    return { code: "shared_text_reference", property, message: "This text entry is shared by several references on the screen." };
  }
  return textEdits.replace(target, operation.text) ? undefined
    : { code: "property_not_editable", property, message: "This translation's YAML form cannot be edited in place." };
}
