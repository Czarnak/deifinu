import { isMap, isScalar, isSeq, type Scalar, type YAMLMap } from "yaml";
import { supportsItemGeometry } from "./catalogue";
import { writePointSequence, type SourcePointSequence } from "./pointSequence";
import { decimal } from "./projection/yaml";
import type { EditValue } from "./sourcePatches";
import { mapAt, reject, scalarAt, type Span, type StructuralYaml } from "./structuralYaml";

type GeometryTarget = { item: string; layer?: string };

export type ItemGeometryOperation = GeometryTarget & (
  | { op: "moveItemBy"; dx: number; dy: number }
  | { op: "resizeItem"; width: number; height: number; dx?: number; dy?: number }
  | { op: "setItemPoints"; points: readonly ItemPoint[] }
);

export type ItemPoint = { x: number; y: number };
type Axis = "x" | "y";
type PropertyUpdates = Record<string, number>;

const circleTypes = new Set(["HmiCircle", "HmiCircularArc", "HmiCircleSegment"]);
const ellipseTypes = new Set(["HmiEllipse", "HmiEllipticalArc", "HmiEllipseSegment"]);
const pointTypes = new Set(["HmiLine", "HmiPolyline", "HmiPolygon"]);
const centerFields = ["CenterX", "CenterY", "Radius", "RadiusX", "RadiusY"];
const geometryFields = new Set([...centerFields, "Left", "Top", "Width", "Height", "X1", "Y1", "X2", "Y2"]);
const intMax = 2_147_483_647;

export function isGeometryField(property: string): boolean {
  return geometryFields.has(property);
}

export function isGeometryInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= -intMax - 1 && value <= intMax;
}

export function isItemPoint(value: unknown): value is ItemPoint {
  return value !== null && typeof value === "object" && "x" in value && "y" in value &&
    isGeometryInteger(value.x) && isGeometryInteger(value.y);
}

function isExtent(value: unknown): value is number {
  return isGeometryInteger(value) && value >= 0;
}

export function readGeometryNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value
    : typeof value === "string" ? decimal(value) : undefined;
}

function coordinate(item: YAMLMap, property: string, defaultValue = 0): number {
  if (!item.has(property)) return defaultValue;
  return readGeometryNumber(item.get(property)) ??
    reject("invalid_geometry", `${property} is not a valid coordinate in the source.`, property);
}

export function usesCenter(item: YAMLMap, type: string): boolean {
  if (!circleTypes.has(type) && !ellipseTypes.has(type)) return false;
  return (type !== "HmiCircle" && type !== "HmiEllipse") || centerFields.some((property) => item.has(property));
}

function shift(item: YAMLMap, updates: PropertyUpdates, centered: boolean, dx: number, dy: number): void {
  const [x, y] = centered ? ["CenterX", "CenterY"] as const : ["Left", "Top"] as const;
  if (dx !== 0) updates[x] = coordinate(item, x) + dx;
  if (dy !== 0) updates[y] = coordinate(item, y) + dy;
}

function resizeCentered(
  item: YAMLMap, updates: PropertyUpdates, circle: boolean, width: number, height: number, dx: number, dy: number,
): void {
  if (width % 2 !== 0 || height % 2 !== 0) {
    reject("invalid_geometry", "Use even dimensions for a shape with integer radii.");
  }
  if (circle && width !== height) {
    reject("invalid_geometry", "Use equal width and height for this circular shape.");
  }
  const radius = coordinate(item, "Radius", NaN);
  const oldX = circle ? radius : coordinate(item, "RadiusX", radius);
  const oldY = circle ? radius : coordinate(item, "RadiusY", radius);
  if (oldX <= 0 || oldY <= 0 || !Number.isFinite(oldX) || !Number.isFinite(oldY)) {
    reject("invalid_geometry", "The shape has no valid source radii.");
  }
  const radiusX = width / 2;
  const radiusY = height / 2;
  // Preserve the unrotated bounding origin except for the source-parent shift.
  updates.CenterX = coordinate(item, "CenterX") + dx + radiusX - oldX;
  updates.CenterY = coordinate(item, "CenterY") + dy + radiusY - oldY;
  if (circle) updates.Radius = radiusX;
  else {
    updates.RadiusX = radiusX;
    updates.RadiusY = radiusY;
  }
}

