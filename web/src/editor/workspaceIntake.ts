import type { ScreenNode } from "../generated/types";
import { supportsItemGeometry } from "./catalogue";
import { isGeometryField, isGeometryInteger, readGeometryNumber, type ItemGeometryOperation } from "./itemGeometryEdits";
import { projectVciScreen } from "./projection";
import { editScreen } from "./screenEdits";
import {
  authoredSize, boundary, containsBox, fitTranslation, overflows, rotatePoint, screenFootprints, workspaceBounds,
  type Box, type Edge, type ScreenFootprint, type Size,
} from "./workspaceGeometry";
import { workspaceProblems } from "./workspaceValidation";

export interface WorkspaceAdjustment {
  sourcePath: string;
  screen: string;
  layer: string;
  item: string;
  before: Box;
  after: Box;
  sides: Edge[];
  becameVisible: boolean;
  overlaps: string[];
}

export type WorkspaceMove = Extract<ItemGeometryOperation, { op: "moveItemBy" }> & { layer: string };

export interface WorkspaceIntakePlan {
  source: string;
  operations: WorkspaceMove[];
  adjustments: WorkspaceAdjustment[];
}

const transformProperties = new Set([
  "Points", "StartAngle", "AngleRange", "RotationAngle", "RotationCenterX", "RotationCenterY", "RotationCenterPlacement",
]);

export function requireMovableNode(node: ScreenNode, nested = false): void {
  if (!supportsItemGeometry(node.objectType) || (nested && node.kind === "group")) {
    throw new Error(`${node.name} has an unsupported object type or group structure.`);
  }
  const props = node.properties;
  if ((node.objectType === "HmiCircle" || node.objectType === "HmiEllipse") &&
      ["CenterX", "CenterY", "Radius", "RadiusX", "RadiusY"].some((key) => Object.hasOwn(props, key))) {
    const radius = readGeometryNumber(props.Radius);
    if (readGeometryNumber(props.CenterX) === undefined || readGeometryNumber(props.CenterY) === undefined ||
        (readGeometryNumber(props.RadiusX) ?? radius ?? 0) <= 0 ||
        (readGeometryNumber(props.RadiusY) ?? radius ?? 0) <= 0) {
      throw new Error(`${node.name} has incomplete centered geometry.`);
    }
  }
  const dynamics = node.properties.Dynamics;
  if (dynamics && typeof dynamics === "object") {
    for (const [key, value] of Object.entries(dynamics as Record<string, unknown>)) {
      const property = value && typeof value === "object" && "Property" in value ? value.Property : undefined;
      for (const name of [key, property]) {
        if (typeof name === "string" && (isGeometryField(name) || transformProperties.has(name))) {
          throw new Error(`${node.name} has a dynamic ${name} binding.`);
        }
      }
    }
  }
}

function requireMovable(node: ScreenNode, nested = false): void {
  requireMovableNode(node, nested);
  for (const child of node.children) requireMovable(child, true);
}

/** Reuse the same authored translation for automatic intake and explicit editor repairs. */
export function workspaceRepairMove(
  row: ScreenFootprint, rows: readonly ScreenFootprint[], target: Box,
): WorkspaceMove {
  const { node, layer, bounds, complete, movementAngle } = row;
  const item = node.name;
  if (!bounds || !complete) throw new Error(`${item} has incomplete geometry.`);
  if (rows.filter((other) => other.layer === layer && other.node.name === item).length !== 1) {
    throw new Error(`${item} is ambiguous in layer ${layer}.`);
  }
  requireMovable(node);
  const delta = fitTranslation(bounds, target, movementAngle);
  if (!delta || !isGeometryInteger(delta.x) || !isGeometryInteger(delta.y)) {
    throw new Error(`${item} cannot fit inside the target area with a whole-pixel translation.`);
  }
  return { op: "moveItemBy", item, layer, dx: delta.x, dy: delta.y };
}

function box({ x, y, width, height }: Box): Box {
  return { x, y, width, height };
}

