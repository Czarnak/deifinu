import { isMap, type YAMLMap } from "yaml";
import type { FaceplateResolution, ScreenGeometry, ScreenNode, ScreenView } from "../../generated/types";
import { companionDiagnostics, type ScreenCompanions } from "./companions";
import { hasDedicatedGeometry, identity, localGeometry, rotate, screenGeometry, translate, type Transform } from "./geometry";
import { mappingAt, numericAt, parseBoundedMapping, parseSimaticMapping, properties, scalar, scalarAt } from "./yaml";

export type { ScreenCompanions } from "./companions";

export interface VciScreenProjectionInput {
  /** VCI path relative to the source root, using forward slashes. */
  readonly sourcePath: string;
  readonly source: string;
  /** When supplied, companions absent from this object are treated as missing. */
  readonly companions?: ScreenCompanions;
  /** Resolves faceplate tokens against entries already known to the caller. */
  readonly resolveFaceplate?: (token: string) => FaceplateResolution | undefined;
}

const defaultTypes = { screen: "HmiScreen", layer: "HmiLayerPart", group: "Unknown", item: "Unknown" };

function maximumExtent(node: ScreenNode, coordinate: (geometry: ScreenGeometry) => number): number {
  const extent = node.geometry ? coordinate(node.geometry) : 1;
  let maximum = Number.isFinite(extent) ? Math.max(extent, 1) : 1;
  for (const child of node.children) maximum = Math.max(maximum, maximumExtent(child, coordinate));
  return maximum;
}

/** Projects SIMATIC SD 2.0 screen source to the same ScreenView consumed by the existing renderer. */
export function projectVciScreen(input: VciScreenProjectionInput): ScreenView {
  const screens = mappingAt(parseSimaticMapping(input.source), "Screens");
  const entry = screens?.items[0];
  const screenName = scalar(entry?.key);
  const screen = entry?.value;
  if (screens?.items.length !== 1 || !screenName || !isMap(screen)) {
    throw new Error(`Expected one named screen in ${input.sourcePath}.`);
  }
  return projectScreen(input, screenName, screen, false);
}

/** Preserve the named-screen contract of editScreen, independently of VCI bundle intake. */
export function projectEditedGeometry(source: string, screenName: string): ScreenView {
  const screen = mappingAt(parseBoundedMapping(source), "Screens")?.get(screenName, true);
  if (!isMap(screen)) throw new Error("Missing screen in edit batch.");
  return projectScreen({ sourcePath: "", source }, screenName, screen, true);
}

function projectScreen(input: VciScreenProjectionInput, screenName: string, screen: YAMLMap, checking: boolean): ScreenView {
  const diagnostics: string[] = [];
  const unknownTypes = new Set<string>();
  const frame = { width: numericAt(screen, "Width") ?? 0, height: numericAt(screen, "Height") ?? 0 };
  let nextId = 0;

  function node(
    name: string,
    data: YAMLMap,
    kind: ScreenNode["kind"],
    parentVisible: boolean,
    parentTransform: Transform,
  ): ScreenNode {
    const id = String(++nextId);
    const objectType = scalarAt(data, "ObjectType") ?? defaultTypes[kind];
    const visible = parentVisible && scalarAt(data, "Visible")?.toLowerCase() !== "false";
    let transform = parentTransform;
    let geometry: ScreenGeometry | null = null;
    if (kind === "group" || kind === "item") {
      // Check even the known minimum extent of an incomplete box. Never publish
      // a fabricated wireframe or use it for an automatic import repair.
      const local = localGeometry(data, objectType) ?? (checking ? {
        kind: "box" as const, points: null,
        x: numericAt(data, "Left") ?? numericAt(data, "CenterX") ?? 0,
        y: numericAt(data, "Top") ?? numericAt(data, "CenterY") ?? 0,
        width: Math.max(0, numericAt(data, "Width") ?? 0),
        height: Math.max(0, numericAt(data, "Height") ?? 0),
      } : null);
      if (local) {
        transform = rotate(parentTransform, data, local);
        geometry = screenGeometry(local, transform, frame);
      }
      if (!hasDedicatedGeometry(objectType) && !unknownTypes.has(objectType)) {
        unknownTypes.add(objectType);
        diagnostics.push(`Object type ${objectType} has no dedicated wireframe. Available bounds are used.`);
      }
      if (!geometry) diagnostics.push(`${name} (${objectType}) has no usable wireframe geometry.`);
    }

    const collection = kind === "screen" ? "Layers" : "Items";
    const childTransform = kind === "screen" || kind === "layer"
      ? transform
      : translate(transform, numericAt(data, "Left") ?? 0, numericAt(data, "Top") ?? 0);
    const children: ScreenNode[] = [];
    for (const { key, value } of mappingAt(data, collection)?.items ?? []) {
      const childName = scalar(key);
      if (!childName || !isMap(value)) {
        diagnostics.push(`${name} contains a malformed ${collection} entry.`);
        continue;
      }
      const childKind = kind === "screen" ? "layer" : scalarAt(value, "ObjectType") === "HmiGroup" ? "group" : "item";
      children.push(node(childName, value, childKind, visible, childTransform));
    }

    const faceplateType = objectType === "HmiFaceplateContainer" ? scalarAt(data, "ContainedType") ?? null : null;
    const faceplate = faceplateType === null ? undefined : input.resolveFaceplate?.(faceplateType)
      ?? { status: "missing" as const, path: null, contentHash: null };
    return {
      id, name, objectType, kind, visible, faceplateType, ...(faceplate && { faceplate }),
      properties: properties(data, collection), geometry, children,
    };
  }

  function dimension(data: YAMLMap, root: ScreenNode, property: "Width" | "Height", extent: (geometry: ScreenGeometry) => number): number {
    const number = numericAt(data, property);
    if (number !== undefined && number > 0) return number;
    diagnostics.push(`Screen ${property.toLowerCase()} is missing or invalid. The wireframe uses object bounds.`);
    return maximumExtent(root, extent);
  }

  const root = node(screenName, screen, "screen", true, identity);
  const width = dimension(screen, root, "Width", (geometry) => geometry.x + geometry.width);
  const height = dimension(screen, root, "Height", (geometry) => geometry.y + geometry.height);
  if (input.companions) diagnostics.push(...companionDiagnostics(screen, input.companions));
  return { name: screenName, sourcePath: input.sourcePath, width, height, root, diagnostics };
}
