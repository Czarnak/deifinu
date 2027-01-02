import type { ScreenGeometry, ScreenNode, ScreenPoint, ScreenView } from "../generated/types";
import { readGeometryNumber } from "./itemGeometryEdits";
import { intersectsScreen } from "./screenIntersection";

export type Size = Pick<ScreenView, "width" | "height">;
export type Box = Pick<ScreenGeometry, "x" | "y" | "width" | "height">;
export type Edge = "left" | "top" | "right" | "bottom";
export interface Boundary {
  state: "inside" | "clipped" | "outside";
  overflow: Partial<Record<Edge, number>>;
}

// Suppress trigonometric round-off only. A single engineering unit must always count.
const epsilon = 1e-8;

export function authoredSize(screen: ScreenView): Size | null {
  // The wireframe's fallback extent depends on the very objects we are checking.
  const width = readGeometryNumber(screen.root.properties.Width);
  const height = readGeometryNumber(screen.root.properties.Height);
  return width !== undefined && height !== undefined && width > 0 && height > 0
    ? { width, height } : null;
}

export function screenBounds({ width, height }: Size): Box {
  return { x: 0, y: 0, width, height };
}

export function workspaceBounds({ width, height }: Size): Box {
  return { x: -width, y: -height, width: 3 * width, height: 3 * height };
}

export function unionBoxes(boxes: readonly Box[]): Box | null {
  if (!boxes.length) return null;
  let x = Infinity, y = Infinity, right = -Infinity, bottom = -Infinity;
  for (const box of boxes) {
    x = Math.min(x, box.x);
    y = Math.min(y, box.y);
    right = Math.max(right, box.x + box.width);
    bottom = Math.max(bottom, box.y + box.height);
  }
  return { x, y, width: right - x, height: bottom - y };
}

export function overflows(box: Box, target: Box): Boundary["overflow"] {
  const edges: Boundary["overflow"] = {};
  const excess = {
    left: target.x - box.x,
    top: target.y - box.y,
    right: box.x + box.width - (target.x + target.width),
    bottom: box.y + box.height - (target.y + target.height),
  };
  for (const edge of Object.keys(excess) as Edge[]) {
    if (excess[edge] > epsilon) edges[edge] = excess[edge];
  }
  return edges;
}

export function containsBox(target: Box, box: Box): boolean {
  return box.x >= target.x - epsilon && box.y >= target.y - epsilon
    && box.x + box.width <= target.x + target.width + epsilon
    && box.y + box.height <= target.y + target.height + epsilon;
}

export function boundary(box: Box | ScreenGeometry, size: Size): Boundary {
  const overflow = overflows(box, screenBounds(size));
  if (!Object.keys(overflow).length) return { state: "inside", overflow };
  const geometry: ScreenGeometry = "kind" in box ? box : { ...box, kind: "box", points: null };
  return { state: intersectsScreen(geometry, size) ? "clipped" : "outside", overflow };
}

/** Closest legal integer translation. With no request, repair only the offending axes. */
export function constrainMove(box: Box, area: Box, desired: ScreenPoint = { x: 0, y: 0 }): ScreenPoint | null {
  const minX = Math.ceil(area.x - box.x - epsilon);
  const minY = Math.ceil(area.y - box.y - epsilon);
  const maxX = Math.floor(area.x + area.width - (box.x + box.width) + epsilon);
  const maxY = Math.floor(area.y + area.height - (box.y + box.height) + epsilon);
  if (minX > maxX || minY > maxY) return null;
  const x = Math.max(minX, Math.min(maxX, Math.round(desired.x)));
  const y = Math.max(minY, Math.min(maxY, Math.round(desired.y)));
  return Number.isSafeInteger(x) && Number.isSafeInteger(y) ? { x: x || 0, y: y || 0 } : null;
}

export interface ScreenFootprint {
  node: ScreenNode;
  layer: string;
  ancestors: string[];
  /** Screen-space envelope including children, even when children protrude from a group. */
  bounds: Box | null;
  /** A missing child shape prevents automatic translations of the whole subtree. */
  complete: boolean;
  /** Rotation of the local translation axes, including fixed container pivots. */
  movementAngle: number;
}