// This is an advisory bounding-box test. Include line segments with a zero span.
function overlaps(a: Box, b: Box): boolean {
  function crosses(x: number, w: number, y: number, h: number) {
    if (!w && !h) return Math.abs(x - y) < 1e-8;
    return x + w > y + 1e-8 && y + h > x + 1e-8;
  }
  return crosses(a.x, a.width, b.x, b.width) && crosses(a.y, a.height, b.y, b.height);
}

function newlyVisible(before: ScreenNode, after: ScreenNode, size: Size): boolean {
  if (!after.visible) return false;
  if (after.kind === "group") {
    return after.children.some((child, i) => newlyVisible(before.children[i]!, child, size));
  }
  return !!before.geometry && !!after.geometry && boundary(before.geometry, size).state === "outside" &&
    boundary(after.geometry, size).state !== "outside";
}

/** Plan a single retained screen. The caller publishes only after all screens have succeeded. */
export function planWorkspaceIntake(
  source: string, screen: string, sourcePath: string,
): WorkspaceIntakePlan {
  try {
    const view = projectVciScreen({ source, sourcePath });
    if (view.name !== screen) throw new Error(`The source contains screen ${view.name}.`);
    const size = authoredSize(view);
    const rows = screenFootprints(view);
    const original = rows.filter((row) => row.ancestors.length === 0);
    // The validation projection can identify an offending anchor even when its
    // full shape is unknown. Never move an item using these fallback dimensions.
    function unchanged(): WorkspaceIntakePlan {
      if (!size || original.some((row) => !row.complete)) {
        const problem = workspaceProblems(source, screen)[0];
        if (problem) throw new Error(`${problem.item ?? screen} cannot be moved with incomplete geometry.`);
      }
      return { source, adjustments: [], operations: [] };
    }
    if (!size) return unchanged();
    const area = workspaceBounds(size);
    const moves = original.flatMap((row, index) => {
      if (!row.bounds || containsBox(area, row.bounds)) return [];
      return [{ index, before: box(row.bounds), operation: workspaceRepairMove(row, rows, area) }];
    });
    if (!moves.length) return unchanged();

    const operations = moves.map(({ operation }) => operation);
    const edited = editScreen({ source, batch: { screen, operations } });
    const problem = edited.diagnostics.find((issue) => issue.severity === "error") ??
      workspaceProblems(edited.source, screen)[0];
    if (problem) throw new Error([problem.item, problem.message].filter(Boolean).join(" — "));

    // Moving an item preserves the tree order. Compare both complete snapshots
    // so two items moved into one another are reported symmetrically.
    const final = screenFootprints(projectVciScreen({ source: edited.source, sourcePath }))
      .filter((row) => row.ancestors.length === 0);
    const adjustments = moves.map(({ index, before, operation: { item, layer, dx, dy } }): WorkspaceAdjustment => {
      const row = final[index];
      if (!row?.complete || !row.bounds || row.layer !== layer || row.node.name !== item || !containsBox(area, row.bounds)) {
        throw new Error(`${item} could not be verified after moving.`);
      }
      const after = box(row.bounds);
      const prior = original[index]!;
      const delta = rotatePoint({ x: dx, y: dy }, prior.movementAngle);
      if (Math.hypot(after.x - before.x - delta.x, after.y - before.y - delta.y,
          after.width - before.width, after.height - before.height) > 1e-6) {
        throw new Error(`${item} changed shape or moved by an unexpected distance.`);
      }
      return {
        sourcePath, screen, layer: row.layer, item, before, after,
        sides: Object.keys(overflows(before, area)) as Edge[],
        becameVisible: newlyVisible(prior.node, row.node, size),
        overlaps: final.flatMap((other, i) => {
          const previous = original[i]?.bounds;
          return i !== index && other.bounds && previous && overlaps(after, other.bounds) && !overlaps(before, previous)
            ? [other.node.name] : [];
        }),
      };
    });
    return { source: edited.source, adjustments, operations };
  } catch (error) {
    throw new Error(`${sourcePath} (${screen}) — ${error instanceof Error ? error.message : "Workspace adjustment failed."}`, { cause: error });
  }
}
