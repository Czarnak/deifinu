import type { OpenedBundle } from "../bundle";
import { supportsItemGeometry } from "../editor/catalogue";
import { isGeometryInteger, readItemPoints, type ItemGeometryOperation } from "../editor/itemGeometryEdits";
import { containsBox, rotatePoint as rotate, type Box } from "../editor/workspaceGeometry";
import { createLiveResolver } from "../render/bindings";
import { TagStore } from "../render/bindings/tagStore";
import { normalizeBundle, type RenderBox, type RenderItem, type RenderPoint } from "../render/normalize";
import { numberValue, parsePivotPlacement } from "../render/normalize/values";
import { buildViewScene, prepareBundleTagAliases, viewLayerId, type ViewNode, type ViewScene } from "../render/view/scene";
import {
  authoredBounds, canvasArea, constrainedTranslation, hasMoveGeometry, limitHandle, registerCanvasWorkspace, resizeFits,
} from "./canvasConstraints";

export interface EditorItemTarget {
  item: string;
  layer: string;
}

export type CanvasEditOperation = ItemGeometryOperation & EditorItemTarget;

interface Frame extends RenderPoint {
  angle: number;
}

export interface CanvasOutline extends Frame {
  width: number;
  height: number;
}

interface CanvasTransform {
  operation: CanvasEditOperation;
  outline: CanvasOutline;
  visible: boolean;
}

export type CanvasAlignment = "left" | "center-x" | "right" | "top" | "center-y" | "bottom";

type PointTransform = {
  operations: CanvasEditOperation[];
  outline: CanvasOutline;
  positions: RenderPoint[];
};

const centeredCircles = new Set(["circle", "circular-arc", "circular-segment"]);
const centeredEllipses = new Set(["ellipse", "elliptical-arc", "elliptical-segment"]);
const pointKinds = new Set(["line", "polygon", "polyline"]);
const centerFields = ["CenterX", "CenterY", "Radius", "RadiusX", "RadiusY"];
const coordinateMaximum = 2_147_483_647;

export function projectCanvasScene(bundle: OpenedBundle, sourcePath: string): ViewScene | undefined {
  const model = normalizeBundle(bundle);
  const screen = model.screens.find((candidate) => candidate.sourcePath === sourcePath);
  if (!screen) return undefined;
  const language = screen.languages[0] ?? "";
  const resolver = createLiveResolver(new TagStore(bundle.tagTables, language), bundle.lists);
  prepareBundleTagAliases(model, resolver);
  const visibility = new Map<string, boolean>();
  for (const layer of screen.layers ?? []) {
    if (!layer.visible) visibility.set(viewLayerId(screen.id, layer.id), false);
  }
  const scene = buildViewScene(screen, model, bundle.entries, undefined, { mode: "editor", visibility }, {
    resolver, scriptsRunning: false,
  });
  const source = bundle.screens.find((candidate) => candidate.sourcePath === sourcePath);
  if (source) registerCanvasWorkspace(scene, source);
  return scene;
}

export function canvasBounds(scene: ViewScene, node: ViewNode): Box | null {
  return canvasItemTarget(scene, node) ? authoredBounds(scene, node) : null;
}

export function canvasItemTarget(scene: ViewScene, node: ViewNode): EditorItemTarget | null {
  if (node.item.sourcePath !== scene.screen.sourcePath) return null;
  const layer = scene.layers.find((candidate) => candidate.id === node.layerId);
  return layer?.ownerId === null ? { item: node.item.name, layer: layer.name } : null;
}

export function canvasNode(scene: ViewScene, target: EditorItemTarget | null): ViewNode | undefined {
  if (!target) return undefined;
  return [...scene.byId.values()].find((node) => {
    const candidate = canvasItemTarget(scene, node);
    return candidate?.item === target.item && candidate.layer === target.layer;
  });
}

export function canvasSelection(scene: ViewScene, selection: readonly EditorItemTarget[]): ViewNode[] {
  return selection.flatMap((target) => {
    const node = canvasNode(scene, target);
    return node ? [node] : [];
  });
}

export function canMoveCanvasItem(item: RenderItem): boolean {
  return supportsItemGeometry(item.objectType);
}

export function canResizeCanvasItem(item: RenderItem): boolean {
  return item.kind !== "group" && canMoveCanvasItem(item);
}

export function canvasPoint(frame: Frame, point: RenderPoint): RenderPoint {
  const rotated = rotate(point, frame.angle);
  return { x: frame.x + rotated.x, y: frame.y + rotated.y };
}