function parsePoint(value: unknown): ItemPoint | null {
  if (typeof value !== "string") return null;
  const parts = value.split(",");
  const x = decimal(parts[0]);
  const y = decimal(parts[1]);
  return parts.length === 2 && isGeometryInteger(x) && isGeometryInteger(y) ? { x, y } : null;
}

/** Source-local vertices from a projected VCI object's properties. */
export function readItemPoints(type: string, raw: Readonly<Record<string, unknown>>): ItemPoint[] | null {
  if (!pointTypes.has(type)) return null;
  if (type === "HmiLine") {
    const coordinate = (property: string): number | undefined =>
      Object.hasOwn(raw, property) ? readGeometryNumber(raw[property]) : 0;
    const points = [
      { x: coordinate("X1"), y: coordinate("Y1") },
      { x: coordinate("X2"), y: coordinate("Y2") },
    ];
    return points.every(isItemPoint) ? points : null;
  }
  if (!Array.isArray(raw.Points) || raw.Points.length < (type === "HmiPolygon" ? 3 : 2)) return null;
  const points: ItemPoint[] = [];
  for (const rawPoint of raw.Points as unknown[]) {
    const point = parsePoint(rawPoint);
    if (!point) return null;
    points.push(point);
  }
  return points;
}

function pointsFor(item: YAMLMap, minimum: number): SourcePointSequence {
  const sequence = item.get("Points", true);
  if (!isSeq(sequence) || sequence.items.length < minimum) {
    return reject("invalid_geometry", "This shape has too few editable points.", "Points");
  }
  const points: ItemPoint[] = [];
  const nodes: Scalar[] = [];
  for (const node of sequence.items) {
    if (!isScalar(node)) {
      return reject("invalid_geometry", "The source contains a malformed point.", "Points");
    }
    const point = parsePoint(node.value);
    if (!point) {
      return reject("invalid_geometry", "A point does not contain two integer coordinates.", "Points");
    }
    points.push(point);
    nodes.push(node);
  }
  return { sequence, points, nodes };
}

function resizeAxis(points: readonly ItemPoint[], axis: Axis, target: number, line: boolean): number[] {
  let low = Infinity;
  let high = -Infinity;
  for (const point of points) {
    low = Math.min(low, point[axis]);
    high = Math.max(high, point[axis]);
  }
  if (low === high) {
    if (target !== 0 && !line) reject("invalid_geometry", "A flat point array cannot be expanded on that axis.", "Points");
    return points.map((_, index) => low + index * target);
  }
  return points.map((point) => low + Math.round((point[axis] - low) * target / (high - low)));
}

function resizePoints(
  item: YAMLMap, updates: PropertyUpdates, type: string, width: number, height: number,
): [Scalar, EditValue][] {
  const line = type === "HmiLine";
  const { points, nodes } = line
    ? { points: [
      { x: coordinate(item, "X1"), y: coordinate(item, "Y1") },
      { x: coordinate(item, "X2"), y: coordinate(item, "Y2") },
    ], nodes: [] }
    : pointsFor(item, type === "HmiPolygon" ? 3 : 2);
  const x = resizeAxis(points, "x", width, line);
  const y = resizeAxis(points, "y", height, line);
  if (x.some((coordinate) => !isGeometryInteger(coordinate)) || y.some((coordinate) => !isGeometryInteger(coordinate))) {
    return reject("invalid_geometry", "Resized points exceed the supported coordinate range.", line ? undefined : "Points");
  }
  // The coordinate array defines the outline. Keep any exported box dimensions in sync.
  if (item.has("Width")) updates.Width = width;
  if (item.has("Height")) updates.Height = height;
  if (line) {
    if (points[0]!.x !== x[0]) updates.X1 = x[0]!;
    if (points[0]!.y !== y[0]) updates.Y1 = y[0]!;
    if (points[1]!.x !== x[1]) updates.X2 = x[1]!;
    if (points[1]!.y !== y[1]) updates.Y2 = y[1]!;
    return [];
  }
  const changed: [Scalar, EditValue][] = [];
  for (const [index, point] of points.entries()) {
    if (point.x !== x[index] || point.y !== y[index]) changed.push([nodes[index]!, `${x[index]!},${y[index]!}`]);
  }
  if (changed.length) requireStatic(item, "Points");
  return changed;
}

