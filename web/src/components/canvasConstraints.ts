import type { ScreenGeometry, ScreenView } from "../generated/types";
import { isGeometryInteger, readGeometryNumber } from "../editor/itemGeometryEdits";
import { screenGeometry } from "../editor/projection/geometry";
import { workspaceScreen } from "../editor/workspaceFindings";
import {
  authoredSize, containsBox, fitTranslation, rotatePoint, screenFootprints, unionBoxes, workspaceBounds,
  type Box, type ScreenFootprint,
} from "../editor/workspaceGeometry";
import type { RenderItem, RenderPoint } from "../render/normalize";
import type { ViewNode, ViewScene } from "../render/view/scene";
import type { CanvasEditOperation, CanvasOutline } from "./projectCanvasGeometry";

const workspaces = new WeakMap<ViewScene, { area: Box | null; rows: Map<string, ScreenFootprint> }>();

export function registerCanvasWorkspace(scene: ViewScene, source: ScreenView): void {
  const size = authoredSize(source);
  const rows = new Map(screenFootprints(workspaceScreen(source)).map((row) => [row.node.id, row]));
  workspaces.set(scene, { area: size && workspaceBounds(size), rows });
}

export function authoredBounds(scene: ViewScene, node: ViewNode): Box | null {
  return workspaces.get(scene)?.rows.get(node.item.id)?.bounds ?? null;
}

export function authoredShape(scene: ViewScene, id: string): ScreenGeometry | null {
  return workspaces.get(scene)?.rows.get(id)?.node.geometry ?? null;
}

/** The accepted displacement is common to the selection, even with rotated parents. */
export function movedBounds(scene: ViewScene, nodes: readonly ViewNode[], first: CanvasEditOperation): Box | null {
  const workspace = workspaces.get(scene);
  if (!workspace?.area || first.op !== "moveItemBy") return null;
  const rows = nodes.map(({ item }) => workspace.rows.get(item.id));
  const reference = rows.find((row) => row?.node.name === first.item && row.layer === first.layer);
  const bounds = unionBoxes(rows.flatMap((row) => row?.bounds ? [row.bounds] : []));
  if (!reference || !bounds) return null;
  const delta = rotatePoint({ x: first.dx, y: first.dy }, reference.movementAngle);
  return { ...bounds, x: bounds.x + delta.x, y: bounds.y + delta.y };
}

export function canvasArea(scene: ViewScene): Box | null {
  return workspaces.get(scene)?.area ?? null;
}

export function hasMoveGeometry(scene: ViewScene, node: ViewNode): boolean {
  const workspace = workspaces.get(scene);
  if (!workspace?.area) return true;
  const row = workspace.rows.get(node.item.id);
  return Boolean(row?.complete && row.bounds);
}

/** One screen displacement per selection, including protruding children of each group. */
export function constrainedTranslation(scene: ViewScene, nodes: ViewNode[], desired: RenderPoint): RenderPoint | null {
  const workspace = workspaces.get(scene);
  if (!workspace?.area) return desired;
  const { rows, area } = workspace;
  const boxes: Box[] = [];
  const axes: number[] = [];
  for (const node of nodes) {
    const row = rows.get(node.item.id);
    if (!row?.bounds || !row.complete) return null;
    boxes.push(row.bounds);
    axes.push(row.movementAngle);
  }
  const bounds = unionBoxes(boxes);
  const axis = axes[0];
  if (!bounds || axis === undefined) return null;

  const local = rotatePoint(desired, -axis);
  const x = Math.round(local.x);
  const y = Math.round(local.y);
  if (!x && !y) return null;
  const delta = rotatePoint({ x, y }, axis);
  const shifted = { ...bounds, x: bounds.x + delta.x, y: bounds.y + delta.y };
  const correction = fitTranslation(shifted, area, axis);
  if (!correction) return null;
  const move = rotatePoint({ x: x + correction.x, y: y + correction.y }, axis);
  // A differently rotated parent can require a fractional source offset. Never
  // round individual members apart or move only the representable subset.
  for (const angle of axes) {
    const offset = rotatePoint(move, -angle);
    const dx = Math.round(offset.x);
    const dy = Math.round(offset.y);
    if (!isGeometryInteger(dx) || !isGeometryInteger(dy)) return null;
    const projected = rotatePoint({ x: dx, y: dy }, angle);
    if (Math.hypot(projected.x - move.x, projected.y - move.y) > 1e-8) return null;
  }
  return move;
}

/** Search integer handle increments along the requested motion. Once a limit
 * is reached, let the unblocked axis continue rather than freezing both. */
export function limitHandle<T>(requested: RenderPoint, candidate: (step: RenderPoint) => T | null): T | null {
  const full = candidate(requested);
  if (full || !Number.isSafeInteger(requested.x) || !Number.isSafeInteger(requested.y)) return full;
  let accepted = { x: 0, y: 0 };
  let best: T | null = null;
  for (const axis of requested.x && requested.y ? ["both", "x", "y"] : ["both"]) {
    const origin = accepted;
    const dx = axis === "y" ? 0 : requested.x - origin.x;
    const dy = axis === "x" ? 0 : requested.y - origin.y;
    const steps = Math.max(Math.abs(dx), Math.abs(dy));
    let low = 1;
    // The full two-axis request already failed. Check its nearest neighbors
    // first, then bisect. An isolated collapsed line or half-pixel pivot
    // rounding can make a single increment invalid while the next one fits.
    let high = axis === "both" ? steps - 1 : steps;
    let atEnd = true;
    while (low <= high) {
      const middle = atEnd ? high : low + Math.floor((high - low) / 2);
      atEnd = false;
      const left = Math.max(low, middle - 1);
      const right = Math.min(high, middle + 1);
      let found = false;
      for (let n = right; n >= left; n--) {
        const step = { x: origin.x + Math.round(dx * (n / steps)), y: origin.y + Math.round(dy * (n / steps)) };
        const result = candidate(step);
        if (!result) continue;
        best = result;
        accepted = step;
        found = true;
        break;
      }
      if (found) low = right + 1;
      else high = left - 1;
    }
  }
  return best;
}

/** Reproduce the integer vertex scaling and the pivot-corrected outline that
 * will be serialized. A rotated path need not occupy all four box corners. */
export function resizeGeometry(scene: ViewScene, item: RenderItem, outline: CanvasOutline): ScreenGeometry | null {
  const { width, height, angle, x, y } = outline;
  const axis = rotatePoint({ x: 1, y: 0 }, angle);
  const transform = { x, y, cos: axis.x, sin: axis.y };
  const points = item.points?.map((point, index) => ({
    x: item.box.width ? Math.round(point.x * width / item.box.width) : index * width,
    y: item.box.height ? Math.round(point.y * height / item.box.height) : index * height,
  })) ?? null;
  const curve = item.arc && {
    start: readGeometryNumber(item.raw.StartAngle) ?? 270,
    range: item.arc.angleRange,
  };
  const ellipse = item.kind === "circle" || item.kind === "ellipse";
  return screenGeometry({
    kind: curve ? (item.kind.endsWith("-segment") ? "polygon" : "arc") : ellipse ? "ellipse" : "box",
    x: 0, y: 0, width, height, points, ...(curve && { sweep: curve }),
  }, transform, scene.screen);
}

export function resizeFits(scene: ViewScene, item: RenderItem, outline: CanvasOutline): boolean {
  const area = canvasArea(scene);
  if (!area) return true;
  const shape = resizeGeometry(scene, item, outline);
  return !!shape && containsBox(area, shape);
}