function pivotPlacement(item: RenderItem) {
  const placement = item.effective.RotationCenterPlacement;
  // Normalized property values already use the renderer's internal enum.
  return placement === "container" || placement === "normalized" || placement === "center"
    ? placement : parsePivotPlacement(placement ?? item.raw.RotationCenterPlacement);
}

function boxFrame(parent: Frame, item: RenderItem, box = item.box): Frame {
  const angle = item.transform?.angle ?? 0;
  let pivot = { x: item.transform?.pivotX ?? 0, y: item.transform?.pivotY ?? 0 };
  if (angle) {
    const placement = pivotPlacement(item);
    if (placement === "container") {
      pivot = { x: pivot.x + item.box.x - box.x, y: pivot.y + item.box.y - box.y };
    } else {
      const offsetX = placement === "normalized"
        ? (numberValue(item.effective.RotationCenterX ?? item.raw.RotationCenterX) ?? 0) : 0;
      const offsetY = placement === "normalized"
        ? (numberValue(item.effective.RotationCenterY ?? item.raw.RotationCenterY) ?? 0) : 0;
      pivot = {
        x: pivot.x + (box.width - item.box.width) * (1 + offsetX) / 2,
        y: pivot.y + (box.height - item.box.height) * (1 + offsetY) / 2,
      };
    }
  }
  const rotated = rotate(pivot, angle);
  const location = canvasPoint(parent, { x: box.x + pivot.x - rotated.x, y: box.y + pivot.y - rotated.y });
  return { ...location, angle: parent.angle + angle };
}

function parentFrame(scene: ViewScene, node: ViewNode): Frame {
  const ancestors: ViewNode[] = [];
  let parent = node.parentId ? scene.byId.get(node.parentId) : undefined;
  while (parent) {
    ancestors.push(parent);
    parent = parent.parentId ? scene.byId.get(parent.parentId) : undefined;
  }
  return ancestors.reduceRight((frame, ancestor) => boxFrame(frame, ancestor.item), { x: 0, y: 0, angle: 0 });
}

function outline(parent: Frame, item: RenderItem, box: RenderBox): CanvasOutline {
  return { ...boxFrame(parent, item, box), width: box.width, height: box.height };
}

export function canvasOutline(scene: ViewScene, node: ViewNode): CanvasOutline {
  return outline(parentFrame(scene, node), node.item, node.item.box);
}

export function snapCanvasPoint(point: RenderPoint, grid: number): RenderPoint {
  const step = Number.isSafeInteger(grid) && grid > 0 ? grid : 1;
  return { x: Math.round(point.x / step) * step, y: Math.round(point.y / step) * step };
}

function snappedDelta(origin: RenderPoint, delta: RenderPoint, grid: number): RenderPoint {
  const target = snapCanvasPoint({ x: origin.x + delta.x, y: origin.y + delta.y }, grid);
  return {
    x: Math.abs(delta.x) < 1e-8 ? 0 : target.x - origin.x,
    y: Math.abs(delta.y) < 1e-8 ? 0 : target.y - origin.y,
  };
}

export function canvasMoveOperation(
  scene: ViewScene, node: ViewNode, delta: RenderPoint, snapGrid: number | null,
): CanvasTransform | null {
  return canvasSelectionMove(scene, [node], delta, snapGrid)[0] ?? null;
}

function moveBy(scene: ViewScene, node: ViewNode, movement: RenderPoint): CanvasTransform | null {
  const target = canvasItemTarget(scene, node);
  if (!target || !canMoveCanvasItem(node.item)) return null;
  const { item } = node;
  const parent = parentFrame(scene, node);
  const box = item.box;
  const fixedPivot = pivotPlacement(item) === "container";
  const axis = parent.angle + (fixedPivot ? item.transform?.angle ?? 0 : 0);
  const local = rotate(movement, -axis);
  const dx = Math.round(local.x) || 0;
  const dy = Math.round(local.y) || 0;
  if (!dx && !dy) return null;
  return {
    operation: { op: "moveItemBy", ...target, dx, dy },
    outline: outline(parent, item, { ...box, x: box.x + dx, y: box.y + dy }),
    visible: node.visible,
  };
}

function hasAncestor(scene: ViewScene, node: ViewNode, ancestors: ReadonlySet<string>): boolean {
  let parentId = node.parentId;
  while (parentId) {
    if (ancestors.has(parentId)) return true;
    parentId = scene.byId.get(parentId)?.parentId ?? null;
  }
  return false;
}

function independentNodes(scene: ViewScene, nodes: readonly ViewNode[]): ViewNode[] {
  const selectedIds = new Set(nodes.map(({ id }) => id));
  // Moving a group also moves its contents. Apply the displacement only once.
  return nodes.filter((node) => !hasAncestor(scene, node, selectedIds));
}