function requireStatic(item: YAMLMap, property: string): void {
  const dynamics = mapAt(item, "Dynamics");
  if (dynamics?.has(property) ||
      dynamics?.items.some(({ value }) => isMap(value) && value.get("Property") === property)) {
    reject("dynamic_geometry", `${property} has a dynamic binding. Edit the binding to change its runtime geometry.`, property);
  }
}

/** Check the final stored value, including any earlier scalar patches in the batch. */
export function geometryChange(
  item: YAMLMap, property: string, previous: unknown, value: unknown,
  staged?: (name: string) => number | undefined,
): boolean {
  if (!isGeometryInteger(value)) {
    return reject("invalid_geometry", `${property} exceeds the supported integer coordinate range.`, property);
  }
  if (readGeometryNumber(previous) === value) return false;
  const type = String(item.get("ObjectType"));
  const dimension = property === "Width" || property === "Height";
  if (dimension && type === "HmiGroup") {
    return reject("unsupported_geometry", "Resize the items in the group individually.", property);
  }
  if ((property.startsWith("Radius") && value <= 0) || (dimension && value < (pointTypes.has(type) ? 0 : 1))) {
    return reject("invalid_geometry", `Invalid dimension for ${property}.`, property);
  }
  // Structural edits validate both final axes together. A scalar edit sees earlier staged fields.
  if (staged && dimension && value === 0 && staged(property === "Width" ? "Height" : "Width") === 0) {
    return reject("invalid_geometry", "Both dimensions cannot be zero.", property);
  }
  if (staged && type === "HmiLine" && /^[XY][12]$/u.test(property)) {
    const opposite = property[0]! + (property[1] === "1" ? "2" : "1");
    if (!isExtent(Math.abs(value - (staged(opposite) ?? 0)))) {
      return reject("invalid_geometry", "Line span exceeds the supported coordinate range.", property);
    }
  }
  requireStatic(item, property);
  return true;
}

function applyCoordinates(
  yaml: StructuralYaml, item: YAMLMap, values: PropertyUpdates, points: [Scalar, EditValue][],
  sequencePatch?: Span & { text: string },
): string {
  const scalars = [...points];
  const missing: PropertyUpdates = {};
  for (const [property, value] of Object.entries(values)) {
    const node = scalarAt(item, property);
    if (!geometryChange(item, property, node?.value, value)) continue;
    if (node) scalars.push([node, value]);
    else if (!item.has(property)) missing[property] = value;
    else return reject("invalid_geometry", `${property} is not a scalar property.`, property);
  }
  const patches = scalars.map(([node, value]) => {
    if (!node.range) return reject("unsupported_yaml_layout", "A coordinate has no editable source range.");
    const [start, end] = node.range;
    const span = { start, end };
    return { ...span, text: yaml.replaceScalars(span, [[node, value]]) };
  });
  if (sequencePatch) patches.push(sequencePatch);
  if (Object.keys(missing).length) {
    if (!item.flow) patches.push(yaml.append(item, yaml.generate(missing, yaml.indent(item))));
    else {
      const firstKey = item.items[0]?.key;
      if (!isScalar(firstKey) || !firstKey.range) {
        return reject("unsupported_yaml_layout", "The item has no editable flow mapping.");
      }
      const header = item.srcToken?.type === "flow-collection" ? item.srcToken.items.find(({ key }) => key) : undefined;
      const prefix = header?.start.find(({ type }) => type === "explicit-key-ind" || type === "anchor" || type === "tag");
      const start = prefix?.offset ?? firstKey.range[0];
      const fields = Object.entries(missing).map(([property, value]) => `${property}: ${value}`).join(", ");
      patches.push({ start, end: start, text: fields + ", " });
    }
  }
  return yaml.patch(patches);
}

