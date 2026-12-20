import { supportsItemGeometry } from "../editor/catalogue";
import type { ItemGeometryOperation } from "../editor/itemGeometryEdits";
import type { RenderBox, RenderItem, RenderPoint } from "../render/normalize";
import { numberValue, parsePivotPlacement } from "../render/normalize/values";
import type { ViewNode, ViewScene } from "../render/view/scene";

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
}

const centeredCircles = new Set(["circle", "circular-arc", "circular-segment"]);
const centeredEllipses = new Set(["ellipse", "elliptical-arc", "elliptical-segment"]);
const pointKinds = new Set(["line", "polygon", "polyline"]);
const centerFields = ["CenterX", "CenterY", "Radius", "RadiusX", "RadiusY"];
const coordinateMaximum = 2_147_483_647;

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

export function canMoveCanvasItem(item: RenderItem): boolean {
  return supportsItemGeometry(item.objectType);
}

export function canResizeCanvasItem(item: RenderItem): boolean {
  return item.kind !== "group" && canMoveCanvasItem(item);
}

function rotate(point: RenderPoint, angle: number): RenderPoint {
  const radians = angle * Math.PI / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  return { x: point.x * cos - point.y * sin, y: point.x * sin + point.y * cos };
}

export function canvasPoint(frame: Frame, point: RenderPoint): RenderPoint {
  const rotated = rotate(point, frame.angle);
  return { x: frame.x + rotated.x, y: frame.y + rotated.y };
}

function boxFrame(parent: Frame, item: RenderItem, box = item.box): Frame {
  const angle = item.transform?.angle ?? 0;
  let pivot = { x: item.transform?.pivotX ?? 0, y: item.transform?.pivotY ?? 0 };
  if (angle) {
    const placement = parsePivotPlacement(item.effective.RotationCenterPlacement ?? item.raw.RotationCenterPlacement);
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
  const target = canvasItemTarget(scene, node);
  if (!target || !canMoveCanvasItem(node.item)) return null;
  const { item } = node;
  const parent = parentFrame(scene, node);
  const box = item.box;
  const frame = boxFrame(parent, item);
  const movement = snapGrid ? snappedDelta(frame, delta, snapGrid) : delta;
  const fixedPivot = parsePivotPlacement(item.effective.RotationCenterPlacement ?? item.raw.RotationCenterPlacement) === "container";
  const axis = parent.angle + (fixedPivot ? item.transform?.angle ?? 0 : 0);
  const local = rotate(movement, -axis);
  const dx = Math.round(local.x);
  const dy = Math.round(local.y);
  if (!dx && !dy) return null;
  return {
    operation: { op: "moveItemBy", ...target, dx, dy },
    outline: outline(parent, item, { ...box, x: box.x + dx, y: box.y + dy }),
  };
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

  const size = { ...old, width, height };
  // When the pivot travels with the box, offset its origin to anchor the opposite corner.
  const placement = parsePivotPlacement(item.effective.RotationCenterPlacement ?? item.raw.RotationCenterPlacement);
  const sized = boxFrame(parent, item, size);
  const correction = placement === "container" ? { x: 0, y: 0 } :
    rotate({ x: frame.x - sized.x, y: frame.y - sized.y }, -parent.angle);
  const dx = Math.round(correction.x);
  const dy = Math.round(correction.y);
  return {
    operation: { op: "resizeItem", ...target, width, height, ...(dx && { dx }), ...(dy && { dy }) },
    outline: outline(parent, item, { ...size, x: size.x + dx, y: size.y + dy }),
  };
}