export function canDragSelection(scene: ViewScene, nodes: readonly ViewNode[]): boolean {
  const roots = independentNodes(scene, nodes);
  return roots.length > 0 && roots.every((node) =>
    canMoveCanvasItem(node.item) && canvasItemTarget(scene, node) && hasMoveGeometry(scene, node));
}

export function canvasSelectionMove(
  scene: ViewScene, nodes: readonly ViewNode[], delta: RenderPoint, snapGrid: number | null,
): CanvasTransform[] {
  const reference = nodes[0];
  if (!reference) return [];
  const desired = snapGrid ? snappedDelta(canvasOutline(scene, reference), delta, snapGrid) : delta;
  const roots = independentNodes(scene, nodes);
  const movement = constrainedTranslation(scene, roots, desired);
  if (!movement) return [];
  const moves: CanvasTransform[] = [];
  for (const node of roots) {
    const move = moveBy(scene, node, movement);
    if (!move) return [];
    moves.push(move);
  }
  return moves;
}

function alignmentGuides({ x, y, width, height, angle }: CanvasOutline): Record<CanvasAlignment, number> {
  const frame = { x, y, angle };
  const corners = [
    canvasPoint(frame, { x: 0, y: 0 }), canvasPoint(frame, { x: width, y: 0 }),
    canvasPoint(frame, { x: 0, y: height }), canvasPoint(frame, { x: width, y: height }),
  ];
  const left = Math.min(...corners.map((point) => point.x));
  const right = Math.max(...corners.map((point) => point.x));
  const top = Math.min(...corners.map((point) => point.y));
  const bottom = Math.max(...corners.map((point) => point.y));
  return { left, "center-x": (left + right) / 2, right, top, "center-y": (top + bottom) / 2, bottom };
}

export function canvasAlignmentOperations(
  scene: ViewScene, selection: readonly EditorItemTarget[], alignment: CanvasAlignment,
): CanvasEditOperation[] {
  const nodes = canvasSelection(scene, selection);
  const reference = nodes[0];
  if (!reference) return [];
  const guide = alignmentGuides(canvasOutline(scene, reference))[alignment];
  const vertical = alignment === "top" || alignment === "center-y" || alignment === "bottom";
  return independentNodes(scene, nodes).flatMap((node) => {
    if (node.id === reference.id || hasAncestor(scene, reference, new Set([node.id]))) return [];
    const offset = guide - alignmentGuides(canvasOutline(scene, node))[alignment];
    const delta = vertical ? { x: 0, y: offset } : { x: offset, y: 0 };
    // Alignment is an exact command. Let final batch validation reject it if it cannot fit.
    const move = moveBy(scene, node, delta);
    return move ? [move.operation] : [];
  });
}

function adjustedSize(old: number, delta: number, step: number, minimum = step): number {
  if (Math.abs(delta) < 1e-8) return old;
  const desired = Math.round((old + delta) / step) * step;
  const next = desired === old && step === 2 ? desired + Math.sign(delta) * step : desired;
  return Math.min(Math.floor(coordinateMaximum / step) * step, Math.max(minimum, next));
}

export function canvasResizeOperation(
  scene: ViewScene, node: ViewNode, delta: RenderPoint, snapGrid: number | null,
): CanvasTransform | null {
  const target = canvasItemTarget(scene, node);
  if (!target || !canResizeCanvasItem(node.item)) return null;
  const { item } = node;
  const parent = parentFrame(scene, node);
  const old = item.box;
  const frame = boxFrame(parent, item);
  const handle = canvasPoint(frame, { x: old.width, y: old.height });
  const movement = snapGrid ? snappedDelta(handle, delta, snapGrid) : delta;
  const local = rotate(movement, -frame.angle);

  const centerShape = (item.objectType !== "HmiCircle" && item.objectType !== "HmiEllipse") ||
    centerFields.some((field) => Object.hasOwn(item.raw, field));
  const circle = centerShape && centeredCircles.has(item.kind);
  const radialStep = circle || (centerShape && centeredEllipses.has(item.kind)) ? 2 : 1;
  const points = pointKinds.has(item.kind);
  const line = item.kind === "line";
  const circleDelta = Math.abs(local.x) >= Math.abs(local.y) ? local.x : local.y;
  const width = points && !line && !old.width ? 0 :
    adjustedSize(old.width, circle ? circleDelta : local.x, radialStep, points ? 0 : radialStep);
  const height = circle ? width
    : points && !line && !old.height ? 0 : adjustedSize(old.height, local.y, radialStep, points ? 0 : radialStep);
  if (width === old.width && height === old.height || width === 0 && height === 0) return null;

  const placement = pivotPlacement(item);
  const increments = { x: (width - old.width) / radialStep, y: circle ? 0 : (height - old.height) / radialStep };
  return limitHandle<CanvasTransform>(increments, (step) => {
    if (!step.x && !step.y) return null;
    const w = old.width + step.x * radialStep;
    const h = circle ? w : old.height + step.y * radialStep;
    if (!w && !h) return null;
    const size = { ...old, width: w, height: h };
    // When the pivot travels with the box, offset its origin to anchor the opposite corner.
    const sized = boxFrame(parent, item, size);
    const correction = placement === "container" ? { x: 0, y: 0 } :
      rotate({ x: frame.x - sized.x, y: frame.y - sized.y }, -parent.angle);
    const dx = Math.round(correction.x);
    const dy = Math.round(correction.y);
    const updated = outline(parent, item, { ...size, x: size.x + dx, y: size.y + dy });
    if (!resizeFits(scene, item, updated)) return null;
    return {
      operation: { op: "resizeItem", ...target, width: w, height: h, ...(dx && { dx }), ...(dy && { dy }) },
      outline: updated,
      visible: node.visible,
    };
  });
}