export function rotatePoint(point: ScreenPoint, degrees: number): ScreenPoint {
  const radians = degrees * Math.PI / 180;
  const cos = Math.cos(radians);
  const sin = Math.sin(radians);
  return { x: point.x * cos - point.y * sin, y: point.x * sin + point.y * cos };
}

/** Intersect low ≤ bias + factor·y ≤ high with the available source Y interval. */
function restrictY(range: { min: number; max: number }, bias: number, factor: number, low: number, high: number) {
  if (Math.abs(factor) < 1e-14) return bias >= low - epsilon && bias <= high + epsilon;
  const a = (low - epsilon - bias) / factor;
  const b = (high + epsilon - bias) / factor;
  range.min = Math.max(range.min, Math.ceil(Math.min(a, b)));
  range.max = Math.min(range.max, Math.floor(Math.max(a, b)));
  return range.min <= range.max;
}

/** Find a shortest fitting integer move in the object's local coordinate system. */
export function fitTranslation(box: Box, target: Box, angle: number): ScreenPoint | null {
  if (angle % 360 === 0) return constrainMove(box, target);
  const left = target.x - box.x;
  const top = target.y - box.y;
  const right = left + target.width - box.width;
  const bottom = top + target.height - box.height;
  if (left > right + epsilon || top > bottom + epsilon) return null;
  const closest = {
    x: Math.max(left, Math.min(0, right)),
    y: Math.max(top, Math.min(0, bottom)),
  };
  const { x: cos, y: sin } = rotatePoint({ x: 1, y: 0 }, angle);
  const center = closest.x * cos + closest.y * sin;
  if (!Number.isFinite(center) || Math.abs(center) > 2 ** 32) return null;
  const span = Math.abs(cos) * (right - left) + Math.abs(sin) * (bottom - top);
  const lower = closest.x ** 2 + closest.y ** 2;
  let best: ScreenPoint | null = null;
  let distance = Infinity;
  // Sweep local integer columns outwards from the continuous minimum. Bounding
  // the search protects the editor from enormous, almost zero-slack source data.
  const limit = Math.min(65536, Math.ceil(span) + 1);
  for (let step = 0; step <= limit; step++) {
    // By projection onto a convex set, any remaining point is at least this far away.
    if (lower + step ** 2 >= distance) break;
    for (const x of [Math.floor(center) - step, Math.floor(center) + 1 + step]) {
      const range = { min: -(2 ** 32), max: 2 ** 32 };
      if (!restrictY(range, cos * x, -sin, left, right) || !restrictY(range, sin * x, cos, top, bottom)) continue;
      const y = Math.max(range.min, Math.min(0, range.max));
      const length = x ** 2 + y ** 2;
      if (length >= distance) continue;
      const move = rotatePoint({ x, y }, angle);
      if (containsBox(target, { ...box, x: box.x + move.x, y: box.y + move.y })) {
        best = { x: x || 0, y: y || 0 };
        distance = length;
      }
    }
  }
  return best;
}

export function screenFootprints(screen: ScreenView): ScreenFootprint[] {
  const rows: ScreenFootprint[] = [];
  function visit(node: ScreenNode, layer: string, ancestors: string[], angle: number): ScreenFootprint {
    const placement = node.properties.RotationCenterPlacement;
    const fixed = placement === "AbsoluteToContainer" || placement === 2 || placement === "2";
    const rotation = readGeometryNumber(node.properties.RotationAngle) ?? 0;
    const row: ScreenFootprint = {
      node, layer, ancestors, bounds: node.geometry, complete: !!node.geometry,
      movementAngle: angle + (fixed ? rotation : 0),
    };
    rows.push(row);
    if (node.kind === "group") {
      const boxes: Box[] = node.geometry ? [node.geometry] : [];
      const next = [...ancestors, node.name];
      for (const child of node.children) {
        const part = visit(child, layer, next, angle + rotation);
        if (part.bounds) boxes.push(part.bounds);
        if (!part.complete) row.complete = false;
      }
      row.bounds = unionBoxes(boxes);
    }
    return row;
  }
  for (const layer of screen.root.children) {
    if (layer.kind === "layer") {
      for (const item of layer.children) visit(item, layer.name, [], 0);
    }
  }
  return rows;
}