function replaceItemPoints(yaml: StructuralYaml, item: YAMLMap, type: string, points: readonly ItemPoint[]): string {
  if (!pointTypes.has(type)) {
    return reject("unsupported_item_geometry", `${type} does not have editable vertices.`);
  }
  const line = type === "HmiLine";
  const minimum = type === "HmiPolygon" ? 3 : 2;
  if (line ? points.length !== minimum : points.length < minimum) {
    return reject("invalid_geometry", line ? "Supply exactly two line endpoints." : `Supply at least ${minimum} points.`, "Points");
  }
  let lowX = Infinity;
  let highX = -Infinity;
  let lowY = Infinity;
  let highY = -Infinity;
  for (const point of points) {
    if (!isItemPoint(point)) {
      return reject("invalid_geometry", "Supply integer point coordinates within the supported range.", "Points");
    }
    lowX = Math.min(lowX, point.x);
    highX = Math.max(highX, point.x);
    lowY = Math.min(lowY, point.y);
    highY = Math.max(highY, point.y);
  }
  const width = highX - lowX;
  const height = highY - lowY;
  if (!isExtent(width) || !isExtent(height) || width + height === 0) {
    return reject("invalid_geometry", "Point bounds exceed the supported coordinate range or collapse to one position.", "Points");
  }
  const values: PropertyUpdates = {};
  if (item.has("Width")) values.Width = width;
  if (item.has("Height")) values.Height = height;
  if (line) {
    const [first, second] = points as readonly [ItemPoint, ItemPoint];
    for (const [property, value] of [["X1", first.x], ["Y1", first.y], ["X2", second.x], ["Y2", second.y]] as const) {
      if (coordinate(item, property) !== value) values[property] = value;
    }
    return applyCoordinates(yaml, item, values, []);
  }

  const previous = pointsFor(item, minimum);
  if (points.length !== previous.points.length) {
    requireStatic(item, "Points");
    return applyCoordinates(yaml, item, values, [], writePointSequence(yaml, previous, points));
  }
  const updates: [Scalar, EditValue][] = [];
  for (const [index, { x, y }] of points.entries()) {
    const prior = previous.points[index]!;
    if (x !== prior.x || y !== prior.y) updates.push([previous.nodes[index]!, `${x},${y}`]);
  }
  if (updates.length) requireStatic(item, "Points");
  return applyCoordinates(yaml, item, values, updates);
}

/** Update geometry in the item's source-parent coordinate system. */
export function editItemGeometry(yaml: StructuralYaml, item: YAMLMap, type: string, operation: ItemGeometryOperation): string {
  if (!supportsItemGeometry(type)) {
    return reject("unsupported_item_geometry", `Geometry editing is unavailable for ${type}.`);
  }
  if (operation.op === "setItemPoints") {
    return replaceItemPoints(yaml, item, type, operation.points);
  }
  const dx = operation.dx ?? 0;
  const dy = operation.dy ?? 0;
  if (!isGeometryInteger(dx) || !isGeometryInteger(dy)) {
    return reject("invalid_geometry", "Supply integer position changes within the supported coordinate range.");
  }
  const values: PropertyUpdates = {};
  const centered = usesCenter(item, type);
  if (operation.op === "moveItemBy") {
    shift(item, values, centered, dx, dy);
    return applyCoordinates(yaml, item, values, []);
  }

  const { width, height } = operation;
  const pointShape = pointTypes.has(type);
  if (!isExtent(width) || !isExtent(height) || (pointShape ? width + height === 0 : width === 0 || height === 0)) {
    return reject("invalid_geometry", "Supply allowable integer dimensions for this object.");
  }
  if (type === "HmiGroup") {
    return reject("unsupported_geometry", "Resize the items in the group individually.");
  }
  if (centered) {
    resizeCentered(item, values, circleTypes.has(type), width, height, dx, dy);
    return applyCoordinates(yaml, item, values, []);
  }

  shift(item, values, false, dx, dy);
  if (pointShape) return applyCoordinates(yaml, item, values, resizePoints(item, values, type, width, height));
  values.Width = width;
  values.Height = height;
  return applyCoordinates(yaml, item, values, []);
}