export function canvasSourcePoints(node: ViewNode): RenderPoint[] | null {
  return readItemPoints(node.item.objectType, node.item.raw);
}

function pointBounds(points: readonly RenderPoint[]): RenderBox {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const point of points) {
    left = Math.min(left, point.x);
    top = Math.min(top, point.y);
    right = Math.max(right, point.x);
    bottom = Math.max(bottom, point.y);
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

function pointPositions(frame: Frame, bounds: RenderBox, points: readonly RenderPoint[]): RenderPoint[] {
  return points.map((point) => canvasPoint(frame, { x: point.x - bounds.x, y: point.y - bounds.y }));
}

export function canvasPointPositions(scene: ViewScene, node: ViewNode): RenderPoint[] {
  const points = canvasSourcePoints(node);
  return points?.length ? pointPositions(canvasOutline(scene, node), pointBounds(points), points) : [];
}

export function canvasPointOperation(
  scene: ViewScene, node: ViewNode, index: number, delta: RenderPoint, snapGrid: number | null,
): PointTransform | null {
  const target = canvasItemTarget(scene, node);
  const points = canvasSourcePoints(node);
  const before = points?.[index];
  if (!target || !points || !before) return null;

  const { item } = node;
  const parent = parentFrame(scene, node);
  const frame = boxFrame(parent, item);
  const bounds = pointBounds(points);
  const handle = canvasPoint(frame, { x: before.x - bounds.x, y: before.y - bounds.y });
  const movement = snapGrid ? snappedDelta(handle, delta, snapGrid) : delta;
  const local = rotate(movement, -frame.angle);
  const area = canvasArea(scene);
  const placement = pivotPlacement(item);
  return limitHandle<PointTransform>({ x: Math.round(local.x), y: Math.round(local.y) }, (step) => {
    const point = { x: before.x + step.x, y: before.y + step.y };
    if ((!step.x && !step.y) || !isGeometryInteger(point.x) || !isGeometryInteger(point.y)) return null;
    const vertices = points.with(index, point);
    const next = pointBounds(vertices);
    if ((!next.width && !next.height) || !isGeometryInteger(next.width) || !isGeometryInteger(next.height)) return null;
    const box = {
      x: item.box.x + next.x - bounds.x, y: item.box.y + next.y - bounds.y,
      width: next.width, height: next.height,
    };
    const operations: CanvasEditOperation[] = [{ op: "setItemPoints", ...target, points: vertices }];
    if (item.transform && placement !== "container") {
      // Bounds changes can move a relative rotation center. Preserve the screen position of unedited points.
      const oldOrigin = canvasPoint(frame, { x: -bounds.x, y: -bounds.y });
      const newOrigin = canvasPoint(boxFrame(parent, item, box), { x: -next.x, y: -next.y });
      const shift = rotate({ x: oldOrigin.x - newOrigin.x, y: oldOrigin.y - newOrigin.y }, -parent.angle);
      const dx = Math.round(shift.x);
      const dy = Math.round(shift.y);
      if (dx || dy) {
        operations.push({ op: "moveItemBy", ...target, dx, dy });
        box.x += dx;
        box.y += dy;
      }
    }
    const updated = outline(parent, item, box);
    const positions = pointPositions(updated, next, vertices);
    if (area && !containsBox(area, pointBounds(positions))) return null;
    return { operations, outline: updated, positions };
  });
}
