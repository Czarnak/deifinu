import { readGeometryNumber } from "./itemGeometryEdits";
import { projectEditedGeometry } from "./projection";
import type { ScreenEditDiagnostic } from "./screenEdits";
import { overflows, screenFootprints, workspaceBounds, type ScreenFootprint } from "./workspaceGeometry";

// Node IDs are positional and change when siblings are reordered. Only grandfather
// existing outliers with the same target, ancestry and projected geometry.
function signature({ layer, ancestors, node }: ScreenFootprint): string {
  return JSON.stringify([layer, ...ancestors, node.name, node.objectType, node.geometry]);
}

function outliers(source: string, screen: string) {
  const view = projectEditedGeometry(source, screen);
  // Never bound an axis using a wireframe extent synthesized from the items.
  const width = Math.max(0, readGeometryNumber(view.root.properties.Width) ?? 0);
  const height = Math.max(0, readGeometryNumber(view.root.properties.Height) ?? 0);
  const area = workspaceBounds({ width, height });
  const rows = screenFootprints(view).filter(({ node }) => {
    if (!node.geometry) return false;
    const excess = overflows(node.geometry, area);
    return (width > 0 && (excess.left || excess.right)) || (height > 0 && (excess.top || excess.bottom));
  });
  return { width, height, rows };
}

/** Check the committed shape of the batch, never its intermediate operations. */
export function workspaceProblems(source: string, screen: string, original?: string): ScreenEditDiagnostic[] {
  if (source === original) return [];
  try {
    const { width, height, rows: outside } = outliers(source, screen);
    if (!outside.length) return [];

    const unchanged = new Set<string>();
    if (original !== undefined) {
      const before = outliers(original, screen);
      if (before.width === width && before.height === height) {
        for (const row of before.rows) unchanged.add(signature(row));
      }
    }
    const limits = [width && `X ${-width} to ${2 * width}`, height && `Y ${-height} to ${2 * height}`].filter(Boolean);
    return outside.filter((row) => !unchanged.has(signature(row))).map(({ node, layer }) => ({
      severity: "error", code: "workspace_limit", screen, item: node.name,
      message: `${layer} / ${node.name} exceeds the editing workspace (${limits.join(", ")}).`,
      suggestion: "Keep the whole object inside the workspace or change the screen dimensions.",
    }));
  } catch {
    return [{
      severity: "error", code: "workspace_geometry_unavailable", screen,
      message: "The edited screen could not be projected to check its workspace limits.",
    }];
  }
}
