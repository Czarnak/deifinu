import { Scalar, YAMLMap } from "yaml";
import type { ScreenNode, ScreenView } from "../generated/types";
import { parsePivotPlacement } from "../render/normalize/values";
import { isGeometryInteger, readGeometryNumber } from "./itemGeometryEdits";
import { identity, localGeometry, rotate, screenGeometry, translate, type Transform } from "./projection/geometry";
import {
  authoredSize, boundary, overflows, rotatePoint, screenBounds, screenFootprints, workspaceBounds,
  type Box, type ScreenFootprint, type Size,
} from "./workspaceGeometry";
import { requireMovableNode, workspaceRepairMove, type WorkspaceMove } from "./workspaceIntake";

export interface WorkspaceFinding {
  nodeId: string;
  item: string;
  layer: string;
  ancestors: string[];
  state: "clipped" | "outside" | "beyond";
  severity: "warning" | "info";
  message: string;
  bounds: Box;
  ambiguous: boolean;
  repair: WorkspaceMove | null;
  repairReason: string;
  preview: Box | null;
}

const screens = new WeakMap<ScreenView, ScreenView>();
const findings = new WeakMap<ScreenView, readonly WorkspaceFinding[]>();
const curveTypes = new Set([
  "HmiCircle", "HmiEllipse", "HmiCircularArc", "HmiEllipticalArc", "HmiCircleSegment", "HmiEllipseSegment",
]);

/** Native wireframes sample curves at regular angles. Reuse the authored projector for
 * exact extrema and screen crossings without changing the saved view or runtime scene. */
export function workspaceScreen(screen: ScreenView): ScreenView {
  const cached = screens.get(screen);
  if (cached) return cached;
  const size = authoredSize(screen);
  function visit(node: ScreenNode, parent: Transform): ScreenNode {
    let childTransform = parent;
    const curve = curveTypes.has(node.objectType);
    if (curve || node.kind === "group") {
      const data = new YAMLMap();
      for (const [key, value] of Object.entries(node.properties)) {
        if (typeof value === "number" || typeof value === "string") data.set(key, new Scalar(String(value)));
      }
      const local = localGeometry(data, node.objectType);
      const transform = local ? rotate(parent, data, local) : parent;
      if (curve) {
        if (!local || !node.geometry || node.geometry.kind === "ellipse") return node;
        const geometry = screenGeometry(local, transform, size ?? undefined);
        return geometry ? { ...node, geometry } : node;
      }
      childTransform = translate(transform, readGeometryNumber(node.properties.Left) ?? 0,
        readGeometryNumber(node.properties.Top) ?? 0);
    }
    if (!node.children.length) return node;
    const children = node.children.map((child) => visit(child, childTransform));
    return children.some((child, index) => child !== node.children[index]) ? { ...node, children } : node;
  }
  const root = size ? visit(screen.root, identity) : screen.root;
  const result = root === screen.root ? screen : { ...screen, root };
  screens.set(screen, result);
  if (result !== screen) screens.set(result, result);
  return result;
}

function format(value: number): string {
  return Number(value.toFixed(8)).toString();
}

function description(state: WorkspaceFinding["state"], box: Box, size: Size, area: Box): string {
  const text = state === "outside"
    ? "Off-screen. Supported scripts and bindings still apply while the screen is loaded."
    : state === "beyond" ? "Outside the editing workspace." : "Clipped.";
  const edges = Object.entries(overflows(box, area)).map(([side, amount]) =>
    `${side[0]!.toUpperCase()}${side.slice(1)} edge exceeds the ${state === "beyond" ? "workspace" : "screen"} by ${format(amount)} px.`);
  return [
    text, ...edges, `Screen ${size.width} × ${size.height} px.`,
    `Object left ${format(box.x)}, top ${format(box.y)}, right ${format(box.x + box.width)}, bottom ${format(box.y + box.height)} px.`,
  ].join(" ");
}

