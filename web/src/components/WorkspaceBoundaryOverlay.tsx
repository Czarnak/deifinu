import { memo, useId } from "react";
import type { WorkspaceFinding } from "../editor/workspaceFindings";
import { overflows, screenBounds, type Box, type Size } from "../editor/workspaceGeometry";
import type { ScreenGeometry } from "../generated/types";
import type { ViewNode, ViewScene } from "../render/view/scene";
import { authoredShape } from "./canvasConstraints";
import "./workspaceBoundaryOverlay.css";

interface Props {
  scene: ViewScene;
  findings: readonly WorkspaceFinding[];
  hidden?: readonly ViewNode[];
  scale: number;
}

function marker({ kind, x, y, width, height, points }: ScreenGeometry) {
  if (kind === "ellipse") {
    return <ellipse cx={x + width / 2} cy={y + height / 2} rx={width / 2} ry={height / 2} />;
  }
  if (points?.length) {
    const path = points.map((point) => `${point.x},${point.y}`).join(" ");
    return kind === "polygon" ? <polygon points={path} /> : <polyline points={path} />;
  }
  return <rect x={x} y={y} width={width} height={height} />;
}

/** Reuse the authored screen-space shapes. This layer stays still during provisional edits. */
export const WorkspaceBoundaryOverlay = memo(function WorkspaceBoundaryOverlay({ scene, findings, hidden, scale }: Props) {
  const outside = useId();
  const { width, height } = scene.screen;
  return (
    <svg data-boundary-overlay={findings.length ? "" : undefined}
      className="workspace-boundaries" role="group" aria-label="Screen boundary markers"
      width={width * 3} height={height * 3} viewBox={`${-width} ${-height} ${width * 3} ${height * 3}`}
      style={{ left: -width, top: -height }} fill="none" strokeWidth={2 / scale}
      strokeDasharray={`${6 / scale} ${4 / scale}`} strokeLinejoin="round">
      <defs>
        <clipPath id={outside}>
          <rect x={-width} y={-height} width={3 * width} height={height} />
          <rect x={-width} y={height} width={3 * width} height={height} />
          <rect x={-width} y={0} width={width} height={height} />
          <rect x={width} y={0} width={width} height={height} />
        </clipPath>
      </defs>
      {findings.map(({ nodeId, item, layer, ancestors, state, message }) => {
        const geometry = authoredShape(scene, nodeId);
        if (!geometry || !scene.byId.get(nodeId)?.visible) return null;
        const shape = marker(geometry);
        const closed = geometry.kind === "box" || geometry.kind === "ellipse" || geometry.kind === "polygon";
        return (
          <g key={nodeId} role="img" aria-label={`${[layer, ...ancestors, item].join(" / ")}. ${message}`}
            data-boundary-state={state}>
            {closed && state === "clipped" && (
              <g clipPath={`url(#${outside})`} fill="currentColor" fillOpacity={0.16}>{shape}</g>
            )}
            <g stroke="currentColor">{shape}</g>
          </g>
        );
      })}
      {hidden?.map(({ id, item }) => {
        const geometry = authoredShape(scene, item.id);
        if (!geometry) return null;
        const shape = marker(geometry);
        return (
          <g key={id} role="img" aria-label={`Hidden selection · ${item.name}`} data-hidden-selection={id}>
            <g stroke="var(--surface)" strokeWidth={4 / scale}>{shape}</g>
            <g stroke="var(--text)">{shape}</g>
          </g>
        );
      })}
    </svg>
  );
});

export function boundaryFeedback(bounds: Box, size: Size): string {
  const sides = Object.entries(overflows(bounds, screenBounds(size))).map(([side, amount]) =>
    `${side} ${Number(amount.toFixed(8))} px`);
  return sides.length ? `Past screen edge · ${sides.join(" · ")}` : "Inside screen";
}