function requireParentTransform(parent: ScreenNode): void {
  requireMovableNode(parent);
  const props = parent.properties;
  const invalid = (key: string) => Object.hasOwn(props, key) && readGeometryNumber(props[key]) === undefined;
  const rotated = (readGeometryNumber(props.RotationAngle) ?? 0) % 360 !== 0;
  // Projection skips a group's rotation when its local box cannot be resolved.
  // A move using the authored angle would then disagree with the displayed child.
  if (["Left", "Top", "RotationAngle"].some(invalid) || (rotated && (
    !parent.geometry || ["Width", "Height"].some((key) => (readGeometryNumber(props[key]) ?? -1) < 0) ||
    ["RotationCenterX", "RotationCenterY"].some(invalid) ||
    (Object.hasOwn(props, "RotationCenterPlacement") && !parsePivotPlacement(props.RotationCenterPlacement))
  ))) {
    throw new Error(`${parent.name} has an unresolved transform. Check the group's size, position and rotation.`);
  }
}

function repairPreview(row: ScreenFootprint, matches: ScreenFootprint[], parent: ScreenNode | undefined, target: Box, bounds: Box) {
  try {
    if (row.ancestors.length > 1 || (parent && row.node.kind === "group")) {
      throw new Error("A nested group cannot be moved independently.");
    }
    if (parent) requireParentTransform(parent);
    const repair = workspaceRepairMove(row, matches, target);
    const props = row.node.properties;
    const centered = props.CenterX !== undefined || props.CenterY !== undefined;
    if (centered && (props.Left !== undefined || props.Top !== undefined)) {
      throw new Error("This object has both center and corner coordinates.");
    }
    const x = readGeometryNumber(centered ? props.CenterX : props.Left) ?? 0;
    const y = readGeometryNumber(centered ? props.CenterY : props.Top) ?? 0;
    if (!isGeometryInteger(x + repair.dx) || !isGeometryInteger(y + repair.dy)) {
      throw new Error("The new position cannot be stored as integer coordinates.");
    }
    const delta = rotatePoint({ x: repair.dx, y: repair.dy }, row.movementAngle);
    const preview = { ...bounds, x: bounds.x + delta.x, y: bounds.y + delta.y };
    return { repair, preview, repairReason: "" };
  } catch (error) {
    return { repair: null, preview: null, repairReason: error instanceof Error ? error.message : "The object cannot be moved." };
  }
}

/** Only authored screen revisions invalidate these findings. Pan, selection and tag updates do not. */
export function screenFindings(screen: ScreenView): readonly WorkspaceFinding[] {
  const view = workspaceScreen(screen);
  const cached = findings.get(view);
  if (cached) return cached;
  const size = authoredSize(view);
  const result: WorkspaceFinding[] = [];
  if (size) {
    const visible = screenBounds(size);
    const outer = workspaceBounds(size);
    const rows = screenFootprints(view);
    const targets = new Map<string, ScreenFootprint[]>();
    const key = (row: ScreenFootprint) => JSON.stringify([row.layer, row.node.name]);
    for (const row of rows) {
      const id = key(row);
      const matches = targets.get(id);
      if (matches) matches.push(row);
      else targets.set(id, [row]);
    }
    const path: ScreenNode[] = [];
    for (const row of rows) {
      path.length = row.ancestors.length;
      const parent = path.at(-1);
      path.push(row.node);
      // Classify the object's own shape. The repair constrains the whole group.
      if (!row.node.geometry) continue;
      const { state: position } = boundary(row.node.geometry, size);
      if (position === "inside") continue;
      const { x, y, width, height } = row.node.geometry;
      const bounds = { x, y, width, height };
      const state = Object.keys(overflows(bounds, outer)).length ? "beyond" : position;
      const target = state === "beyond" ? outer : visible;
      const matches = targets.get(key(row))!;
      result.push({
        nodeId: row.node.id, item: row.node.name, layer: row.layer, ancestors: row.ancestors,
        state, severity: state === "outside" ? "info" : "warning",
        message: description(state, bounds, size, target), bounds, ambiguous: matches.length > 1,
        ...repairPreview(row, matches, parent, target, bounds),
      });
    }
  }
  findings.set(view, result);
  return result;
}
